/**
 * EL BUZÓN DEL PERFIL (docs/transporte-del-perfil.md §4).
 *
 * Para lo que pasa de una parte (768 KB) cuando no hay canal directo con la otra punta: el que
 * envía sella el mensaje entero para el destinatario, lo sube a SU bucket con una URL firmada
 * (`identity.vaultTransport('mailbox')`) y le manda por el proxio un aviso sellado y pequeño. El
 * destinatario baja el sobre, comprueba el hash y lo abre como si hubiera llegado por el canal.
 *
 * El almacén ve bytes cifrados, tamaño y horas. El destinatario no necesita tener nada
 * configurado: baja del bucket del que envía.
 */
import { errorWithCode } from './errors.js'

export const MAILBOX_TAG = '__dotrino_mailbox'
/** Lo más que se acepta bajar de un buzón (lo mismo que se acepta rearmar en partes). */
export const MAILBOX_MAX_BYTES = 512 * 1024 * 1024

const enc = new TextEncoder()
const dec = new TextDecoder()

/**
 * Lo grande sin camino: el error de §5. Dice que en la misma red sí funciona, porque es lo
 * primero que el usuario puede hacer sin configurar nada.
 * @param {number} len @param {boolean} bin
 */
export function needsDirectOrConfig (len, bin) {
  return errorWithCode(
    `${len} ${bin ? 'bytes' : 'chars'}: more than 768 KB does not go through the proxy; it works on the same network (direct WebRTC), over Bluetooth, or with a TURN server or a mailbox set up in your vault`,
    'needs-direct-or-config')
}

/** @param {Uint8Array} bytes */
export async function sha256Hex (bytes) {
  const d = new Uint8Array(await globalThis.crypto.subtle.digest('SHA-256', /** @type {BufferSource} */ (bytes)))
  return Array.from(d, (x) => x.toString(16).padStart(2, '0')).join('')
}

/**
 * El sobre, como bytes para el bucket.
 * @param {any} envelope  sobre binario (Uint8Array) o sobre JSON
 * @returns {{ bytes: Uint8Array, k: 'bin' | 'json' }}
 */
export function envelopeBytes (envelope) {
  if (envelope instanceof Uint8Array) return { bytes: envelope, k: 'bin' }
  return { bytes: enc.encode(JSON.stringify(envelope)), k: 'json' }
}

/**
 * Sube el sobre y devuelve el aviso que va por el proxio.
 * @param {{ mailbox: () => Promise<{ put: string, get: string, expires: number }> }} transport
 * @param {any} envelope
 * @param {{ fetchImpl?: typeof fetch }} [opts]
 */
export async function postToMailbox (transport, envelope, { fetchImpl = globalThis.fetch } = {}) {
  const { bytes, k } = envelopeBytes(envelope)
  const box = await transport.mailbox()
  if (!box || typeof box.put !== 'string' || typeof box.get !== 'string') {
    throw errorWithCode('mailbox: the transport gave no upload URL', 'mailbox-bad-urls')
  }
  const res = await fetchImpl(box.put, { method: 'PUT', body: /** @type {BodyInit} */ (/** @type {unknown} */ (bytes)) })
  if (!res.ok) throw errorWithCode(`mailbox: the upload failed (${res.status})`, 'mailbox-upload-failed')
  return { t: MAILBOX_TAG, get: box.get, sha256: await sha256Hex(bytes), size: bytes.length, k, expires: box.expires }
}

/** @param {any} o */
export const isMailboxNotice = (o) => !!(o && typeof o === 'object' && o.t === MAILBOX_TAG)

/**
 * Baja lo que dice el aviso y lo devuelve como llegaría por el canal: un sobre binario o el
 * sobre JSON. Se para si algo no cuadra (URL, tamaño, hash): nada de entregar a medias.
 * @param {any} notice
 * @param {{ fetchImpl?: typeof fetch }} [opts]
 */
export async function fetchFromMailbox (notice, { fetchImpl = globalThis.fetch } = {}) {
  const { get, sha256, size, k } = notice || {}
  let url
  try { url = new URL(get) } catch { url = null }
  if (!url || url.protocol !== 'https:') throw errorWithCode('mailbox: the notice has no https URL', 'mailbox-bad-notice')
  if (typeof sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(sha256)) throw errorWithCode('mailbox: the notice has no sha256', 'mailbox-bad-notice')
  if (!Number.isInteger(size) || size <= 0 || size > MAILBOX_MAX_BYTES) throw errorWithCode('mailbox: the notice has a bad size', 'mailbox-bad-notice')
  if (k !== 'bin' && k !== 'json') throw errorWithCode('mailbox: the notice has a bad kind', 'mailbox-bad-notice')
  const res = await fetchImpl(url.href)
  if (!res.ok) throw errorWithCode(`mailbox: the download failed (${res.status})`, 'mailbox-fetch-failed')
  const bytes = new Uint8Array(await res.arrayBuffer())
  if (bytes.length !== size) throw errorWithCode(`mailbox: got ${bytes.length} bytes, the notice said ${size}`, 'mailbox-bad-content')
  if (await sha256Hex(bytes) !== sha256) throw errorWithCode('mailbox: the hash does not match', 'mailbox-bad-content')
  return k === 'bin' ? bytes : JSON.parse(dec.decode(bytes))
}
