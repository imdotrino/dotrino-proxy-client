/**
 * MENSAJES GRANDES, EN PARTES (0.33.0).
 *
 * Un mensaje dirigido tiene techo en cada camino: el canal directo (WebRTC) rechaza lo que
 * pasa de 64 KiB hacia libwebrtc y la trama del proxio es de 1 MB. Antes, lo que no cabía
 * en el canal directo se iba callado por el proxio (y llegaba desordenado), y lo que no
 * cabía en la trama no salía. Ahora el pilar parte el mensaje y la otra punta lo rearma:
 * la app manda y recibe un objeto entero, como siempre.
 *
 * La regla (dueño, 2026-12-15; deshace la de una parte del 2026-12-06):
 *   - por el canal directo (WebRTC, también por el TURN del perfil, o Bluetooth) NO HAY TOPE;
 *   - lo que pasa de una parte (768 KB) y no tiene canal directo va primero al buzón del perfil
 *     (mailbox.js), si lo hay;
 *   - si no hay buzón, va por el proxio EN PARTES: como mucho 25 MB en vivo (los dos conectados) y
 *     8 MB esperando en la cola (el otro desconectado). Cada parte cruza el VPS dos veces;
 *   - lo que pasa de eso falla con `needs-direct-or-config`.
 *
 * Cada parte va SELLADA por su cuenta (el pilar sella cada una como cualquier mensaje), así
 * que el proxio no ve ni el contenido ni cuántas partes son de qué. El rearmado agrupa por la
 * llave que selló: nadie más puede colar una parte en el mensaje de otro.
 */

import { pack, unpack, concatBytes } from './binpack.js'
import { errorWithCode } from './errors.js'

export const PART_TAG = '__dotrino_part'
/**
 * «ME FALTAN ESTAS PARTES» (dueño, 2026-12-18: «se debe comprobar la integridad, si dejo de bajar
 * debe volver a solicitar»). Quien rearma y deja de recibir partes se las pide a quien las selló:
 * `{ __dotrino_parts_ask: { id, miss: [i, …] } }`, sellado. Quien mandó guarda lo enviado en partes
 * una hora (`SentParts`) y reenvía esas, solo a quien era el destinatario.
 *
 * La integridad la da el sello: cada parte va cifrada con autenticación (AES-GCM) y su `id`, `i` y
 * `n` van dentro. Una parte cambiada no abre; una de otro mensaje no encaja.
 */
export const PARTS_ASK_TAG = '__dotrino_parts_ask'

/** Parte por el canal directo: por debajo de los 64 KiB que acepta libwebrtc, ya sellada. */
export const DIRECT_PART_CHARS = 40 * 1024
/** Parte por el proxio: sellada (×1,37) cabe holgada en la trama de 1 MB. */
export const PROXY_PART_CHARS = 512 * 1024
/**
 * Lo más que se deja esperando en el proxio. Se mide sobre el JSON del mensaje: 8 MB de
 * archivo en base64 ocupan ~10,7 MB, y se deja margen para lo que va alrededor.
 */
export const QUEUE_MAX_CHARS = 11 * 1024 * 1024
/** Lo más que pasa por el proxio EN VIVO: 25 MB de archivo son ~33,4 MB en base64. */
export const RELAY_MAX_CHARS = 34 * 1024 * 1024
/**
 * Parte binaria por el canal directo: bajo los 64 KiB de libwebrtc, con sitio para el sobre
 * de la llave, que la bóveda envuelve para cada aparato del destinatario.
 */
export const DIRECT_PART_BYTES = 48 * 1024
/** Parte binaria por el proxio: cabe en su trama de 1 MB con la cabecera y el sobre. */
export const PROXY_PART_BYTES = 768 * 1024
/**
 * Los mismos topes para un mensaje con bytes, medidos sobre su paquete (binpack.js): 8 MB y 25 MB
 * de archivo, con 64 KB de margen para el texto que va alrededor (nombre, tipo, pie de foto).
 */
export const QUEUE_MAX_BYTES = 8 * 1024 * 1024 + 64 * 1024
export const RELAY_MAX_BYTES = 25 * 1024 * 1024 + 64 * 1024

/** Rearmado: lo que se acepta guardar a medias. */
const RECV_MAX_CHARS = 512 * 1024 * 1024
const MAX_PARTS = 1 << 20
/**
 * Sin parte nueva en este tiempo se piden las que faltan; tras `MAX_ASKS` pedidos sin ninguna
 * nueva, el mensaje se da por perdido y se dice. Una parte nueva vuelve la cuenta a cero.
 */
export const ASK_IDLE_MS = 30 * 1000
export const MAX_ASKS = 3
/** Las que se piden de una vez: las demás, en el pedido siguiente. */
export const MAX_MISS = 1024
/** Lo enviado en partes se guarda para reenviar: una hora, y como mucho esto entre todo. */
export const SENT_KEEP_MS = 60 * 60 * 1000
export const SENT_KEEP_BYTES = 256 * 1024 * 1024

