/**
 * EL BUZÓN DEL PERFIL (docs/transporte-del-perfil.md §4).
 *
 * Para lo que pasa de una parte (768 KB) cuando no hay canal directo con la otra punta; va antes
 * que el proxio en partes (dueño, 2026-12-15). El archivo
 * se sube UNA VEZ, aunque vaya a varios aparatos (dueño, 2026-12-07: «solo debería mandar la url
 * del paquete para que lo baje cada device»): se cifra con una llave nueva (AES-256-GCM), se sube
 * a SU bucket con una URL firmada (`identity.vaultTransport('mailbox')`), y a cada aparato le va
 * por el proxio un aviso pequeño y SELLADO para él con la URL, la llave y el hash. El aviso sellado
 * dice quién envía; el hash, que lo bajado es lo que se subió.
 *
 * El almacén ve bytes cifrados, tamaño y horas. El destinatario no necesita tener nada configurado:
 * baja del bucket del que envía. El bucket borra solo (su regla de caducidad), nadie más.
 */
import { errorWithCode } from './errors.js'

export const MAILBOX_TAG = '__dotrino_mailbox'
/**
 * Lo más que se acepta bajar de un buzón, sumando sus partes (dueño, 2026-12-15: pasar de 512 MB).
 * Quien recibe arma el mensaje entero en memoria (la app lo recibe entero): el tope lo protege de
 * un aviso con un tamaño que no puede caber.
 */
export const MAILBOX_MAX_BYTES = 2 * 1024 * 1024 * 1024
/**
 * LO GRANDE VA EN PARTES (2026-12-15). Hasta esto de claro, un solo objeto, como siempre. Más,
 * objetos de este tamaño, cada uno con su URL firmada y cifrado por su cuenta: así ni quien sube
 * ni quien baja tiene el cifrado entero en memoria a la vez que el claro, y no hace falta la
 * subida multiparte de S3 (que pediría a la bóveda firmar tres operaciones más).
 */
export const MAILBOX_PART_BYTES = 64 * 1024 * 1024
/** Lo más que se acepta de un objeto suelto (los avisos de antes eran de uno, hasta 512 MB). */
const MAILBOX_SINGLE_MAX_BYTES = 512 * 1024 * 1024 + 16
/** Tope de partes de un aviso (2 GB en partes de 64 MB, con margen). */
const MAILBOX_MAX_PARTS = 64
/**
 * El progreso de la bajada se cuenta en bloques de 64 KiB, no en bytes: así `got * 100` no
 * desborda un Int de 32 bits en Kotlin/Swift con 512 MB, y la app lo pinta igual que las partes.
 */
export const MAILBOX_PROGRESS_BLOCK = 64 * 1024

const enc = new TextEncoder()
const dec = new TextDecoder()

/**
 * Lo grande sin camino: el error de §5. Dice que en la misma red sí funciona, porque es lo
 * primero que el usuario puede hacer sin configurar nada.
 * @param {number} len @param {boolean} bin
 */
export function needsDirectOrConfig (len, bin) {
  return errorWithCode(
    `${len} ${bin ? 'bytes' : 'chars'}: the proxy carries at most 25 MB live and 8 MB waiting for a device that is offline; more than that works on the same network (direct WebRTC), over Bluetooth, or with a TURN server or a mailbox set up in your vault`,
    'needs-direct-or-config')
}

/** @param {Uint8Array} bytes */
export async function sha256Hex (bytes) {
  const d = new Uint8Array(await globalThis.crypto.subtle.digest('SHA-256', /** @type {BufferSource} */ (bytes)))
  return Array.from(d, (x) => x.toString(16).padStart(2, '0')).join('')
}

/**
 * NADA SE QUEDA COLGADO (dueño, 2026-12-16: «lo importante es que se garantice el salto en falla»).
 * Un túnel que acepta la conexión y no manda nada, o un bucket que no contesta, dejaba la subida o
 * la bajada esperando para siempre: ni fallaba ni subía de escalón. Una bajada que pasa esto sin
 * recibir un byte se corta (`mailbox-stalled`), y una subida tiene este plazo más 1 s por cada
 * 128 KB. Con el corte, quien envía prueba el siguiente escalón; quien recibe se lo dice al que envió.
 */
