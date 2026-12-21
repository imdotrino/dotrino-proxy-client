/**
 * ECDSA P-256 keypair management using SubtleCrypto.
 *
 * Persisted in localStorage as JWK where it exists. Where it does NOT — a service
 * worker, which is where a browser extension keeps its background logic — the pair
 * used to be regenerated on every call and never stored, so the identity changed
 * every time the worker went to sleep. Any peer that knows a device by its public
 * key would see a stranger each time. IndexedDB is the fallback there: it is
 * available in workers, and it can store the CryptoKey itself, so the private key
 * stays non-extractable instead of being written out as a JWK.
 *
 * Public key in JWK form is what the proxy expects in `channel.data.publickey`.
 */
import { canonicalStringify } from './canonical.js'

const STORAGE_KEY = 'dotrino.proxy-client.keypair'
const DB_NAME = 'dotrino.proxy-client'
const DB_STORE = 'keypair'

/**
 * El par de llaves de este cliente.
 * @typedef {{ privateKey: CryptoKey, publicKey: CryptoKey, publicJwk: JsonWebKey }} Keypair
 */
/**
 * Dónde se guarda el par (`setKeypairStore`).
 * @typedef {{ get (): Promise<Partial<Keypair> | null | undefined> | Partial<Keypair> | null | undefined,
 *   set (pair: Keypair): Promise<void> | void }} KeypairStore
 */

/** @type {Keypair | null} */
let cachedKeypair = null
/** @type {KeypairStore | null} */
let injectedStore = null
let injectedExtractable = false

/**
 * Override where the keypair is kept. Takes `{ get(), set(pair) }` handling
 * `{ privateKey, publicKey, publicJwk }`. Rarely needed: the defaults already cover
 * pages (localStorage) and workers (IndexedDB).
 *
 * `extractable` matters: a store that keeps CryptoKeys as-is (IndexedDB) does not
 * need it and is safer without, but a store that serializes to disk or to text has
 * to export the private key as a JWK, and that throws on a non-extractable key. Pass
 * `{ extractable: true }` for those.
 *
 * @param {KeypairStore | null} store
 * @param {{ extractable?: boolean }} [opts]
 */
export function setKeypairStore (store, { extractable = false } = {}) {
  injectedStore = store
  injectedExtractable = !!extractable
  cachedKeypair = null
}

/** @returns {Promise<IDBDatabase>} */
function idb () {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1)
    req.onupgradeneeded = () => {
      if (!req.result.objectStoreNames.contains(DB_STORE)) req.result.createObjectStore(DB_STORE)
    }
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => reject(req.error)
  })
}

/**
 * @param {IDBDatabase} db
 * @param {IDBTransactionMode} mode
 * @param {(store: IDBObjectStore) => IDBRequest} fn
 * @returns {Promise<any>}
 */
function idbRequest (db, mode, fn) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(DB_STORE, mode)
    const req = fn(tx.objectStore(DB_STORE))
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => reject(req.error)
  })
}

/** @type {KeypairStore} */
const indexedDbStore = {
  async get () {
    const db = await idb()
    try { return await idbRequest(db, 'readonly', s => s.get(STORAGE_KEY)) } finally { db.close() }
  },
  async set (pair) {
    const db = await idb()
    try { await idbRequest(db, 'readwrite', s => s.put(pair, STORAGE_KEY)) } finally { db.close() }
  },
}

/**
 * Is there a WORKING localStorage? Not "is it defined" — Node >= 22 exposes one that
 * throws unless started with `--localstorage-file`, so checking for existence alone
 * sends the keypair down a path that fails. Anything headless without a shim would
 * crash instead of quietly falling back.
 */
function localStorageWorks () {
  try {
    if (typeof localStorage === 'undefined') return false
    const probe = STORAGE_KEY + '.probe'
    localStorage.setItem(probe, '1')
    localStorage.removeItem(probe)
    return true
  } catch (e) {
    return false
  }
}

/** @returns {KeypairStore | null} */
function fallbackStore () {
  if (injectedStore) return injectedStore
  if (!localStorageWorks() && typeof indexedDB !== 'undefined') return indexedDbStore
  return null
}

