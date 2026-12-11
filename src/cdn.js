/**
 * EL CDN DE LA CUENTA: lo que un aparato persistente mandó, se lo vuelve a dar a quien no lo tiene.
 *
 * Para qué (dueño, 2026-12-11): «los dispositivos persistentes deberían poder ser una especie de
 * CDN de mensajería», «vault y terminal por ejemplo». Antes, lo que la terminal le mandaba al
 * messenger de un aparato apagado esperaba 24 h en la cola del proxio, y si esa copia se perdía
 * (caducó, la bajó una página que se estaba cerrando, el agente se reinició a mitad de los
 * reintentos) ese aparato no lo tenía nunca.
 *
 * Qué hace, en corto (contrato completo en docs/cdn-de-la-cuenta.md):
 *   · el aparato que GUARDA (todo aparato Node, dueño 2026-12-11) apunta cada sobre sellado que
 *     manda por pubkey: para quién, de qué app, el cable tal cual y su huella. 7 días.
 *   · el aparato que PIDE, al identificarse, le dice a cada aparato de su cuenta «¿qué tienes
 *     para mí?» (`ask`). El que guarda contesta con las huellas (`offer`); el que pide dice cuáles
 *     ya tiene (`have`) y cuáles le faltan (`want`); el que guarda manda las que faltan TAL CUAL
 *     y olvida las que ya tiene.
 *
 * Lo que guarda es el SOBRE, no el mensaje: no se abre nada para guardarlo ni para darlo. Lo que
 * se vuelve a mandar es el mismo cable que salió la primera vez, así que llega por el camino de
 * siempre y la app lo abre y lo descarta si ya lo tenía (por su id, como con cualquier reenvío).
 *
 * Solo se da a quien era el destinatario: el `from_publickey` de la petición lo pone el proxio
 * (la conexión se identificó firmando), no quien pide.
 *
 * LO RECIBIDO, TAMBIÉN (dueño, 2026-12-11: «si abres dos messenger, el uno sí debería ser CDN del
 * otro»). Un aparato con almacén guarda además lo que LE LLEGA sellado también para otro aparato de
 * su cuenta: el sobre dice para quién va (`wrap`, una entrada por llave de cifrado), así que se
 * guarda solo para los aparatos de la cuenta que lo pueden abrir. Al darlo no se manda tal cual,
 * porque el proxio pondría como remitente al que guarda: va dentro de un `item` que dice quién lo
 * mandó, y el que lo pide lo entrega a la app con ese remitente. No hay que creerle al que guarda:
 * el sobre lo selló la llave del remitente, y la app lo comprueba como con cualquier mensaje.
 */

import { unpack } from './binpack.js'
import { isBinSealed } from './sealing.js'

/** La marca de los mensajes del CDN. Son del transporte: no suben a la app. */
export const CDN_TAG = '__dotrino_cdn__'

/** Cuánto guarda un aparato persistente lo que mandó (dueño, 2026-12-11). */
export const CDN_KEEP_MS = 7 * 24 * 60 * 60 * 1000

/** Huellas por mensaje de `offer` / `want`: una huella son 32 caracteres. */
export const CDN_MAX_HASHES = 500

/** Lo que guarda como mucho entre todos los destinatarios; al pasarse, se va lo más viejo. */
export const CDN_MAX_BYTES = 256 * 1024 * 1024

/**
 * Lo más grande que se guarda de lo RECIBIDO: al darlo va en base64 dentro de un `item`, y eso
 * tiene que caber en lo que lleva el proxio (768 KB).
 */
export const CDN_RELAY_MAX_BYTES = 512 * 1024

/**
 * @typedef {{ h: string, to: string, app: string | null, ts: number, wire: string | Uint8Array, from?: string | null }} CdnItem
 *   `from`: quién lo mandó, si este aparato lo guarda porque lo RECIBIÓ (no lo mandó él)
 * @typedef {{
 *   put (item: CdnItem): Promise<void>,
 *   list (to: string, app: string | null, now?: number): Promise<Array<{ h: string, ts: number }>>, // app null: de todas las apps
 *   get (to: string, h: string): Promise<CdnItem | null>,
 *   drop (to: string, hashes: string[]): Promise<void>,
 *   prune (now?: number): Promise<void>,
 * }} CdnStore
 */

/**
 * La huella de un cable: sha-256, los primeros 16 bytes en hex.
 * @param {string | Uint8Array} wire
 * @returns {Promise<string>}
 */
export async function wireHash (wire) {
  const bytes = typeof wire === 'string' ? new TextEncoder().encode('s' + wire) : concat(new Uint8Array([0x62]), wire)
  const d = new Uint8Array(await globalThis.crypto.subtle.digest('SHA-256', bytes))
  let out = ''
  for (let i = 0; i < 16; i++) out += d[i].toString(16).padStart(2, '0')
  return out
}