export const MAILBOX_IDLE_MS = 30_000

/**
 * Corre `work(arm, signal)` y lo corta si pasan `ms` sin que `arm()` lo vuelva a armar.
 * @template T
 * @param {number} ms @param {string} what
 * @param {(arm: () => void, signal: AbortSignal | undefined) => Promise<T>} work
 * @returns {Promise<T>}
 */
async function withIdle (ms, what, work) {
  const ac = typeof AbortController === 'function' ? new AbortController() : null
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let timer
  /** @type {(e: Error) => void} */
  let stop = () => {}
  const stalled = new Promise((_resolve, reject) => { stop = reject })
  const arm = () => {
    clearTimeout(timer)
    timer = setTimeout(() => {
      stop(errorWithCode(`mailbox: the ${what} stalled (nothing for ${Math.round(ms / 1000)} s)`, 'mailbox-stalled'))
      ac?.abort()
    }, ms)
  }
  arm()
  try { return await Promise.race([work(arm, ac?.signal), /** @type {Promise<never>} */ (stalled)]) } finally { clearTimeout(timer) }
}

/** PUT con plazo. @param {typeof fetch} fetchImpl @param {string} url @param {Uint8Array} bytes @param {number} idleMs @param {string} what */
const putWithin = (fetchImpl, url, bytes, idleMs, what) =>
  // 1 s por cada 128 KB con el plazo de 30 s (se escala con él: las pruebas lo acortan).
  withIdle(idleMs + Math.ceil(bytes.length / (128 * 1024)) * Math.ceil(idleMs / 30), what, (_arm, signal) =>
    fetchImpl(url, { method: 'PUT', body: /** @type {BodyInit} */ (/** @type {unknown} */ (bytes)), ...(signal ? { signal } : {}) }))

/**
 * GET con plazo entre trozos: lo bajado, o el error con su `status`.
 * @param {typeof fetch} fetchImpl @param {string} url @param {number} size @param {((got: number, of: number) => void) | undefined} onProgress @param {number} idleMs @param {string} what
 */
const getWithin = (fetchImpl, url, size, onProgress, idleMs, what) =>
  withIdle(idleMs, what, async (arm, signal) => {
    const res = await fetchImpl(url, signal ? { signal } : undefined)
    if (!res.ok) throw Object.assign(errorWithCode(`mailbox: the ${what} failed (${res.status})`, 'mailbox-fetch-failed'), { status: res.status })
    arm()
    return readBody(res, size, (got, of) => { arm(); onProgress?.(got, of) })
  })

/** @param {Uint8Array} b */
const toB64 = (b) => { let s = ''; for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode(...b.subarray(i, i + 0x8000)); return btoa(s) }
/** @param {string} s */
const fromB64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0))

/**
 * Cifra el mensaje con una llave nueva, lo sube una vez y devuelve el aviso (sin sellar: lo sella
 * el cliente para cada destinatario). Más de `MAILBOX_PART_BYTES`, en partes (ver arriba).
 * @param {{ mailbox: () => Promise<{ put: string, get: string, expires: number }> }} transport
 * @param {Uint8Array | string} whole  el mensaje medido: bytes empaquetados (`bin`) o su JSON
 * @param {{ fetchImpl?: typeof fetch, id?: string, idleMs?: number }} [opts]  `id`: el del mensaje, el mismo en cada reintento; `idleMs`: el plazo (`MAILBOX_IDLE_MS`)
 */
export async function postToMailbox (transport, whole, { fetchImpl = globalThis.fetch, id, idleMs = MAILBOX_IDLE_MS } = {}) {
  const k = whole instanceof Uint8Array ? 'bin' : 'json'
  const plain = whole instanceof Uint8Array ? whole : enc.encode(whole)
  if (plain.length > MAILBOX_PART_BYTES) return postParts(transport, plain, k, { fetchImpl, id, idleMs })
  const box = await transport.mailbox()
  if (!box || typeof box.put !== 'string' || typeof box.get !== 'string') {
    throw errorWithCode('mailbox: the transport gave no upload URL', 'mailbox-bad-urls')
  }
  const raw = globalThis.crypto.getRandomValues(new Uint8Array(32))
  const iv = globalThis.crypto.getRandomValues(new Uint8Array(12))
  const key = await globalThis.crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt'])
  const bytes = new Uint8Array(await globalThis.crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, /** @type {BufferSource} */ (plain)))
  const res = await putWithin(fetchImpl, box.put, bytes, idleMs, 'upload')
  if (!res.ok) throw Object.assign(errorWithCode(`mailbox: the upload failed (${res.status})`, 'mailbox-upload-failed'), { status: res.status })
  return { t: MAILBOX_TAG, get: box.get, sha256: await sha256Hex(bytes), size: bytes.length, k, key: toB64(raw), iv: toB64(iv), expires: box.expires, ...(id ? { id } : {}) }
}