/** @returns {Promise<Keypair>} */
async function loadOrCreate () {
  if (cachedKeypair) return cachedKeypair

  const store = fallbackStore()
  if (store) {
    try {
      const saved = await store.get()
      if (saved?.privateKey && saved?.publicKey) {
        cachedKeypair = {
          privateKey: saved.privateKey,
          publicKey: saved.publicKey,
          publicJwk: saved.publicJwk || await crypto.subtle.exportKey('jwk', saved.publicKey),
        }
        return cachedKeypair
      }
    } catch (e) {
      // unreadable entry, regenerate below
    }

    // Non-extractable by default: nothing here needs to export the private key, and
    // a CryptoKey survives structured clone, so with IndexedDB it never has to leave
    // as a JWK. A store that serializes has to opt in via `setKeypairStore`.
    const extractable = store === indexedDbStore ? false : injectedExtractable
    const pair = await crypto.subtle.generateKey(
      { name: 'ECDSA', namedCurve: 'P-256' },
      extractable, ['sign', 'verify']
    )
    const publicJwk = await crypto.subtle.exportKey('jwk', pair.publicKey)
    const entry = { privateKey: pair.privateKey, publicKey: pair.publicKey, publicJwk }
    try {
      await store.set(entry)
    } catch (e) {
      // Loud on purpose. If this fails the identity is regenerated on every start,
      // and every peer that knows this device by its public key stops recognising
      // it — the exact failure this whole path exists to prevent. A silent catch
      // here means finding out days later, from the other side.
      console.error('[proxy-client] could not persist the keypair: %s', /** @type {{ message?: string } | null | undefined} */ (e)?.message || e)
      console.error('[proxy-client] identity will NOT survive a restart. If the store serializes, pass { extractable: true } to setKeypairStore.')
    }
    cachedKeypair = entry
    return cachedKeypair
  }

  if (localStorageWorks()) {
    const raw = localStorage.getItem(STORAGE_KEY)
    if (raw) {
      try {
        const { privateJwk, publicJwk } = JSON.parse(raw)
        const privateKey = await crypto.subtle.importKey(
          'jwk', privateJwk,
          { name: 'ECDSA', namedCurve: 'P-256' },
          true, ['sign']
        )
        const publicKey = await crypto.subtle.importKey(
          'jwk', publicJwk,
          { name: 'ECDSA', namedCurve: 'P-256' },
          true, ['verify']
        )
        cachedKeypair = { privateKey, publicKey, publicJwk }
        return cachedKeypair
      } catch (e) {
        // corrupt entry, regenerate
      }
    }
  }

  const pair = await crypto.subtle.generateKey(
    { name: 'ECDSA', namedCurve: 'P-256' },
    true, ['sign', 'verify']
  )
  const privateJwk = await crypto.subtle.exportKey('jwk', pair.privateKey)
  const publicJwk = await crypto.subtle.exportKey('jwk', pair.publicKey)
  if (localStorageWorks()) {
    localStorage.setItem(STORAGE_KEY, JSON.stringify({ privateJwk, publicJwk }))
  }
  cachedKeypair = { privateKey: pair.privateKey, publicKey: pair.publicKey, publicJwk }
  return cachedKeypair
}

/**
 * Returns the public key as a JWK string (what the proxy stores in data.publickey).
 * @returns {Promise<string>}
 */
export async function getPublicKeyJwk () {
  const { publicJwk } = await loadOrCreate()
  return JSON.stringify(publicJwk)
}

/**
 * Sign the canonical JSON of `data` and return base64 signature.
 * @param {unknown} data
 * @returns {Promise<string>}
 */
export async function signData (data) {
  const { privateKey } = await loadOrCreate()
  const encoder = new TextEncoder()
  const bytes = encoder.encode(canonicalStringify(data))
  const signature = await crypto.subtle.sign(
    { name: 'ECDSA', hash: { name: 'SHA-256' } },
    privateKey,
    bytes
  )
  return bufferToBase64(new Uint8Array(signature))
}

/**
 * La misma llave escrita de otra forma (el orden de los campos del JWK cambia según quien la
 * serializó: el proxio, el saludo del canal directo) da la misma clave. Para agrupar por remitente.
 * @param {string} pk @returns {string}
 */
export function pubkeyKey (pk) {
  if (typeof pk !== 'string') return ''
  try {
    const x = JSON.parse(pk)
    if (x && typeof x.x === 'string' && typeof x.y === 'string') return `${x.kty}|${x.crv}|${x.x}|${x.y}`
  } catch (_) { /* no es un JWK: se usa tal cual */ }
  return pk
}

