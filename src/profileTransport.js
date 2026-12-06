/**
 * EL TRANSPORTE DEL PERFIL: lo que sale del cajón `transport` de la bóveda
 * (`docs/transporte-del-perfil.md`).
 *
 * Funciones puras sobre los valores del cajón. No piden nada a la bóveda ni guardan nada:
 * quien tiene el cajón abierto (el iframe de identidad, un agente) las llama y entrega a la
 * app solo lo corto y caducable — credenciales TURN o URLs firmadas —, nunca las llaves.
 *
 * Mismo contrato en Kotlin y Swift (`dotrino-native`).
 */

/** Nombre del cajón y del permiso del acta. */
export const TRANSPORT_DRAWER = 'transport'

/** Vida de una credencial TURN, en segundos. */
export const TURN_TTL_S = 600

/** Vida de una URL del buzón, si el cajón no dice otra cosa. */
export const MAILBOX_DEFAULT_TTL_H = 24

const CF_API = 'https://rtc.live.cloudflare.com/v1/turn/keys'

/**
 * Error con `code`: el código es el contrato, el mensaje no.
 * @param {string} message
 * @param {string} code
 */
function fail (message, code) {
  return Object.assign(new Error(message), { code })
}

/** @param {Record<string, string> | null | undefined} vars @param {string} k */
const val = (vars, k) => (vars && typeof vars[k] === 'string' ? vars[k].trim() : '')

/**
 * Qué hay configurado, sin valores.
 * @param {Record<string, string> | null | undefined} vars
 * @returns {{ turn: boolean, mailbox: boolean }}
 */
export function transportStatus (vars) {
  return { turn: !!turnProvider(vars), mailbox: !!mailboxConfig(vars) }
}

/**
 * El proveedor TURN del cajón, o `null` si no hay TURN. Un `TURN_PROVIDER` desconocido o
 * con variables a medias es un error: no se adivina.
 * @param {Record<string, string> | null | undefined} vars
 * @returns {'cloudflare' | 'coturn' | null}
 */
export function turnProvider (vars) {
  const p = val(vars, 'TURN_PROVIDER')
  if (!p) return null
  if (p === 'cloudflare') {
    if (!val(vars, 'TURN_KEY_ID') || !val(vars, 'TURN_KEY_API_TOKEN')) throw fail('transport: TURN_PROVIDER=cloudflare needs TURN_KEY_ID and TURN_KEY_API_TOKEN', 'transport-incomplete')
    return 'cloudflare'
  }
  if (p === 'coturn') {
    if (!val(vars, 'TURN_URLS') || !val(vars, 'TURN_SECRET')) throw fail('transport: TURN_PROVIDER=coturn needs TURN_URLS and TURN_SECRET', 'transport-incomplete')
    return 'coturn'
  }
  throw fail(`transport: unknown TURN_PROVIDER "${p}" (cloudflare or coturn)`, 'transport-unknown-provider')
}

/** @param {ArrayBuffer} buf */
const b64 = (buf) => {
  const bytes = new Uint8Array(buf)
  let s = ''
  for (const b of bytes) s += String.fromCharCode(b)
  return btoa(s)
}
/** @param {ArrayBuffer} buf */
const hex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('')
const enc = new TextEncoder()

/**
 * @param {'SHA-1' | 'SHA-256'} hash
 * @param {BufferSource} key
 * @param {string} data
 */
async function hmac (hash, key, data) {
  const k = await crypto.subtle.importKey('raw', key, { name: 'HMAC', hash }, false, ['sign'])
  return crypto.subtle.sign('HMAC', k, enc.encode(data))
}

/**
 * Credenciales TURN cortas sacadas del cajón.
 *
 * - `cloudflare`: la API `generate-ice-servers` (admite CORS, así que vale desde el navegador).
 * - `coturn` con `use-auth-secret`: `username = <caduca>:<quien>`,
 *   `credential = base64(HMAC-SHA1(TURN_SECRET, username))`.
 *
 * @param {Record<string, string>} vars  los valores del cajón, ya abiertos
 * @param {{ who?: string, ttl?: number, now?: number, fetchImpl?: typeof fetch }} [opts]
 * @returns {Promise<{ iceServers: Array<{ urls: string | string[], username?: string, credential?: string }>, expires: number }>}
 */
export async function iceServersFrom (vars, { who = 'device', ttl = TURN_TTL_S, now = Date.now(), fetchImpl = globalThis.fetch } = {}) {
  const provider = turnProvider(vars)
  if (!provider) throw fail('transport: there is no TURN server in this profile', 'no-turn')
  const expires = now + ttl * 1000
  if (provider === 'coturn') {
    const urls = val(vars, 'TURN_URLS').split(/[\s,]+/).filter(Boolean)
    const username = `${Math.floor(expires / 1000)}:${String(who).replace(/[^A-Za-z0-9_-]/g, '').slice(0, 32) || 'device'}`
    const credential = b64(await hmac('SHA-1', enc.encode(val(vars, 'TURN_SECRET')), username))
    return { iceServers: [{ urls, username, credential }], expires }
  }
  if (typeof fetchImpl !== 'function') throw fail('transport: no fetch to ask Cloudflare for TURN credentials', 'no-fetch')
  const res = await fetchImpl(`${CF_API}/${encodeURIComponent(val(vars, 'TURN_KEY_ID'))}/credentials/generate-ice-servers`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${val(vars, 'TURN_KEY_API_TOKEN')}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ ttl })
  })
  if (!res.ok) throw fail(`transport: Cloudflare answered ${res.status} when asked for TURN credentials`, 'turn-provider-error')
  const body = await res.json()
  const list = Array.isArray(body?.iceServers) ? body.iceServers : body?.iceServers ? [body.iceServers] : []
  const iceServers = list
    .filter((/** @type {any} */ s) => s && s.urls)
    .map((/** @type {any} */ s) => ({ urls: s.urls, ...(s.username ? { username: s.username } : {}), ...(s.credential ? { credential: s.credential } : {}) }))
  if (!iceServers.length) throw fail('transport: Cloudflare answered without ICE servers', 'turn-provider-error')
  return { iceServers, expires }
}