/**
 * El nonce de la parte `i`: el `iv` del aviso con sus 4 últimos bytes sumados a `i`. Cada parte
 * lleva además `i/n` como dato autenticado: una parte cambiada de sitio, o un aviso al que le
 * quitan la última, no abre.
 * @param {Uint8Array} iv @param {number} i
 */
function partNonce (iv, i) {
  const out = new Uint8Array(iv)
  const v = new DataView(out.buffer)
  v.setUint32(8, (v.getUint32(8) + i) >>> 0)
  return out
}
/** @param {number} i @param {number} n */
const partAad = (i, n) => enc.encode(`${MAILBOX_TAG}:${i}/${n}`)

/**
 * Lo grande, en partes: una URL firmada por parte, cada una cifrada por su cuenta con la misma llave.
 * @param {{ mailbox: () => Promise<{ put: string, get: string, expires: number }> }} transport
 * @param {Uint8Array} plain @param {'bin' | 'json'} k
 * @param {{ fetchImpl: typeof fetch, id?: string, idleMs: number }} opts
 */
async function postParts (transport, plain, k, { fetchImpl, id, idleMs }) {
  const n = Math.ceil(plain.length / MAILBOX_PART_BYTES)
  if (n > MAILBOX_MAX_PARTS || plain.length + 16 * n > MAILBOX_MAX_BYTES) {
    throw errorWithCode(`mailbox: ${plain.length} bytes is more than the mailbox takes (${MAILBOX_MAX_BYTES})`, 'mailbox-too-big')
  }
  const raw = globalThis.crypto.getRandomValues(new Uint8Array(32))
  const iv = globalThis.crypto.getRandomValues(new Uint8Array(12))
  const key = await globalThis.crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt'])
  const parts = []
  let expires = Infinity
  let size = 0
  for (let i = 0; i < n; i++) {
    const box = await transport.mailbox()
    if (!box || typeof box.put !== 'string' || typeof box.get !== 'string') {
      throw errorWithCode('mailbox: the transport gave no upload URL', 'mailbox-bad-urls')
    }
    const chunk = plain.subarray(i * MAILBOX_PART_BYTES, (i + 1) * MAILBOX_PART_BYTES)
    const bytes = new Uint8Array(await globalThis.crypto.subtle.encrypt({ name: 'AES-GCM', iv: partNonce(iv, i), additionalData: partAad(i, n) }, key, /** @type {BufferSource} */ (chunk)))
    const res = await putWithin(fetchImpl, box.put, bytes, idleMs, `upload of part ${i + 1} of ${n}`)
    if (!res.ok) throw Object.assign(errorWithCode(`mailbox: the upload of part ${i + 1} of ${n} failed (${res.status})`, 'mailbox-upload-failed'), { status: res.status })
    parts.push({ get: box.get, sha256: await sha256Hex(bytes), size: bytes.length })
    size += bytes.length
    expires = Math.min(expires, Number(box.expires) || 0)
  }
  return { t: MAILBOX_TAG, parts, size, k, key: toB64(raw), iv: toB64(iv), expires, ...(id ? { id } : {}) }
}

/**
 * ¿Falló por algo que puede pasar solo? Sin red, un corte a mitad o el bucket con un 5xx/429 sí: el
 * aviso se vuelve a intentar (el de la cola no se acusa). Un aviso malo, un contenido que no cuadra
 * o un 4xx (la URL caducó, el objeto ya no está) no: reintentarlo daría lo mismo.
 * @param {unknown} e @returns {boolean}
 */
