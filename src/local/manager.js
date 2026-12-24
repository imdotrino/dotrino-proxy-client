/**
 * EL ESCALÓN 1 DE LA ESCALERA: la otra punta está en ESTA máquina (docs/socket-local.md).
 *
 * Misma forma que `WebRTCManager` y `BluetoothManager`, así el cliente lo trata igual: se manda
 * con `trySend` / `sendDirect`, se pregunta con `isOpen`. Lo que cambia es cómo se abre: no hay
 * señalización. Cada cliente con `local: true` escucha en un socket que se llama como su LLAVE,
 * en una carpeta que solo abre su usuario; quien quiere hablarle a esa llave mira si el socket
 * está y se conecta. Sin proxio y sin esperar: es el camino que hay AHORA.
 *
 * ALCANZAR EL SOCKET NO AUTORIZA NADA. Al conectar, cada punta firma con su identidad el reto de
 * la otra (la misma `sign` de `identifyAs`), y la que marcó comprueba que contesta la llave a la
 * que marcó. Lo que viaja después es lo mismo que por el proxio: sobres sellados.
 *
 * No toca el sistema: habla con un ADAPTADOR (node.js en Node; uno en memoria en las pruebas).
 *
 *   listen(id, onConn)   Promise<{ close() }>   escucha en el socket de `id`
 *   exists(id)           boolean                ¿hay un socket con ese nombre? (no conecta)
 *   connect(id)          Promise<Conn>
 *       Conn = { write(bytes), onData(cb), onClose(cb), close() }
 */

import { canonicalStringify } from '../canonical.js'

/** Lo que firma cada punta: el reto de la otra y su saludo. Con contexto, para que no sirva en otro sitio. */
export const LOCAL_CTX = 'dotrino:local/1'
/** Lo más que se espera a que la otra punta se identifique. Es la misma máquina: o contesta ya o no está. */
export const HANDSHAKE_MS = 3000
/** El tope de un marco: el de una parte por canal directo, con holgura. Lo grande va en partes (parts.js). */
export const MAX_FRAME = 4 * 1024 * 1024

const T_CONTROL = 0
const T_TEXT = 1
const T_BYTES = 2

/** @typedef {{ write: (b: Uint8Array) => void, onData: (cb: (b: Uint8Array) => void) => void, onClose: (cb: () => void) => void, close: () => void, idle?: () => void, pending?: () => number }} Conn */
/** @typedef {{ listen: (id: string, onConn: (c: Conn) => void) => Promise<{ close: () => void }>, exists: (id: string) => boolean, connect: (id: string) => Promise<Conn> }} LocalAdapter */
/** @typedef {{ publickey: string, token: string | null, app?: string | null, speaks?: string[], encpub?: any }} LocalHello */
/** @typedef {{ token: string, pubkey: string, conn: Conn, hello: LocalHello }} LocalPeer */

/** @param {number} type @param {Uint8Array} body */
function frame (type, body) {
  const out = new Uint8Array(5 + body.length)
  new DataView(out.buffer).setUint32(0, body.length + 1)
  out[4] = type
  out.set(body, 5)
  return out
}

/** Junta lo que llega en marcos completos. @param {(type: number, body: Uint8Array) => void} onFrame */
function reader (onFrame) {
  let buf = new Uint8Array(0)
  return (/** @type {Uint8Array} */ chunk) => {
    const next = new Uint8Array(buf.length + chunk.length)
    next.set(buf); next.set(chunk, buf.length); buf = next
    while (buf.length >= 4) {
      const len = new DataView(buf.buffer, buf.byteOffset).getUint32(0)
      if (len < 1 || len > MAX_FRAME + 1) throw new Error(`local: frame of ${len} bytes`)
      if (buf.length < 4 + len) return
      onFrame(buf[4], buf.subarray(5, 4 + len))
      buf = buf.slice(4 + len)
    }
  }
}

const enc = new TextEncoder()
const dec = new TextDecoder()
/** @param {Uint8Array} b */
const json = (b) => JSON.parse(dec.decode(b))
const nonce = () => {
  const b = new Uint8Array(16)
  globalThis.crypto.getRandomValues(b)
  return Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('')
}

/**
 * EL NOMBRE DEL SOCKET DE UNA LLAVE: el punto de la P-256 (`x`, `y`), resumido. No el JWK tal
 * cual: la misma llave escrita por dos piezas da dos strings (ver `samePubkey`).
 * @param {string} publickey
 * @returns {Promise<string>}
 */
export async function localId (publickey) {
  const k = JSON.parse(publickey)
  if (!k || typeof k.x !== 'string' || typeof k.y !== 'string') throw new Error('local: the public key is not a P-256 JWK')
  const digest = await globalThis.crypto.subtle.digest('SHA-256', enc.encode(`${k.crv}.${k.x}.${k.y}`))
  return Array.from(new Uint8Array(digest).subarray(0, 12), (x) => x.toString(16).padStart(2, '0')).join('')
}

