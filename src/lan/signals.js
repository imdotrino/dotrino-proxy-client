// SEÑALES POR LA RED LOCAL ENTRE APARATOS DEL ACTA (docs/senales-locales.md §1).
//
// Los miembros de una cuenta se encuentran en la red local y se pasan las señales de WebRTC sin el
// proxio. Solo entre miembros del acta: con cualquier otro se negocia por el proxio.
//
// Nada sale en claro: cada paquete es una lista de entradas `etiqueta(8) ‖ largo(2) ‖ AES-GCM`,
// cifradas con la LLAVE DE PAREJA (ECDH entre las llaves de cifrado del acta de los dos aparatos).
// La etiqueta es un HMAC de esa llave con la ventana de 10 min: solo la reconoce el otro miembro, y
// cambia sola. Para cualquier otro es basura. Descifrar bien prueba quién lo mandó.
//
// Node y dgram en JS puro (la bóveda es un ejecutable único). El navegador no tiene UDP.

export const GROUP = '239.255.77.68'
export const PORT = 47768
export const HI_EVERY_MS = 30_000
export const FORGET_MS = 90_000
const WINDOW_MS = 10 * 60_000
const TAG = 8
const PIECE = 1000
const MAX_PACKET = 60_000
/** Ventana del antirrepetición: UDP desordena, y exigir `n` creciente tiraba paquetes buenos. */
const REPLAY_WINDOW = 4096

const enc = new TextEncoder()
const dec = new TextDecoder()
const subtle = () => globalThis.crypto.subtle

/** @param {string} jwk @returns {Promise<CryptoKey>} */
async function importEncPub (jwk) {
  const k = typeof jwk === 'string' ? JSON.parse(jwk) : jwk
  return subtle().importKey('jwk', { kty: k.kty, crv: k.crv, x: k.x, y: k.y }, { name: 'ECDH', namedCurve: 'P-256' }, false, [])
}

/**
 * Las llaves de pareja con un miembro, UNA POR SENTIDO: la de mandar de uno es la de recibir del
 * otro. Con una sola, cada aparato descifraba sus propios paquetes (el multicast le vuelve) y su
 * contador le tapaba el del otro.
 * @param {CryptoKey | import('../index.js').ExternalEncKey} myEncPrivateKey  la privada, o el
 *   asa de una que vive en otro programa (Dotrino Identity): da los mismos 32 bytes sin soltarla
 * @param {string} theirEncPub @param {string} myPub @param {string} theirPub
 * @returns {Promise<{ send: { aes: CryptoKey, mac: CryptoKey }, recv: { aes: CryptoKey, mac: CryptoKey } }>}
 */