export function mailboxTransient (e) {
  const code = /** @type {any} */ (e)?.code
  if (!code) return true
  if (code !== 'mailbox-fetch-failed') return false
  const status = /** @type {any} */ (e)?.status
  return typeof status !== 'number' || status >= 500 || status === 429 || status === 408
}

/**
 * «NO PUDE BAJARLO» (dueño, 2026-12-15): quien recibe un aviso y no lo baja se lo dice a quien lo
 * mandó, sellado, con el id del mensaje y la instancia (`rid`) que vinieron en el aviso. Quien lo
 * mandó lo reenvía por el siguiente escalón. `{ t, id, rid, via, code, status? }`.
 */
export const MAILBOX_NACK_TAG = '__dotrino_mailbox_nack'
/** @param {any} o */
export const isMailboxNack = (o) => !!(o && typeof o === 'object' && o.t === MAILBOX_NACK_TAG && typeof o.id === 'string')

/** @param {any} o */
export const isMailboxNotice = (o) => !!(o && typeof o === 'object' && o.t === MAILBOX_TAG)

/** El id del mensaje al que apunta un aviso, o null si no lo trae. @param {any} notice @returns {string | null} */
export const mailboxMessageId = (notice) => typeof notice?.id === 'string' && notice.id && notice.id.length <= 64 ? notice.id : null

/**
 * Baja lo que dice el aviso, lo comprueba y lo descifra: devuelve el mensaje como lo mandó la app.
 * Se para si algo no cuadra (URL, tamaño, hash, llave): nada de entregar a medias.
 * `onProgress(got, of)` va diciendo los bytes bajados (para el «recibiendo…» de la app).
 * @param {any} notice
 * @param {{ fetchImpl?: typeof fetch, unpack: (b: Uint8Array) => any, onProgress?: (got: number, of: number) => void, idleMs?: number }} opts
 */
export async function fetchFromMailbox (notice, { fetchImpl = globalThis.fetch, unpack, onProgress, idleMs = MAILBOX_IDLE_MS }) {
  if (notice && 'parts' in notice) return fetchParts(notice, { fetchImpl, unpack, onProgress, idleMs })
  const { get, sha256, size, k, key, iv } = notice || {}
  let url
  try { url = new URL(get) } catch { url = null }
  if (!url || url.protocol !== 'https:') throw errorWithCode('mailbox: the notice has no https URL', 'mailbox-bad-notice')
  if (typeof sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(sha256)) throw errorWithCode('mailbox: the notice has no sha256', 'mailbox-bad-notice')
  if (!Number.isInteger(size) || size <= 0 || size > MAILBOX_SINGLE_MAX_BYTES) throw errorWithCode('mailbox: the notice has a bad size', 'mailbox-bad-notice')
  const { raw, nonce } = noticeKey(k, key, iv)
  const bytes = await getWithin(fetchImpl, url.href, size, onProgress, idleMs, 'download')
  if (bytes.length !== size) throw errorWithCode(`mailbox: got ${bytes.length} bytes, the notice said ${size}`, 'mailbox-bad-content')
  if (await sha256Hex(bytes) !== sha256) throw errorWithCode('mailbox: the hash does not match', 'mailbox-bad-content')
  const ck = await globalThis.crypto.subtle.importKey('raw', /** @type {BufferSource} */ (raw), 'AES-GCM', false, ['decrypt'])
  let plain
  try { plain = new Uint8Array(await globalThis.crypto.subtle.decrypt({ name: 'AES-GCM', iv: /** @type {BufferSource} */ (nonce) }, ck, /** @type {BufferSource} */ (bytes))) }
  catch { throw errorWithCode('mailbox: the content does not open with the notice key', 'mailbox-bad-content') }
  return k === 'bin' ? unpack(plain) : JSON.parse(dec.decode(plain))
}

/**
 * La llave y el nonce de un aviso, comprobados.
 * @param {any} k @param {any} key @param {any} iv
 */
function noticeKey (k, key, iv) {
  if (k !== 'bin' && k !== 'json') throw errorWithCode('mailbox: the notice has a bad kind', 'mailbox-bad-notice')
  let raw, nonce
  try { raw = fromB64(key); nonce = fromB64(iv) } catch { raw = null; nonce = null }
  if (!raw || raw.length !== 32 || !nonce || nonce.length !== 12) throw errorWithCode('mailbox: the notice has a bad key', 'mailbox-bad-notice')
  return { raw, nonce }
}