export class LocalManager {
  /**
   * @param {{
   *   self: () => { publickey: string, sign: (data: any) => Promise<any>, hello: () => Promise<LocalHello> },
   *   verify: (publickey: string, data: any, signature: string) => Promise<boolean>,
   *   samePubkey: (a: string, b: string) => boolean,
   *   onPeer: (peer: LocalPeer) => void | Promise<void>,
   *   deliverMessage: (from: string, parsed: any, meta: any) => void,
   *   emit: (event: string, ...args: any[]) => void,
   *   count?: (dir: 'in' | 'out', token: string, bytes: number, route: 'socket') => void,
   * }} o
   */
  constructor (o) {
    this.o = o
    /** @type {LocalAdapter | null} */
    this.adapter = null
    /** @type {Map<string, LocalPeer>} token → canal abierto */
    this.peers = new Map()
    /** @type {Map<string, Promise<string | null>>} id → apertura en vuelo */
    this.opening = new Map()
    /** @type {{ close: () => void } | null} */
    this.server = null
    /** @type {string | null} */
    this.myId = null
    /** @type {Set<Conn>} conexiones que todavía se están identificando: `stop` también las corta */
    this.handshaking = new Set()
  }

  get available () { return !!this.adapter }

  /** Empieza a escuchar en el socket de mi llave. @param {LocalAdapter} adapter */
  async start (adapter) {
    this.adapter = adapter
    const { publickey } = this.o.self()
    this.myId = await localId(publickey)
    this.server = await adapter.listen(this.myId, (conn) => { this._serve(conn).catch((e) => { if (this.adapter) this.o.emit('local_fail', null, e); conn.close() }) })
  }

  async stop () {
    // `adapter = null` PRIMERO: una conexión que termina de identificarse después de esto se
    // corta en `_opened` en vez de quedar registrada en un gestor parado, que recibiría y se
    // tragaría lo que le manden (lo cazó la bóveda alojada: cada sesión dejaba una así).
    this.adapter = null
    this.server?.close()
    this.server = null
    for (const conn of this.handshaking) conn.close()
    this.handshaking.clear()
    for (const p of this.peers.values()) p.conn.close()
    this.peers.clear()
  }

  /** ¿Está esa llave en esta máquina? Mira el socket, no conecta. @param {string} pubkey */
  async here (pubkey) {
    if (!this.adapter) return false
    const id = await localId(pubkey)
    // Se mira otra vez: `stop` pudo llegar mientras se resumía la llave.
    return id !== this.myId && !!this.adapter?.exists(id)
  }

  /** El token del canal abierto con esa llave, o null. @param {string} pubkey */
  tokenOf (pubkey) {
    for (const p of this.peers.values()) if (this.o.samePubkey(p.pubkey, pubkey)) return p.token
    return null
  }

  /**
   * ABRE (o reusa) el canal con esa llave. Devuelve el token por el que se le habla, o null si
   * no está en esta máquina o no contestó como esa llave.
   * @param {string} pubkey
   * @returns {Promise<string | null>}
   */
  async open (pubkey) {
    const have = this.tokenOf(pubkey)
    if (have) return have
    if (!(await this.here(pubkey))) return null
    const id = await localId(pubkey)
    const inflight = this.opening.get(id)
    if (inflight) return inflight
    const p = this._dial(id, pubkey).catch((e) => {
      if (this.adapter) this.o.emit('local_fail', pubkey, e)
      return null
    }).finally(() => this.opening.delete(id))
    this.opening.set(id, p)
    return p
  }

  /** @param {string} id @param {string} pubkey @returns {Promise<string | null>} */
  async _dial (id, pubkey) {
    const conn = await /** @type {LocalAdapter} */ (this.adapter).connect(id)
    if (!this.adapter) { conn.close(); throw new Error('local: stopped') }
    const hs = this._handshake(conn)
    const mine = nonce()
    hs.send({ t: 'hi', nonce: mine })
    const them = await hs.next()
    if (them.t !== 'me' || !this.o.samePubkey(them.hello?.publickey, pubkey)) throw new Error('local: the socket did not answer as that key')
    if (!(await this._proves(them, mine))) throw new Error('local: bad signature from the socket')
    hs.send(await this._me(them.nonce))
    return this._opened(conn, hs, them.hello)
  }

  /** @param {Conn} conn */
  async _serve (conn) {
    const hs = this._handshake(conn)
    const hi = await hs.next()
    if (hi.t !== 'hi' || typeof hi.nonce !== 'string') throw new Error('local: no greeting')
    const mine = nonce()
    hs.send({ ...(await this._me(hi.nonce)), nonce: mine })
    const them = await hs.next()
    if (them.t !== 'me' || !(await this._proves(them, mine))) throw new Error('local: bad signature from the caller')
    await this._opened(conn, hs, them.hello)
  }

  /** Mi saludo, firmado sobre el reto de la otra punta. @param {string} theirNonce */
  async _me (theirNonce) {
    const { sign, hello } = this.o.self()
    const h = await hello()
    const signed = await sign({ ctx: LOCAL_CTX, nonce: theirNonce, hello: h })
    const sig = typeof signed === 'string' ? signed : signed?.signature
    if (typeof sig !== 'string') throw new Error('local: sign() returned no signature')
    return { t: 'me', hello: h, sig }
  }