/**
 * La configuración del buzón, o `null` si no hay buzón. A medias es un error.
 * @param {Record<string, string> | null | undefined} vars
 */
export function mailboxConfig (vars) {
  const bucket = val(vars, 'MAILBOX_BUCKET')
  const keyId = val(vars, 'MAILBOX_ACCESS_KEY_ID')
  const secret = val(vars, 'MAILBOX_SECRET_ACCESS_KEY')
  if (!bucket && !keyId && !secret) return null
  if (!bucket || !keyId || !secret) throw fail('transport: the mailbox needs MAILBOX_BUCKET, MAILBOX_ACCESS_KEY_ID and MAILBOX_SECRET_ACCESS_KEY', 'transport-incomplete')
  const region = val(vars, 'MAILBOX_REGION') || 'us-east-1'
  const endpoint = (val(vars, 'MAILBOX_ENDPOINT') || `https://s3.${region}.amazonaws.com`).replace(/\/+$/, '')
  if (!/^https:\/\//.test(endpoint)) throw fail('transport: MAILBOX_ENDPOINT must be https', 'transport-incomplete')
  const ttlRaw = val(vars, 'MAILBOX_TTL_HOURS')
  const ttlH = ttlRaw ? Number(ttlRaw) : MAILBOX_DEFAULT_TTL_H
  // SigV4 no firma más de 7 días.
  if (!Number.isFinite(ttlH) || ttlH <= 0 || ttlH > 168) throw fail('transport: MAILBOX_TTL_HOURS must be between 1 and 168', 'transport-incomplete')
  return { bucket, keyId, secret, region, endpoint, ttlH }
}

/** RFC 3986, como lo pide SigV4. @param {string} s */
const uriEncode = (s) => encodeURIComponent(s).replace(/[!'()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase())

/**
 * Una URL firmada (SigV4, `UNSIGNED-PAYLOAD`) en estilo de ruta: `<endpoint>/<bucket>/<key>`.
 * @param {ReturnType<typeof mailboxConfig> & {}} cfg
 * @param {'PUT' | 'GET'} method
 * @param {string} key
 * @param {number} now
 */
async function presign (cfg, method, key, now) {
  const d = new Date(now).toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '')
  const date = d.slice(0, 8)
  const host = new URL(cfg.endpoint).host
  const basePath = new URL(cfg.endpoint).pathname.replace(/\/+$/, '')
  const path = `${basePath}/${uriEncode(cfg.bucket)}/${key.split('/').map(uriEncode).join('/')}`
  const scope = `${date}/${cfg.region}/s3/aws4_request`
  const q = {
    'X-Amz-Algorithm': 'AWS4-HMAC-SHA256',
    'X-Amz-Credential': `${cfg.keyId}/${scope}`,
    'X-Amz-Date': d,
    'X-Amz-Expires': String(Math.floor(cfg.ttlH * 3600)),
    'X-Amz-SignedHeaders': 'host'
  }
  const query = Object.keys(q).sort().map((k) => `${uriEncode(k)}=${uriEncode(q[/** @type {keyof typeof q} */ (k)])}`).join('&')
  const canonical = [method, path, query, `host:${host}\n`, 'host', 'UNSIGNED-PAYLOAD'].join('\n')
  const toSign = ['AWS4-HMAC-SHA256', d, scope, hex(await crypto.subtle.digest('SHA-256', enc.encode(canonical)))].join('\n')
  let k = await hmac('SHA-256', enc.encode('AWS4' + cfg.secret), date)
  k = await hmac('SHA-256', k, cfg.region)
  k = await hmac('SHA-256', k, 's3')
  k = await hmac('SHA-256', k, 'aws4_request')
  const sig = hex(await hmac('SHA-256', k, toSign))
  return `${new URL(cfg.endpoint).origin}${path}?${query}&X-Amz-Signature=${sig}`
}

/**
 * Dos URLs firmadas para UN objeto nuevo del buzón: `put` para subirlo y `get` para que el
 * destinatario lo baje. El nombre es aleatorio: no dice nada de quién ni de qué.
 *
 * @param {Record<string, string>} vars
 * @param {{ now?: number, key?: string }} [opts]
 * @returns {Promise<{ put: string, get: string, key: string, expires: number }>}
 */
export async function mailboxUrlsFrom (vars, { now = Date.now(), key } = {}) {
  const cfg = mailboxConfig(vars)
  if (!cfg) throw fail('transport: there is no mailbox in this profile', 'no-mailbox')
  const name = key || `dotrino/${hex(crypto.getRandomValues(new Uint8Array(16)).buffer)}`
  const [put, get] = await Promise.all([presign(cfg, 'PUT', name, now), presign(cfg, 'GET', name, now)])
  return { put, get, key: name, expires: now + cfg.ttlH * 3600 * 1000 }
}
