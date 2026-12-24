/**
 * LO PRIMERO QUE SE DICEN UN APARATO Y UNA BÓVEDA AL EMPAREJARSE, CIFRADO (dueño, 2026-12-23: «nada
 * tiene que pasar en claro», nunca). El aparato todavía no está en el acta y no conoce la llave de
 * cifrado de la bóveda; lo que sí comparten es la invitación: el `sn` del QR. De ahí sale una llave
 * por sentido, y con ella se cierra el saludo, que lleva dentro la llave de un solo uso (`rek`) a la
 * que la bóveda sella TODO lo demás. Así el `sn` deja de viajar, y los nombres (el aparato, la
 * máquina, el acta) van sellados a una llave que ni la invitación abre.
 *
 * Son las mismas llaves que usa el canal de la red local (`lan/invite.js`). Este archivo no toca la
 * red ni importa nada: viaja en la copia que sirve `id.dotrino.com`.
 */
const enc = new TextEncoder()
const dec = new TextDecoder()
const subtle = () => globalThis.crypto.subtle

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

const VERSION = 1
const AAD = enc.encode('dotrino-invite-proxy-v1')
/** @param {Uint8Array} b */
const toB64 = (b) => { let s = ''; for (const x of b) s += String.fromCharCode(x); return btoa(s) }
/** @param {string} s */
const fromB64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0))

/**
 * Cierra `payload` con la llave de la invitación.
 * @param {string} secret  el `sn` de la invitación
 * @param {'host' | 'guest'} role  quién habla: la bóveda (`host`) o el aparato (`guest`)
 * @param {unknown} payload
 * @returns {Promise<{ v: number, invite: { iv: string, ct: string } }>}
 */
export async function sealInvite (secret, role, payload) {
  const { aes } = (await inviteKeys(secret))[role]
  const iv = globalThis.crypto.getRandomValues(new Uint8Array(12))
  const ct = await subtle().encrypt({ name: 'AES-GCM', iv, additionalData: AAD }, aes, enc.encode(JSON.stringify(payload)))
  return { v: VERSION, invite: { iv: toB64(iv), ct: toB64(new Uint8Array(ct)) } }
}

/** ¿Es un sobre de invitación? @param {any} m @returns {boolean} */
export function isInviteSealed (m) {
  return !!m && m.v === VERSION && typeof m.invite?.iv === 'string' && typeof m.invite?.ct === 'string'
}

/**
 * Abre lo que cerró `role` con esa invitación. `null` si no es de esta invitación (o lo tocaron):
 * una bóveda recibe también los saludos de las invitaciones de sus hermanas.
 * @param {string} secret @param {'host' | 'guest'} role @param {any} envelope
 * @returns {Promise<any>}
 */
export async function openInvite (secret, role, envelope) {
  if (!isInviteSealed(envelope)) return null
  try {
    const { aes } = (await inviteKeys(secret))[role]
    return JSON.parse(dec.decode(await subtle().decrypt({ name: 'AES-GCM', iv: fromB64(envelope.invite.iv), additionalData: AAD }, aes, fromB64(envelope.invite.ct))))
  } catch (_) { return null }
}