export async function pairKeys (myEncPrivateKey, theirEncPub, myPub, theirPub) {
  const bits = 'external' in myEncPrivateKey
    ? await myEncPrivateKey.deriveBits(theirEncPub)
    : await subtle().deriveBits({ name: 'ECDH', public: await importEncPub(theirEncPub) }, myEncPrivateKey, 256)
  const base = await subtle().importKey('raw', bits, 'HKDF', false, ['deriveKey'])
  const hk = (/** @type {string} */ info) => ({ name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(0), info: enc.encode(info) })
  const dir = async (/** @type {string} */ from, /** @type {string} */ to) => ({
    aes: await subtle().deriveKey(hk(`dotrino-local-aes|${from}>${to}`), base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']),
    mac: await subtle().deriveKey(hk(`dotrino-local-tag|${from}>${to}`), base, { name: 'HMAC', hash: 'SHA-256', length: 256 }, false, ['sign'])
  })
  return { send: await dir(myPub, theirPub), recv: await dir(theirPub, myPub) }
}

/** @param {CryptoKey} mac @param {number} window @returns {Promise<Uint8Array<ArrayBuffer>>} */
export async function tagFor (mac, window) {
  return new Uint8Array(await subtle().sign('HMAC', mac, enc.encode(`w${window}`))).slice(0, TAG)
}

/** @param {Uint8Array} a @returns {string} */
const hex = (a) => Array.from(a, (b) => b.toString(16).padStart(2, '0')).join('')

/**
 * Una entrada: etiqueta ‖ largo ‖ iv ‖ cifrado.
 * @param {{ aes: CryptoKey, mac: CryptoKey }} keys @param {object} body @param {number} [now]
 * @returns {Promise<Uint8Array>}
 */
export async function sealEntry (keys, body, now = Date.now()) {
  const tag = await tagFor(keys.mac, Math.floor(now / WINDOW_MS))
  const iv = globalThis.crypto.getRandomValues(new Uint8Array(12))
  const ct = new Uint8Array(await subtle().encrypt({ name: 'AES-GCM', iv, additionalData: tag }, keys.aes, enc.encode(JSON.stringify(body))))
  const len = iv.length + ct.length
  const out = new Uint8Array(TAG + 2 + len)
  out.set(tag, 0)
  out[TAG] = len >> 8
  out[TAG + 1] = len & 0xff
  out.set(iv, TAG + 2)
  out.set(ct, TAG + 2 + iv.length)
  return out
}

/** @param {Uint8Array[]} entries @returns {Uint8Array} */
export function pack (entries) {
  const total = entries.reduce((n, e) => n + e.length, 0)
  const out = new Uint8Array(total)
  let off = 0
  for (const e of entries) { out.set(e, off); off += e.length }
  return out
}

/**
 * Las entradas de un paquete. Lo que no tiene la forma se corta ahí: es basura de otro.
 * @param {Uint8Array} buf @returns {Array<{ tag: Uint8Array<ArrayBuffer>, iv: Uint8Array<ArrayBuffer>, ct: Uint8Array<ArrayBuffer> }>}
 */
export function unpack (buf) {
  const out = []
  let off = 0
  while (off + TAG + 2 <= buf.length) {
    const len = (buf[off + TAG] << 8) | buf[off + TAG + 1]
    if (len < 12 + 16 || off + TAG + 2 + len > buf.length) break
    const tag = buf.subarray(off, off + TAG)
    const body = buf.subarray(off + TAG + 2, off + TAG + 2 + len)
    out.push({ tag: new Uint8Array(tag), iv: new Uint8Array(body.subarray(0, 12)), ct: new Uint8Array(body.subarray(12)) })
    off += TAG + 2 + len
  }
  return out
}

/**
 * @typedef {{ pub: string, encPub: string }} Member
 * @typedef {{ pub: string, keys: { send: { aes: CryptoKey, mac: CryptoKey }, recv: { aes: CryptoKey, mac: CryptoKey } }, addr: string | null, port: number, token: string | null, app: string | null, seen: number, lastN: number, seenN: Set<number>, parts: Map<number, { of: number, got: Map<number, string>, at: number }> }} Peer
 */

export class LanSignals {
  /**
   * @param {object} o
   * @param {string} o.myPub                      la llave de identidad de este aparato
   * @param {CryptoKey | import('../index.js').ExternalEncKey} o.myEncPrivateKey         su llave de cifrado (la del acta)
   * @param {() => Member[] | Promise<Member[]>} o.members  los miembros del acta
   * @param {() => string | null} o.myToken
   * @param {string | null} [o.app]
   * @param {(fromPub: string, fromToken: string | null, body: any) => void} o.onSignal
   * @param {(pub: string, info: { token: string | null, app: string | null }) => void} [o.onPeer]
   * @param {(a: string, b: string) => boolean} o.samePubkey
   * @param {any} [o.dgram]   para las pruebas
   * @param {any} [o.os]
   * @param {number} [o.port]
   * @param {string} [o.group]
   */
  constructor (o) {
    this.o = o
    this.port = o.port ?? PORT
    this.group = o.group ?? GROUP
    /** @type {Map<string, Peer>} pub → par */
    this.peers = new Map()
    this.n = Date.now() * 1000
    this.sock = null
    /** El socket propio, del que sale todo (ver `start`). */
    this.usock = null
    /** Los paquetes se atienden EN ORDEN (en paralelo, uno posterior tapaba al anterior). */
    this._queue = Promise.resolve()
    this.timer = null
    this.addrs = /** @type {string[]} */ ([])
    this.stats = { sent: 0, received: 0, dropped: 0 }
  }

  /** Une al grupo, escucha y empieza a decir `hi`. Lanza `no-lan` si no se puede. */
  async start () {
    const dgram = this.o.dgram || await import(/* @vite-ignore */ 'node:' + 'dgram')
    const os = this.o.os || await import(/* @vite-ignore */ 'node:' + 'os')
    const sock = dgram.createSocket({ type: 'udp4', reuseAddr: true })
    await new Promise((resolve, reject) => {
      sock.once('error', reject)
      sock.bind(this.port, () => { sock.off('error', reject); resolve(undefined) })
    }).catch((e) => { throw Object.assign(new Error(`lan: cannot listen for local signals (${e.code || e.message})`), { code: 'no-lan' }) })
    this.addrs = Object.values(os.networkInterfaces()).flat()
      .filter((i) => i && i.family === 'IPv4' && !i.internal).map((i) => i.address)
    try { sock.setMulticastTTL(1) } catch (_) {}
    try { sock.setMulticastLoopback(true) } catch (_) {}
    for (const a of this.addrs) { try { sock.addMembership(this.group, a) } catch (_) {} }
    if (!this.addrs.length) { try { sock.addMembership(this.group) } catch (_) {} }
    const onMsg = (/** @type {Uint8Array} */ buf, /** @type {{ address: string, port: number }} */ rinfo) => {
      const b = new Uint8Array(buf)
      this._queue = this._queue.then(() => this._onPacket(b, rinfo)).catch(() => { this.stats.dropped++ })
    }
    sock.on('error', () => {})
    sock.on('message', onMsg)
    sock.unref?.()
    this.sock = sock
    // TODO SALE DE UN PUERTO PROPIO (0.61.2). En el del grupo escuchan todos los procesos de la
    // máquina (la bóveda y la terminal, `reuseAddr`), y Linux entrega lo unicast a uno solo: la
    // respuesta a un `hi` o una señal le llegaba al que no era. Como se contesta al puerto de
    // origen, saliendo de este las respuestas vuelven aquí y a nadie más.
    const usock = dgram.createSocket({ type: 'udp4' })
    await new Promise((resolve, reject) => {
      usock.once('error', reject)
      usock.bind(0, () => { usock.off('error', reject); resolve(undefined) })
    }).catch((e) => { try { sock.close() } catch (_) {} throw Object.assign(new Error(`lan: cannot listen for local signals (${e.code || e.message})`), { code: 'no-lan' }) })
    try { usock.setMulticastTTL(1) } catch (_) {}
    try { usock.setMulticastLoopback(true) } catch (_) {}
    usock.on('error', () => {})
    usock.on('message', onMsg)
    usock.unref?.()
    this.usock = usock
    await this.hi()
    this.timer = setInterval(() => { this.hi().catch(() => {}) }, HI_EVERY_MS)
    this.timer.unref?.()
  }

  stop () {
    if (this.timer) clearInterval(this.timer)
    this.timer = null
    try { this.sock?.close() } catch (_) {}
    try { this.usock?.close() } catch (_) {}
    this.sock = null
    this.usock = null
  }

  /** Los miembros con su llave de pareja (se calcula una vez por miembro). */
  async _members () {
    const list = await this.o.members()
    /** @type {Peer[]} */
    const out = []
    for (const m of list || []) {
      if (!m?.pub || !m?.encPub || this.o.samePubkey(m.pub, this.o.myPub)) continue
      let p = this.peers.get(m.pub)
      if (!p) {
        p = { pub: m.pub, keys: await pairKeys(this.o.myEncPrivateKey, m.encPub, this.o.myPub, m.pub), addr: null, port: this.port, token: null, app: null, seen: 0, lastN: 0, seenN: new Set(), parts: new Map() }
        this.peers.set(m.pub, p)
      }
      out.push(p)
    }
    // Quien salió del acta deja de existir aquí.
    for (const pub of [...this.peers.keys()]) if (!out.some((p) => p.pub === pub)) this.peers.delete(pub)
    return out
  }

  /** @param {Uint8Array} bytes @param {string} [addr] @param {number} [port] */
  _send (bytes, addr, port) {
    const sock = this.usock || this.sock
    if (!sock) return Promise.resolve()
    this.stats.sent++
    if (addr) return new Promise((r) => sock.send(bytes, port || this.port, addr, () => r(undefined)))
    const targets = this.addrs.length ? this.addrs : [null]
    return targets.reduce((prev, a) => prev.then(() => new Promise((r) => {
      try { if (a) sock.setMulticastInterface(a) } catch (_) {}
      sock.send(bytes, this.port, this.group, () => r(undefined))
    })), Promise.resolve())
  }

  /**
   * `hi` a todos los miembros (o a uno, por unicast, para contestar al que acaba de llegar).
   * @param {Peer} [only]
   */
  async hi (only) {
    const members = only ? [only] : await this._members()
    if (!members.length) return
    const body = { t: 'hi', pub: this.o.myPub, token: this.o.myToken(), app: this.o.app ?? null, n: ++this.n }
    const entries = await Promise.all(members.map((p) => sealEntry(p.keys.send, body)))
    await this._send(pack(entries), only?.addr || undefined, only?.port)
  }

  /** El miembro que está en la red con ese token, o null. @param {string} token */
  peerByToken (token) {
    const now = Date.now()
    for (const p of this.peers.values()) if (p.token === token && p.addr && now - p.seen < FORGET_MS) return p
    return null
  }

  /** @param {string} pub */
  peerByPub (pub) {
    const now = Date.now()
    for (const p of this.peers.values()) if (this.o.samePubkey(p.pub, pub) && p.addr && now - p.seen < FORGET_MS) return p
    return null
  }

  /**
   * Manda una señal a un miembro que está en la red. Devuelve false si no está.
   * @param {string} token @param {any} body
   */
  async sendSignal (token, body) {
    const p = this.peerByToken(token)
    if (!p) return false
    const text = JSON.stringify(body)
    const id = ++this.n
    const pieces = Math.max(1, Math.ceil(text.length / PIECE))
    for (let i = 0; i < pieces; i++) {
      const msg = { t: 'sig', to: p.pub, n: ++this.n, id, i, of: pieces, d: text.slice(i * PIECE, (i + 1) * PIECE) }
      await this._send(await sealEntry(p.keys.send, msg), /** @type {string} */ (p.addr), p.port)
    }
    return true
  }

  /** @param {Uint8Array} buf @param {{ address: string, port: number }} rinfo */
  async _onPacket (buf, rinfo) {
    if (buf.length > MAX_PACKET) return
    const entries = unpack(buf)
    if (!entries.length) return
    const members = await this._members()
    const w = Math.floor(Date.now() / WINDOW_MS)
    // Las etiquetas de cada miembro en esta ventana y la anterior (un reloj un poco atrasado).
    for (const e of entries) {
      const t = hex(e.tag)
      for (const p of members) {
        const [now, prev] = await Promise.all([tagFor(p.keys.recv.mac, w), tagFor(p.keys.recv.mac, w - 1)])
        if (hex(now) !== t && hex(prev) !== t) continue
        let body
        try {
          body = JSON.parse(dec.decode(await subtle().decrypt({ name: 'AES-GCM', iv: e.iv, additionalData: e.tag }, p.keys.recv.aes, e.ct)))
        } catch (_) { this.stats.dropped++; continue }
        if (typeof body?.n !== 'number' || body.n <= p.lastN - REPLAY_WINDOW || p.seenN.has(body.n)) { this.stats.dropped++; continue }
        p.seenN.add(body.n)
        if (body.n > p.lastN) {
          p.lastN = body.n
          if (p.seenN.size > REPLAY_WINDOW) for (const n of p.seenN) if (n <= p.lastN - REPLAY_WINDOW) p.seenN.delete(n)
        }
        this.stats.received++
        this._onBody(p, body, rinfo)
        break
      }
    }
  }

  /** @param {Peer} p @param {any} body @param {{ address: string, port: number }} rinfo */
  _onBody (p, body, rinfo) {
    if (body.t === 'hi') {
      if (!this.o.samePubkey(body.pub, p.pub)) return
      const fresh = !p.addr || Date.now() - p.seen >= FORGET_MS
      p.addr = rinfo.address
      p.port = rinfo.port
      p.token = typeof body.token === 'string' ? body.token : null
      p.app = typeof body.app === 'string' ? body.app : null
      p.seen = Date.now()
      this.o.onPeer?.(p.pub, { token: p.token, app: p.app })
      // Al que acaba de llegar se le contesta enseguida, para que no espere 30 s a vernos.
      if (fresh) this.hi(p).catch(() => {})
      return
    }
    if (body.t === 'sig') {
      if (!this.o.samePubkey(body.to, this.o.myPub)) return
      if (!Number.isInteger(body.of) || body.of < 1 || body.of > 64 || !Number.isInteger(body.i) || typeof body.d !== 'string') return
      let acc = p.parts.get(body.id)
      if (!acc) { acc = { of: body.of, got: new Map(), at: Date.now() }; p.parts.set(body.id, acc) }
      acc.got.set(body.i, body.d)
      for (const [id, a] of p.parts) if (Date.now() - a.at > 30_000) p.parts.delete(id)
      if (acc.got.size < acc.of) return
      p.parts.delete(body.id)
      let parsed
      try { parsed = JSON.parse([...Array(acc.of).keys()].map((i) => acc.got.get(i)).join('')) } catch (_) { return }
      this.o.onSignal(p.pub, p.token, parsed)
    }
  }
}