  /** @param {any} msg @param {string} myNonce */
  async _proves (msg, myNonce) {
    const h = msg.hello
    if (!h || typeof h.publickey !== 'string' || typeof msg.sig !== 'string') return false
    return this.o.verify(h.publickey, { ctx: LOCAL_CTX, nonce: myNonce, hello: h }, msg.sig)
  }

  /**
   * Los marcos de la conexión mientras se identifican, y después los mensajes.
   * @param {Conn} conn
   */
  _handshake (conn) {
    this.handshaking.add(conn)
    /** @type {any[]} */
    const queue = []
    /** @type {((m: any) => void) | null} */
    let waiter = null
    /** @type {((e: Error) => void) | null} */
    let fail = null
    /** @type {((type: number, body: Uint8Array) => void) | null} */
    let after = null
    let closed = false
    const read = reader((type, body) => {
      if (after) return after(type, body)
      if (type !== T_CONTROL) throw new Error('local: data before the handshake')
      const m = json(body)
      if (waiter) { const w = waiter; waiter = null; fail = null; w(m) } else queue.push(m)
    })
    conn.onData((b) => { try { read(b) } catch (e) { conn.close() } })
    conn.onClose(() => { closed = true; this.handshaking.delete(conn); if (fail) fail(new Error('local: closed during the handshake')) })
    return {
      /** @param {any} m */
      send: (m) => conn.write(frame(T_CONTROL, enc.encode(canonicalStringify(m)))),
      /** @returns {Promise<any>} */
      next: () => {
        if (queue.length) return Promise.resolve(queue.shift())
        if (closed) return Promise.reject(new Error('local: closed during the handshake'))
        return new Promise((resolve, reject) => {
          const t = setTimeout(() => { waiter = null; reject(new Error('local: the other end did not identify itself')) }, HANDSHAKE_MS)
          t.unref?.()
          waiter = (m) => { clearTimeout(t); resolve(m) }
          fail = (e) => { clearTimeout(t); reject(e) }
        })
      },
      /** @param {(type: number, body: Uint8Array) => void} fn */
      onFrames: (fn) => { after = fn },
    }
  }

  /**
   * @param {Conn} conn @param {ReturnType<LocalManager['_handshake']>} hs @param {LocalHello} hello
   * @returns {Promise<string | null>}
   */
  async _opened (conn, hs, hello) {
    // El token: el del proxio si la otra punta tiene uno (así es la MISMA dirección por todos los
    // caminos), y si no, uno propio de este canal.
    const token = typeof hello.token === 'string' && hello.token ? hello.token : `local:${await localId(hello.publickey)}`
    this.handshaking.delete(conn)
    if (!this.adapter) { conn.close(); throw new Error('local: stopped') }
    conn.idle?.()
    const old = this.peers.get(token)
    if (old && old.conn !== conn) old.conn.close()
    /** @type {LocalPeer} */
    const peer = { token, pubkey: hello.publickey, conn, hello }
    this.peers.set(token, peer)
    hs.onFrames((type, body) => {
      if (type === T_TEXT) {
        const raw = dec.decode(body)
        let parsed = null
        try { parsed = JSON.parse(raw) } catch (_) {}
        this.o.count?.('in', token, body.length, 'socket')
        this.o.deliverMessage(token, parsed ?? raw, { raw, timestamp: Date.now(), via: 'socket' })
      } else if (type === T_BYTES) {
        this.o.count?.('in', token, body.length, 'socket')
        this.o.deliverMessage(token, body.slice(), { timestamp: Date.now(), via: 'socket' })
      }
    })
    conn.onClose(() => {
      if (this.peers.get(token)?.conn === conn) this.peers.delete(token)
      this.o.emit('local_close', token)
    })
    await this.o.onPeer(peer)
    this.o.emit('local_open', token, hello.publickey)
    return token
  }

  // ---------- envío ----------

  /** @param {string} to @param {string | Uint8Array} wire @returns {boolean} */
  trySend (to, wire) {
    const p = this.peers.get(to)
    if (!p) return false
    const body = typeof wire === 'string' ? enc.encode(wire) : wire
    if (body.length > MAX_FRAME) return false
    p.conn.write(frame(typeof wire === 'string' ? T_TEXT : T_BYTES, body))
    this.o.count?.('out', to, body.length, 'socket')
    return true
  }

  /**
   * Como `trySend`, esperando a que el socket vacíe lo pendiente: para las partes de un grande.
   * @param {string} to @param {string | Uint8Array} wire @param {number} [highWater]
   */
  async sendDirect (to, wire, highWater = 1024 * 1024) {
    const p = this.peers.get(to)
    if (!p) return false
    const since = Date.now()
    while ((p.conn.pending?.() || 0) > highWater) {
      await new Promise((r) => setTimeout(r, 5))
      if (this.peers.get(to) !== p) return false
      if (Date.now() - since > 5000) return false
    }
    return this.trySend(to, wire)
  }

  /** @param {string} to */
  isOpen (to) { return this.peers.has(to) }
}