/** El id de un mensaje en partes: al azar, para que dos mensajes no se mezclen. */
export function partId () {
  const b = new Uint8Array(12)
  globalThis.crypto.getRandomValues(b)
  return Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('')
}

/**
 * Las partes (ya como objetos para sellar) de un JSON de `json.length` > `size`.
 * @param {string} json @param {number} size
 * @returns {Array<{ [PART_TAG]: { id: string, i: number, n: number }, d: string }> & { id: string }}  `id`: el del mensaje
 */
export function splitParts (json, size) {
  const n = Math.ceil(json.length / size)
  const id = partId()
  const out = /** @type {Array<{ [PART_TAG]: { id: string, i: number, n: number }, d: string }> & { id: string }} */ (/** @type {unknown} */ ([]))
  for (let i = 0; i < n; i++) out.push({ [PART_TAG]: { id, i, n }, d: json.slice(i * size, (i + 1) * size) })
  out.id = id
  return out
}

/**
 * Las partes de un paquete de `bytes.length` > `size`, cada una ya empaquetada (lista para
 * cifrar como bytes). El rearmado une los trozos y desempaqueta el resultado.
 * @param {Uint8Array} bytes @param {number} size
 * @returns {Uint8Array[] & { id: string }}  `id`: el del mensaje
 */
export function splitBinParts (bytes, size) {
  const n = Math.ceil(bytes.byteLength / size)
  const id = partId()
  const out = /** @type {Uint8Array[] & { id: string }} */ (/** @type {unknown} */ ([]))
  for (let i = 0; i < n; i++) out.push(pack({ [PART_TAG]: { id, i, n }, d: bytes.subarray(i * size, (i + 1) * size) }))
  out.id = id
  return out
}

/** @param {any} o @returns {boolean} */
export const isPart = (o) => !!(o && typeof o === 'object' && o[PART_TAG])

/** @param {any} o @returns {boolean} */
export const isPartsAsk = (o) => !!(o && typeof o === 'object' && o[PARTS_ASK_TAG])

/**
 * Un pedido válido: `{ id, miss }` o null. `miss` sin repetidos, dentro de [0, n) lo mira quien
 * tiene las partes (aquí no se sabe n).
 * @param {any} o @returns {{ id: string, miss: number[] } | null}
 */
export function readPartsAsk (o) {
  const a = o?.[PARTS_ASK_TAG]
  if (!a || typeof a.id !== 'string' || a.id.length > 64 || !Array.isArray(a.miss) || !a.miss.length || a.miss.length > MAX_MISS) return null
  if (!a.miss.every((/** @type {unknown} */ i) => Number.isInteger(i) && /** @type {number} */ (i) >= 0 && /** @type {number} */ (i) < MAX_PARTS)) return null
  return { id: a.id, miss: [...new Set(/** @type {number[]} */ (a.miss))] }
}

/**
 * Lo enviado en partes, para reenviar lo que pidan (`PARTS_ASK_TAG`). Por id de mensaje: sus
 * partes SIN sellar (se sellan otra vez para quien las pide) y a quién iban.
 * @typedef {{ pieces: any[], bin: boolean, to: string[], pilar: boolean, bytes: number, at: number }} SentEntry
 */
export class SentParts {
  /** @param {{ keepMs?: number, keepBytes?: number, now?: () => number }} [opts] */
  constructor ({ keepMs = SENT_KEEP_MS, keepBytes = SENT_KEEP_BYTES, now = Date.now } = {}) {
    /** @type {Map<string, SentEntry>} */
    this._map = new Map()
    this._bytes = 0
    this._keepMs = keepMs
    this._keepBytes = keepBytes
    this._now = now
  }

  /**
   * @param {any[] & { id: string }} pieces lo que dio splitParts / splitBinParts
   * @param {{ bin: boolean, to: string[], pilar?: boolean, bytes: number }} e
   */
  keep (pieces, { bin, to, pilar = false, bytes }) {
    if (!pieces.id || !to.length || bytes > this._keepBytes) return
    this._sweep()
    this._map.set(pieces.id, { pieces, bin, to, pilar, bytes, at: this._now() })
    this._bytes += bytes
    // Sale lo más viejo hasta caber.
    for (const [k, v] of this._map) {
      if (this._bytes <= this._keepBytes) break
      this._map.delete(k)
      this._bytes -= v.bytes
    }
  }

  /** @param {string} id @returns {SentEntry | undefined} */
  get (id) { this._sweep(); return this._map.get(id) }

  _sweep () {
    const t = this._now()
    for (const [k, v] of this._map) {
      if (t - v.at <= this._keepMs) break
      this._map.delete(k)
      this._bytes -= v.bytes
    }
  }

  clear () { this._map.clear(); this._bytes = 0 }
}

/**
 * Rearma los mensajes. `add` devuelve el mensaje entero cuando llega la última parte, `null`
 * mientras falten, y lanza con `code` si la parte no vale (se dice: una parte mala no puede
 * desaparecer en silencio, porque el mensaje entero se pierde con ella).
 */
