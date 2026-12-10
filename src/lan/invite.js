/**
 * EMPAREJAR EN LA RED LOCAL SIN EL PROXIO (dueño, 2026-12-09: «emparejado local no debe llegar
 * nunca al proxy, sino si cae el proxy nunca se podría ni emparejar»).
 *
 * El aparato que se empareja todavía no está en el acta, así que las señales locales
 * (`signals.js`, solo entre miembros) no le sirven. Lo que sí comparten los dos es la invitación:
 * el `sn` que la bóveda pone en el QR y anuncia por la red local o por Bluetooth. De ahí sale la
 * llave de este canal, una por sentido (bóveda → aparato y aparato → bóveda).
 *
 * Quien no tiene la invitación ve basura. Quien la tiene (la red local es ambiente seguro, y la
 * invitación se anuncia ahí) puede hablar con la bóveda, pero lo que protege el alta no cambia:
 * el código que el humano teclea en la bóveda, la firma de la maestra en cada respuesta, y «dos
 * aparatos responden, se cancela» (vault docs/pairing-protocol.md §1.7).
 *
 * Mismo paquete que las señales (etiqueta ‖ largo ‖ iv ‖ cifrado), en otro puerto del mismo
 * grupo, para que un paquete de un canal nunca caiga en el otro.
 */
import { GROUP, sealEntry, unpack, tagFor } from './signals.js'

export const INVITE_PORT = 47769
const WINDOW_MS = 10 * 60_000
/** El aparato pregunta por la bóveda cada 250 ms: en docker el primer `who` no recibía respuesta y,
 * a un segundo por pregunta, el alta se iba por el proxio antes de ver a la bóveda. */
const HI_MS = 250
const PIECE = 1000
const MAX_PIECES = 256
const MAX_PACKET = 60_000
/** Sin acuse en este tiempo, se vuelve a mandar el mensaje entero (UDP pierde paquetes). */
const RETRY_MS = 400
const TRIES = 8
/** Lo ya entregado se recuerda este rato, para no entregar dos veces un reenvío. */
const DONE_MS = 60_000
/** Ventana del antirrepetición: un paquete que llega desordenado vale si no se vio y no es tan viejo. */
const REPLAY_WINDOW = 4096

const enc = new TextEncoder()
const dec = new TextDecoder()
const subtle = () => globalThis.crypto.subtle
/** @param {Uint8Array} a */
const hex = (a) => Array.from(a, (b) => b.toString(16).padStart(2, '0')).join('')

/**
 * Las llaves del canal de una invitación, por sentido.
 * @param {string} secret el `sn` de la invitación
 * @returns {Promise<{ host: { aes: CryptoKey, mac: CryptoKey }, guest: { aes: CryptoKey, mac: CryptoKey } }>}
 */