/**
 * ¿SON LA MISMA LLAVE? Nunca `===` sobre el JWK serializado.
 *
 * Es trampa conocida del ecosistema: un JWK serializado NO es canónico, así que la misma
 * llave escrita por dos piezas distintas —o guardada por una tabla vieja y otra nueva— da
 * dos strings diferentes y `===` dice que no son la misma. Lo que identifica a una P-256
 * es el punto: `kty`, `crv`, `x` e `y`. Lo demás del JWK (`ext`, `key_ops`, `alg`, `use`)
 * es cómo se usa, no cuál es.
 *
 * Ojo con lo que esto NO cambia: el proxio enruta por el STRING exacto, así que la
 * dirección a la que se escribe sigue siendo la que te dio la app. Esto es para DECIDIR
 * si dos referencias hablan de la misma identidad, no para reemplazar una por otra.
 *
 * @param {unknown} a
 * @param {unknown} b
 * @returns {boolean}
 */
export function samePubkey (a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false
  if (a === b) return true
  try {
    const x = JSON.parse(a)
    const y = JSON.parse(b)
    return !!x && !!y && x.kty === y.kty && x.crv === y.crv && x.x === y.x && x.y === y.y
  } catch (_) {
    return false
  }
}

/**
 * Verifica una firma ajena sobre el JSON canónico de `data`.
 *
 * POR QUÉ VIVE AQUÍ Y NO SE IMPORTA DE `@dotrino/identity`, que tiene la misma función
 * (`verifyDeviceSig` en `/capabilities`): esa ruta arrastra `vault/core.js` entero —tres
 * mil líneas de bóveda, con el acta, el contenido y el cliente remoto detrás— por un
 * `crypto.subtle.verify` de tres líneas, y este paquete lo importan ~30 PWAs. La capa de
 * firma de este cliente ya era deliberadamente sin dependencias (mira `signData` justo
 * arriba: tampoco usa el pilar); esto es su operación inversa, no un esquema nuevo.
 *
 * Que no se separen no se deja a la buena fe: `test/encpub.test.mjs` firma con
 * `@dotrino/identity` y verifica con esto, y al revés. Si el pilar cambiara de algoritmo
 * o de canonicalización, esa prueba se pone roja el mismo día.
 *
 * Devuelve `false` ante una clave ilegible o una firma corrupta — no lanza. Es la
 * respuesta correcta a «¿esto lo firmó él?» cuando lo que llega es basura.
 *
 * @param {string} publickeyJwkStr  JWK público serializado (lo mismo que viaja en el cable)
 * @param {any} data
 * @param {string} signatureB64
 * @returns {Promise<boolean>}
 */
export async function verifyData (publickeyJwkStr, data, signatureB64) {
  if (typeof publickeyJwkStr !== 'string' || typeof signatureB64 !== 'string') return false
  try {
    const jwk = JSON.parse(publickeyJwkStr)
    const key = await crypto.subtle.importKey(
      'jwk', jwk,
      { name: 'ECDSA', namedCurve: 'P-256' },
      false, ['verify']
    )
    const bytes = new TextEncoder().encode(canonicalStringify(data))
    return crypto.subtle.verify(
      { name: 'ECDSA', hash: { name: 'SHA-256' } },
      key,
      base64ToBuffer(signatureB64),
      bytes
    )
  } catch (e) {
    return false
  }
}

/** @param {Uint8Array} bytes @returns {string} */
function bufferToBase64 (bytes) {
  let binary = ''
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i])
  return btoa(binary)
}

/** @param {string} b64 @returns {Uint8Array<ArrayBuffer>} */
function base64ToBuffer (b64) {
  const bin = atob(b64)
  const out = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i)
  return out
}

/**
 * Build the {data, signature} envelope for a channel name.
 * @param {string} channelName
 * @param {Record<string, unknown>} [extraData]
 * @returns {Promise<{ data: Record<string, unknown> & { name: string, publickey: string }, signature: string }>}
 */
export async function buildSignedChannel (channelName, extraData = {}) {
  const publickey = await getPublicKeyJwk()
  // `name` (clave del canal) y `publickey` son AUTORITATIVOS: van DESPUÉS del
  // spread para que extraData no pueda pisarlos. extraData es solo metadata
  // (p.ej. nickname, roomName, gameType); si trae `name` no debe cambiar el
  // canal bajo el que se publica/lista (era un bug que rompía el descubrimiento
  // del lobby, que publica con { name: <roomName> } como extra).
  const data = { ...extraData, name: channelName, publickey }
  const signature = await signData(data)
  return { data, signature }
}