/**
 * Un mensaje a medio rearmar. `asks`: pedidos seguidos sin que llegara ninguna parte nueva.
 * @typedef {{ n: number, bin: boolean, got: Array<string | Uint8Array>, count: number,
 *   chars: number, asks: number, timer: ReturnType<typeof setTimeout> | null }} PendingParts
 */

export class Reassembler {
  /**
   * @param {{
   *   onExpire?: (info: { id: string, parts: number, missing: number, sender: string }) => void,
   *   onAsk?: (info: { id: string, sender: string, miss: number[], parts: number, got: number, asks: number }) => void,
   *   idleMs?: number, maxAsks?: number
   * }} [opts]
   *   `onAsk`: dejaron de llegar partes; pídeselas a quien las selló. `onExpire`: tras `maxAsks`
   *   pedidos sin ninguna nueva, se da por perdido.
   */
  constructor ({ onExpire = () => {}, onAsk = () => {}, idleMs = ASK_IDLE_MS, maxAsks = MAX_ASKS } = {}) {
    /** @type {Map<string, PendingParts>} */
    this._open = new Map()
    this._chars = 0
    this._onExpire = onExpire
    this._onAsk = onAsk
    this._idleMs = idleMs
    this._maxAsks = maxAsks
  }

  /** @param {string} sender quién selló (agrupa) @param {any} part */
  add (sender, part) {
    const p = part[PART_TAG]
    const d = part.d
    if (!p || typeof p.id !== 'string' || p.id.length > 64 ||
        !Number.isInteger(p.n) || !Number.isInteger(p.i) || p.n < 2 || p.n > MAX_PARTS ||
        p.i < 0 || p.i >= p.n || (typeof d !== 'string' && !(d instanceof Uint8Array))) {
      throw errorWithCode('malformed message part', 'bad-part')
    }
    const key = `${sender}|${p.id}`
    let a = this._open.get(key)
    if (!a) {
      a = { n: p.n, bin: d instanceof Uint8Array, got: new Array(p.n), count: 0, chars: 0, asks: 0, timer: null }
      this._open.set(key, a)
    }
    if (a.n !== p.n || a.bin !== (d instanceof Uint8Array)) {
      this._drop(key)
      throw errorWithCode('message parts disagree on their count or kind', 'bad-part')
    }
    if (a.got[p.i] === undefined) {
      if (this._chars + d.length > RECV_MAX_CHARS) {
        this._drop(key)
        throw errorWithCode('too much of a message in parts is pending', 'parts-too-big')
      }
      // Una copia: `d` es una vista sobre la trama entera, y guardarla retendría la trama.
      a.got[p.i] = a.bin ? d.slice() : d
      a.count++
      a.asks = 0
      a.chars += d.length
      this._chars += d.length
    }
    if (a.timer) clearTimeout(a.timer)
    if (a.count === a.n) {
      this._drop(key)
      try {
        return a.bin
          ? unpack(concatBytes(/** @type {Uint8Array[]} */ (a.got)))
          : JSON.parse(a.got.join(''))
      }
      catch (_) { throw errorWithCode('a message in parts did not join into a message', 'bad-part') }
    }
    this._arm(key, sender, p.id)
    return null
  }

  /**
   * Espera la parte siguiente: si no llega, pide las que faltan; tras `maxAsks` pedidos, lo da por perdido.
   * @param {string} key @param {string} sender @param {string} id
   */
  _arm (key, sender, id) {
    const a = this._open.get(key)
    if (!a) return
    if (a.timer) clearTimeout(a.timer)
    a.timer = setTimeout(() => {
      if (this._open.get(key) !== a) return
      if (a.asks >= this._maxAsks) {
        const missing = a.n - a.count
        this._drop(key)
        this._onExpire({ id, parts: a.n, missing, sender })
        return
      }
      a.asks++
      /** @type {number[]} */
      const miss = []
      for (let i = 0; i < a.n && miss.length < MAX_MISS; i++) if (a.got[i] === undefined) miss.push(i)
      this._arm(key, sender, id)
      this._onAsk({ id, sender, miss, parts: a.n, got: a.count, asks: a.asks })
    }, this._idleMs)
    a.timer.unref?.()
  }

  /**
   * Cuántas partes van de un mensaje a medio rearmar (para enseñar «recibiendo…»); `null` si no
   * hay ninguno abierto con ese id.
   * @param {string} sender @param {string} id
   * @returns {{ got: number, of: number } | null}
   */
  progress (sender, id) {
    const a = this._open.get(`${sender}|${id}`)
    return a ? { got: a.count, of: a.n } : null
  }

  /** @param {string} key */
  _drop (key) {
    const a = this._open.get(key)
    if (!a) return
    if (a.timer) clearTimeout(a.timer)
    this._chars -= a.chars
    this._open.delete(key)
  }

  clear () { for (const k of [...this._open.keys()]) this._drop(k) }
}
