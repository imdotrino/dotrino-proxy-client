/**
 * LAS SEÑALES DEL CANAL DIRECTO, CERRADAS (dueño, 2026-12-23: «Nada tiene que pasar claro el
 * próximo. Nunca.»). Para abrir WebRTC o Bluetooth, las dos puntas se mandan sus direcciones: las
 * de internet, que el proxio ya ve, y las de la red de casa, que no tiene por qué ver.
 *
 * Con qué se cierran: cada cliente estrena una llave de cifrado al arrancar y la dice en su saludo
 * (`helloTo`, campo `sk`). No es la llave de su identidad, que en el navegador vive en la bóveda y
 * no puede abrir una señal por candidato. Un proxio que cambiara esa llave por la suya vería las
 * direcciones, y nada más: lo que viaja por el canal va sellado por su cuenta.
 */
import { makeEncKeypair, sealingPrimitives, seal, open } from './sealing.js'

export const SIGNAL_TAG = '__cc_signal__'
/** Lo que se espera la llave de quien no ha saludado todavía. */
const ASK_MS = 3000

export class SignalBox {
  /** @param {(token: string) => void} [ask] pide el saludo a ese token */
  constructor (ask = () => {}) {
    this._ask = ask
    /** token → quién espera su saludo @type {Map<string, (sk: string | null | undefined) => void>} */
    this._waiting = new Map()
    /** La espera en curso de cada token, una para todas sus señales @type {Map<string, Promise<string | null | undefined>>} */
    this._asking = new Map()
    /** Cambia al soltar: lo encolado antes ya no sale */
    this._gen = 0
    /** Mi mitad pública; `null` hasta que está lista, o si aquí no se puede sellar. @type {string | null} */
    this.pub = null
    /** @type {CryptoKey | null} */
    this._priv = null
    /** token → su llave; `null`: saludó y no dijo ninguna (un cliente de antes) @type {Map<string, string | null>} */
    this._peers = new Map()
    /** Salen (por destinatario) y se abren en orden: una oferta detrás de sus candidatos no sirve. @type {Map<string, Promise<void>>} */
    this._out = new Map()
    /** @type {Promise<void>} */
    this._in = Promise.resolve()
    this.ready = Promise.all([makeEncKeypair(), sealingPrimitives()])
      .then(([k]) => { this.pub = k.encPub; this._priv = k.privateKey })
      .catch(() => { /* sin @dotrino/identity no se sella: no se ofrece llave */ })
  }

  /** Lo que se añade a un saludo. @returns {{ sk?: string }} */
  hello () { return this.pub ? { sk: this.pub } : {} }

  /** @param {string} token @param {unknown} sk */
  note (token, sk) {
    const key = typeof sk === 'string' && sk ? sk : null
    if (key || !this._peers.get(token)) this._peers.set(token, key)
    this._waiting.get(token)?.(key)
  }

  /**
   * La llave de ese token: la que dijo, o la que diga si se le pregunta. `null`: no tiene (un cliente
   * de antes). `undefined`: no contesta, o sea que ya no está.
   * @param {string} token @returns {Promise<string | null | undefined>}
   */
  async _keyOf (token) {
    const known = this._peers.get(token)
    if (known !== undefined) return known
    const pending = this._asking.get(token)
    if (pending) return pending
    /** @type {Promise<string | null | undefined>} */
    const asking = new Promise((resolve) => {
      const done = (/** @type {string | null | undefined} */ k) => { clearTimeout(timer); this._waiting.delete(token); this._asking.delete(token); resolve(k) }
      const timer = setTimeout(() => done(undefined), ASK_MS)
      this._waiting.set(token, done)
      try { this._ask(token) } catch (_) { done(null) }
    })
    // Si contestó dentro de `ask`, ya no hay espera que compartir.
    if (this._waiting.has(token)) this._asking.set(token, asking)
    return asking
  }

  /** Suelta las esperas y descarta lo que no haya salido: el cliente se cierra. */
  release () {
    this._gen++
    for (const done of [...this._waiting.values()]) done(undefined)
  }

  /** @param {string | null} [token] */
  forget (token) { if (token == null) this._peers.clear(); else this._peers.delete(token) }

  /**
   * Manda una señal cerrada. Quien todavía no dijo su llave (un cliente de antes) la recibe como
   * siempre, HASTA EL CORTE.
   * @param {string} to @param {any} payload @param {(to: string, payload: any) => void} send
   */
  send (to, payload, send) {
    const gen = this._gen
    // La llave se pide al encolar, no al llegar el turno: así una que no llegó vale para todas las
    // señales que esperaban, y no hay una espera detrás de otra.
    const asked = this.ready.then(() => (this.pub && gen === this._gen ? this._keyOf(to) : null))
    const turn = (this._out.get(to) || Promise.resolve()).then(async () => {
      const answer = await asked
      if (gen !== this._gen) return
      // Lo que se sepa AHORA manda: a un par del que se sabe la llave no le sale nada en claro.
      const sk = this.pub ? (this._peers.get(to) || answer) : null
      if (sk === undefined) return   // no hay nadie: una señal sin saludo no se manda en claro
      if (!sk) return send(to, payload)
      const { v, sealed } = await seal({ sk: this.pub, body: payload }, sk)
      send(to, { t: SIGNAL_TAG, v, sealed })
    }).catch((e) => { console.warn('[proxy-client] could not seal a signal:', e?.message || e) })
    this._out.set(to, turn)
    turn.then(() => { if (this._out.get(to) === turn) this._out.delete(to) })
  }

  /** @param {string} from @param {any} frame @param {(from: string, payload: any) => void} deliver */
  receive (from, frame, deliver) {
    this._in = this._in.then(async () => {
      await this.ready
      if (!this._priv) return
      const { sk, body } = await open(frame, this._priv)
      this.note(from, sk)
      deliver(from, body)
    }).catch((e) => { console.warn('[proxy-client] could not open a signal:', e?.message || e) })
  }
}