export async function inviteKeys (secret) {
  const base = await subtle().importKey('raw', enc.encode(String(secret)), 'HKDF', false, ['deriveKey'])
  const hk = (/** @type {string} */ info) => ({ name: 'HKDF', hash: 'SHA-256', salt: enc.encode('dotrino-lan-invite-v1'), info: enc.encode(info) })
  const dir = async (/** @type {string} */ from) => ({
    aes: await subtle().deriveKey(hk(`aes|${from}`), base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']),
    mac: await subtle().deriveKey(hk(`tag|${from}`), base, { name: 'HMAC', hash: 'SHA-256', length: 256 }, false, ['sign'])
  })
  return { host: await dir('host'), guest: await dir('guest') }
}

/**
 * @typedef {{ addr: string, port: number, lastN: number, parts: Map<string, { of: number, got: Map<number, string>, at: number }>, done: Map<string, number>, seen: Set<number> }} Remote
 */

/**
 * El canal de una invitación. La bóveda es `host`: escucha en el grupo y
 * contesta a cada aparato por su dirección (`hi` al `who`, y los mensajes). El aparato es `guest`: espera el `hi` y le habla a la
 * bóveda por unicast.
 */
export class LanInvite {
  /**
   * @param {{ secret: string, role: 'host' | 'guest', onMessage: (from: string, payload: any) => void,
   *   dgram?: any, os?: any, port?: number, group?: string }} o
   */
  constructor (o) {
    this.o = o
    this.role = o.role
    this.port = o.port ?? INVITE_PORT
    this.group = o.group ?? GROUP
    this.id = hex(globalThis.crypto.getRandomValues(new Uint8Array(6)))
    this.n = Date.now() * 1000
    /** @type {Map<string, Remote>} id → la otra punta */
    this.remotes = new Map()
    /** @type {string | null} el id de la bóveda, cuando ya se la vio (guest) */
    this.hostId = null
    /** @type {Array<(id: string) => void>} */
    this._hostWaiters = []
    this.keys = /** @type {Awaited<ReturnType<typeof inviteKeys>> | null} */ (null)
    this.sock = null
    /** El socket propio de la bóveda, para lo unicast (ver `start`). */
    this.usock = null
    this.timer = null
    this.addrs = /** @type {string[]} */ ([])
    this.stats = { sent: 0, received: 0, dropped: 0 }
    /** Los envíos en curso: `stop()` los deja terminar. @type {Set<Promise<boolean>>} */
    this._sending = new Set()
    this._stopping = false
    /** Los acuses que se esperan: id del mensaje → quien espera. @type {Map<string, () => void>} */
    this._acks = new Map()
    /** Los paquetes se atienden EN ORDEN: en paralelo, uno con `n` mayor que terminaba antes
     * hacía descartar como repetido al anterior. */
    this._queue = Promise.resolve()
  }

  get _mine () { return /** @type {NonNullable<LanInvite['keys']>} */ (this.keys)[this.role] }
  get _theirs () { return /** @type {NonNullable<LanInvite['keys']>} */ (this.keys)[this.role === 'host' ? 'guest' : 'host'] }

  /** Escucha (y si es el aparato, empieza a preguntar por la bóveda). Lanza `no-lan` si no se puede. */
  async start () {
    this.keys = await inviteKeys(this.o.secret)
    const dgram = this.o.dgram || await import(/* @vite-ignore */ 'node:' + 'dgram')
    const os = this.o.os || await import(/* @vite-ignore */ 'node:' + 'os')
    const sock = dgram.createSocket({ type: 'udp4', reuseAddr: true })
    // La bóveda escucha en el puerto del canal (ahí le llegan los primeros paquetes); el aparato,
    // en uno cualquiera: lo que le llega va a su dirección.
    await new Promise((resolve, reject) => {
      sock.once('error', reject)
      sock.bind(this.role === 'host' ? this.port : 0, () => { sock.off('error', reject); resolve(undefined) })
    }).catch((e) => { throw Object.assign(new Error(`lan: cannot open the pairing channel (${e.code || e.message})`), { code: 'no-lan' }) })
    this.addrs = Object.values(os.networkInterfaces()).flat()
      .filter((i) => i && i.family === 'IPv4' && !i.internal).map((i) => i.address)
    try { sock.setMulticastTTL(1) } catch (_) {}
    try { sock.setMulticastLoopback(true) } catch (_) {}
    if (this.role === 'host') {
      for (const a of this.addrs) { try { sock.addMembership(this.group, a) } catch (_) {} }
      if (!this.addrs.length) { try { sock.addMembership(this.group) } catch (_) {} }
    }
    const onMsg = (/** @type {Uint8Array} */ buf, /** @type {{ address: string, port: number }} */ rinfo) => {
      const b = new Uint8Array(buf)
      this._queue = this._queue.then(() => this._onPacket(b, rinfo)).catch(() => { this.stats.dropped++ })
    }
    sock.on('error', () => {})
    sock.on('message', onMsg)
    sock.unref?.()
    this.sock = sock
    // LA BÓVEDA CONTESTA DESDE UN PUERTO SUYO. En el del canal pueden escuchar varias (dos
    // bóvedas en la misma máquina, `reuseAddr`), y Linux entrega lo unicast a una sola: el
    // aparato le hablaba a la que no era. El del canal queda para el `who` en multicast; el `hi`
    // y los mensajes van y vienen por este, que es solo de esta invitación.
    if (this.role === 'host') {
      const usock = dgram.createSocket({ type: 'udp4' })
      await new Promise((resolve, reject) => {
        usock.once('error', reject)
        usock.bind(0, () => { usock.off('error', reject); resolve(undefined) })
      }).catch((e) => { try { sock.close() } catch (_) {} throw Object.assign(new Error(`lan: cannot open the pairing channel (${e.code || e.message})`), { code: 'no-lan' }) })
      usock.on('error', () => {})
      usock.on('message', onMsg)
      usock.unref?.()
      this.usock = usock
    }
    if (this.role === 'guest') {
      // El aparato no está en el grupo (escucha en su propio puerto): pregunta `who` cada 250 ms
      // hasta que la bóveda le contesta con un `hi` a su dirección.
      const who = () => this.hostId ? Promise.resolve() : this._seal({ t: 'who', from: this.id, n: ++this.n }).then((b) => this._send(b))
      await who()
      this.timer = setInterval(() => { who().catch(() => {}) }, HI_MS)
      this.timer.unref?.()
    }
  }

  /**
   * Cierra el canal, DESPUÉS de lo que se está mandando. La bóveda cierra la invitación justo al
   * contestar el alta (el certificado y el acta, en trozos): cerrar en seco cortaba esa respuesta
   * a medias y el aparato se quedaba esperando la aprobación que ya se había dado.
   */
  stop () {
    if (this.timer) clearInterval(this.timer)
    this.timer = null
    const sock = this.sock
    if (!sock || this._stopping) return
    this._stopping = true
    const usock = this.usock
    const close = () => { try { sock.close() } catch (_) {} try { usock?.close() } catch (_) {} if (this.sock === sock) { this.sock = null; this.usock = null } }
    if (!this._sending.size) { close(); return }
    const t = setTimeout(close, 10_000)
    t.unref?.()
    Promise.allSettled([...this._sending]).then(() => { clearTimeout(t); close() })
  }

  /**
   * Espera a ver a la bóveda (guest). Resuelve con su id, o con null pasado el plazo.
   * @param {number} ms
   * @returns {Promise<string | null>}
   */
  waitHost (ms) {
    if (this.hostId) return Promise.resolve(this.hostId)
    return new Promise((resolve) => {
      const t = setTimeout(() => { this._hostWaiters = this._hostWaiters.filter((f) => f !== done); resolve(null) }, ms)
      const done = (/** @type {string} */ id) => { clearTimeout(t); resolve(id) }
      this._hostWaiters.push(done)
    })
  }

  /** @param {object} body */
  _seal (body) { return sealEntry(this._mine, body) }

  /** @param {Uint8Array} bytes @param {string} [addr] @param {number} [port] */
  _send (bytes, addr, port) {
    const sock = this.sock
    if (!sock) return Promise.resolve()
    this.stats.sent++
    const u = this.usock || sock
    if (addr) return new Promise((r) => u.send(bytes, port, addr, () => r(undefined)))
    const targets = this.addrs.length ? this.addrs : [null]
    return targets.reduce((prev, a) => prev.then(() => new Promise((r) => {
      try { if (a) sock.setMulticastInterface(a) } catch (_) {}
      sock.send(bytes, this.port, this.group, () => r(undefined))
    })), Promise.resolve())
  }

  /** @param {Remote} [only] */
  async _hi (only) {
    const b = await this._seal({ t: 'hi', from: this.id, n: ++this.n })
    await this._send(b, only?.addr, only?.port)
  }

  /**
   * Manda un mensaje a la otra punta: a un aparato por su id (host) o a la bóveda (guest).
   * @param {string} to @param {any} payload @returns {Promise<boolean>} false = no se la conoce
   */
  send (to, payload) {
    const r = this.remotes.get(to)
    if (!r || !this.sock || this._stopping) return Promise.resolve(false)
    const p = this._sendPieces(r, to, payload)
    this._sending.add(p)
    p.finally(() => this._sending.delete(p)).catch(() => {})
    return p
  }

  /**
   * Manda el mensaje en trozos y espera el acuse; sin él, lo vuelve a mandar entero (el que recibe
   * junta los trozos de los dos envíos). UDP pierde paquetes cuando la máquina va cargada, y un
   * trozo perdido dejaba el alta esperando hasta agotar el plazo.
   * @param {Remote} r @param {string} to @param {any} payload @returns {Promise<boolean>} false = sin acuse
   */
  async _sendPieces (r, to, payload) {
    const text = JSON.stringify(payload)
    const pieces = Math.max(1, Math.ceil(text.length / PIECE))
    if (pieces > MAX_PIECES) throw Object.assign(new Error('lan: message too big for the pairing channel'), { code: 'too-big' })
    const id = hex(globalThis.crypto.getRandomValues(new Uint8Array(6)))
    let acked = false
    const ack = new Promise((resolve) => this._acks.set(id, () => { acked = true; resolve(undefined) }))
    try {
      for (let tryN = 0; tryN < TRIES && !acked && this.sock; tryN++) {
        for (let i = 0; i < pieces && !acked; i++) {
          const b = await this._seal({ t: 'msg', from: this.id, to, n: ++this.n, id, i, of: pieces, d: text.slice(i * PIECE, (i + 1) * PIECE) })
          await this._send(b, r.addr, r.port)
        }
        // SIN unref: un envío a la espera de acuse mantiene vivo el proceso (tiene tope: TRIES).
        let t
        await Promise.race([ack, new Promise((resolve) => { t = setTimeout(resolve, RETRY_MS * (tryN + 1)) })])
        clearTimeout(t)
      }
    } finally { this._acks.delete(id) }
    return acked
  }

  /** @param {Remote} r @param {string} to @param {string} id */
  async _ack (r, to, id) {
    const b = await this._seal({ t: 'ack', from: this.id, to, n: ++this.n, id })
    await this._send(b, r.addr, r.port)
  }

  /** @param {Uint8Array} buf @param {{ address: string, port: number }} rinfo */
  async _onPacket (buf, rinfo) {
    if (buf.length > MAX_PACKET || !this.keys) return
    const w = Math.floor(Date.now() / WINDOW_MS)
    const [now, prev] = await Promise.all([tagFor(this._theirs.mac, w), tagFor(this._theirs.mac, w - 1)])
    for (const e of unpack(buf)) {
      const t = hex(e.tag)
      if (t !== hex(now) && t !== hex(prev)) continue
      let body
      try {
        body = JSON.parse(dec.decode(await subtle().decrypt({ name: 'AES-GCM', iv: e.iv, additionalData: e.tag }, this._theirs.aes, e.ct)))
      } catch (_) { this.stats.dropped++; continue }
      if (typeof body?.from !== 'string' || typeof body.n !== 'number') { this.stats.dropped++; continue }
      let r = this.remotes.get(body.from)
      // ANTIRREPETICIÓN CON VENTANA: UDP desordena, y exigir `n` creciente tiraba paquetes buenos.
      if (r && (body.n <= r.lastN - REPLAY_WINDOW || r.seen.has(body.n))) { this.stats.dropped++; continue }
      if (!r) { r = { addr: rinfo.address, port: rinfo.port, lastN: 0, parts: new Map(), done: new Map(), seen: new Set() }; this.remotes.set(body.from, r) }
      r.seen.add(body.n)
      if (body.n > r.lastN) {
        r.lastN = body.n
        if (r.seen.size > REPLAY_WINDOW) for (const n of r.seen) if (n <= r.lastN - REPLAY_WINDOW) r.seen.delete(n)
      }
      r.addr = rinfo.address
      r.port = rinfo.port
      this.stats.received++
      this._onBody(body.from, r, body)
    }
  }

  /** @param {string} from @param {Remote} r @param {any} body */
  _onBody (from, r, body) {
    if (body.t === 'who' && this.role === 'host') { this._hi(r).catch(() => {}); return }
    if (body.t === 'hi' && this.role === 'guest') {
      if (!this.hostId) {
        this.hostId = from
        for (const f of this._hostWaiters.splice(0)) f(from)
      }
      return
    }
    if (body.to !== this.id) return
    if (body.t === 'ack') { if (typeof body.id === 'string') this._acks.get(body.id)?.(); return }
    if (body.t !== 'msg' || typeof body.id !== 'string') return
    // Un reenvío de algo ya entregado: el acuse se perdió. Se vuelve a acusar y no se entrega.
    if (r.done.has(body.id)) { this._ack(r, from, body.id).catch(() => {}); return }
    if (!Number.isInteger(body.of) || body.of < 1 || body.of > MAX_PIECES || !Number.isInteger(body.i) || typeof body.d !== 'string') return
    let acc = r.parts.get(body.id)
    if (!acc) { acc = { of: body.of, got: new Map(), at: Date.now() }; r.parts.set(body.id, acc) }
    acc.got.set(body.i, body.d)
    for (const [id, a] of r.parts) if (Date.now() - a.at > 30_000) r.parts.delete(id)
    if (acc.got.size < acc.of) return
    r.parts.delete(body.id)
    const now = Date.now()
    for (const [id, at] of r.done) if (now - at > DONE_MS) r.done.delete(id)
    r.done.set(body.id, now)
    this._ack(r, from, body.id).catch(() => {})
    let parsed
    try { parsed = JSON.parse([...Array(acc.of).keys()].map((i) => acc.got.get(i)).join('')) } catch (_) { return }
    this.o.onMessage(from, parsed)
  }
}