/** @param {Uint8Array} a @param {Uint8Array} b */
function concat (a, b) {
  const o = new Uint8Array(a.length + b.length)
  o.set(a, 0); o.set(b, a.length)
  return o
}

/**
 * La forma única de una llave pública para indexar: la misma llave puede llegar como JWK con los
 * campos en otro orden (el acta, el proxio). Es lo que compara `samePubkey`, en una cadena.
 * @param {string} pubkey
 * @returns {string}
 */
export function recipientKey (pubkey) {
  try {
    const k = JSON.parse(pubkey)
    if (k && typeof k.x === 'string' && typeof k.y === 'string') return `${k.kty}|${k.crv}|${k.x}|${k.y}`
  } catch (_) { /* no es JWK: la cadena tal cual */ }
  return pubkey
}

/**
 * La llave de una envoltura del sobre: SHA-256 del JWK canónico de la llave de cifrado, en hex,
 * los primeros 16 caracteres. Es el contrato del sobre v2 (`encKeyId` de `@dotrino/identity`,
 * vault/e2e.js): con esto se indexa `wrap`.
 * @param {string} encPub
 * @returns {Promise<string>}
 */
export async function wrapKeyOf (encPub) {
  const jwk = JSON.parse(encPub)
  const canon = JSON.stringify({ crv: jwk.crv, kty: jwk.kty, x: jwk.x, y: jwk.y })
  const d = new Uint8Array(await globalThis.crypto.subtle.digest('SHA-256', new TextEncoder().encode(canon)))
  let out = ''
  for (let i = 0; i < 8; i++) out += d[i].toString(16).padStart(2, '0')
  return out
}

/**
 * Para qué llaves de cifrado va un sobre (las llaves de su `wrap`), o null si el cable no es un
 * sobre v2 y no se puede saber.
 * @param {string | Uint8Array} wire
 * @returns {Set<string> | null}
 */
export function sealedFor (wire) {
  let env
  if (typeof wire === 'string') {
    try { env = JSON.parse(wire) } catch (_) { return null }
  } else {
    try { env = unpack(wire) } catch (_) { return null }
    if (!isBinSealed(env)) return null
    env = env.k
  }
  const wrap = env?.sealed?.v === 2 ? env.sealed.wrap : null
  if (!wrap || typeof wrap !== 'object') return null
  return new Set(Object.keys(wrap))
}

/** @param {string | Uint8Array} wire */
export const wireBytes = (wire) => typeof wire === 'string' ? wire.length * 2 : wire.byteLength

/** @param {unknown} h */
const isHash = (h) => typeof h === 'string' && /^[0-9a-f]{32}$/.test(h)

/**
 * Las huellas de un mensaje del CDN, comprobadas. Una lista que no es de huellas se rechaza
 * entera: un elemento raro no es «lo que se pueda», es alguien que no habla el contrato.
 * @param {unknown} list
 * @returns {string[] | null}
 */
export function cdnHashes (list) {
  if (!Array.isArray(list) || list.length > CDN_MAX_HASHES) return null
  return list.every(isHash) ? /** @type {string[]} */ (list) : null
}

/**
 * Un almacén en memoria: para pruebas, y para un aparato que quiere guardar solo mientras vive.
 * @param {{ keepMs?: number, maxBytes?: number }} [opts]
 * @returns {CdnStore}
 */
export function memoryCdnStore ({ keepMs = CDN_KEEP_MS, maxBytes = CDN_MAX_BYTES } = {}) {
  /** @type {Map<string, CdnItem>} clave `to|h` */
  const items = new Map()
  let bytes = 0
  const key = (/** @type {string} */ to, /** @type {string} */ h) => to + '|' + h
  /** @param {string} k */
  const del = (k) => { const it = items.get(k); if (it) { bytes -= wireBytes(it.wire); items.delete(k) } }
  return {
    async put (item) {
      const k = key(item.to, item.h)
      if (items.has(k)) return
      items.set(k, item)
      bytes += wireBytes(item.wire)
      // Lo más viejo primero: el Map guarda el orden de entrada.
      for (const k2 of items.keys()) { if (bytes <= maxBytes) break; del(k2) }
    },
    async list (to, app, now = Date.now()) {
      const out = []
      for (const it of items.values()) if (it.to === to && (app === null || it.app === app) && now - it.ts < keepMs) out.push({ h: it.h, ts: it.ts })
      return out
    },
    async get (to, h) {
      const it = items.get(key(to, h))
      return it && Date.now() - it.ts < keepMs ? it : null
    },
    async drop (to, hashes) { for (const h of hashes) del(key(to, h)) },
    async prune (now = Date.now()) { for (const [k, it] of items) if (now - it.ts >= keepMs) del(k) }
  }
}