/**
 * Un aviso en partes: se comprueba entero antes de bajar nada, y después se baja, se comprueba y
 * se descifra parte a parte en el mensaje final. Nada de entregar a medias.
 * @param {any} notice
 * @param {{ fetchImpl: typeof fetch, unpack: (b: Uint8Array) => any, onProgress?: (got: number, of: number) => void, idleMs: number }} opts
 */
async function fetchParts (notice, { fetchImpl, unpack, onProgress, idleMs }) {
  const { parts, size, k, key, iv } = notice
  if (!Array.isArray(parts) || parts.length < 2 || parts.length > MAILBOX_MAX_PARTS) throw errorWithCode('mailbox: the notice has bad parts', 'mailbox-bad-notice')
  const urls = parts.map((p) => {
    let url
    try { url = new URL(p?.get) } catch { url = null }
    if (!url || url.protocol !== 'https:') throw errorWithCode('mailbox: a part has no https URL', 'mailbox-bad-notice')
    if (typeof p.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(p.sha256)) throw errorWithCode('mailbox: a part has no sha256', 'mailbox-bad-notice')
    if (!Number.isInteger(p.size) || p.size <= 16 || p.size > MAILBOX_PART_BYTES + 16) throw errorWithCode('mailbox: a part has a bad size', 'mailbox-bad-notice')
    return url
  })
  const total = parts.reduce((a, p) => a + p.size, 0)
  if (total !== size || total > MAILBOX_MAX_BYTES) throw errorWithCode('mailbox: the notice has a bad size', 'mailbox-bad-notice')
  const { raw, nonce } = noticeKey(k, key, iv)
  const ck = await globalThis.crypto.subtle.importKey('raw', /** @type {BufferSource} */ (raw), 'AES-GCM', false, ['decrypt'])
  const n = parts.length
  const plain = new Uint8Array(total - 16 * n)
  let at = 0
  let done = 0
  for (let i = 0; i < n; i++) {
    const p = parts[i]
    const bytes = await getWithin(fetchImpl, urls[i].href, p.size, onProgress && ((got) => onProgress(done + got, total)), idleMs, `download of part ${i + 1} of ${n}`)
    if (bytes.length !== p.size) throw errorWithCode(`mailbox: part ${i + 1} has ${bytes.length} bytes, the notice said ${p.size}`, 'mailbox-bad-content')
    if (await sha256Hex(bytes) !== p.sha256) throw errorWithCode(`mailbox: the hash of part ${i + 1} does not match`, 'mailbox-bad-content')
    let chunk
    try { chunk = new Uint8Array(await globalThis.crypto.subtle.decrypt({ name: 'AES-GCM', iv: /** @type {BufferSource} */ (partNonce(nonce, i)), additionalData: partAad(i, n) }, ck, /** @type {BufferSource} */ (bytes))) }
    catch { throw errorWithCode(`mailbox: part ${i + 1} does not open with the notice key`, 'mailbox-bad-content') }
    plain.set(chunk, at)
    at += chunk.length
    done += p.size
  }
  return k === 'bin' ? unpack(plain) : JSON.parse(dec.decode(plain))
}

/**
 * El cuerpo entero, contando lo que llega. Con `body` (fetch del navegador y de Node) se lee por
 * trozos; sin él (un fetch de prueba), de una vez. Pasar de `size` es un error, no se sigue leyendo.
 * @param {any} res @param {number} size @param {((got: number, of: number) => void) | undefined} onProgress
 * @returns {Promise<Uint8Array>}
 */
async function readBody (res, size, onProgress) {
  const reader = res.body?.getReader?.()
  if (!reader) {
    const whole = new Uint8Array(await res.arrayBuffer())
    onProgress?.(whole.length, size)
    return whole
  }
  const out = new Uint8Array(size)
  let got = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    if (got + value.length > size) {
      reader.cancel().catch(() => {})
      throw errorWithCode(`mailbox: got more than the ${size} bytes the notice said`, 'mailbox-bad-content')
    }
    out.set(value, got)
    got += value.length
    onProgress?.(got, size)
  }
  return got === size ? out : out.subarray(0, got)
}
