// EL SUPERPAR (nodo Dotrino, fase 1; docs/nodo-dotrino.md). Un aparato con canales directos abiertos
// con A y con B reenvía entre ellos lo que A sella para B, cuando A y B no consiguen ir directo
// entre sí. El proxio no lleva ese tráfico.
//
// El sobre ya va sellado para B: el superpar no lo abre. Lo que añade el marco es QUIÉN lo manda:
// por el proxio eso lo dice el proxio (A se identificó) y por un canal directo lo dice el canal,
// pero aquí lo diría el superpar, y podría mentir. Por eso A firma el marco con su llave
// (`{ to, from, id, ts, h }`, `h` = hash del sobre) y B lo comprueba antes de creerlo.
//
//   relay:  { t: RELAY_TAG, id, to, from, ts, env, sig }   A → superpar → B
//   ack:    { t: RELAY_ACK_TAG, id, ok, code? }             superpar → A (¿lo pudo pasar?)
//
// Si el superpar no tiene canal con B, contesta `ok: false` al momento y A lo manda por el proxio.

import { canonicalStringify } from './canonical.js'

export const RELAY_TAG = '__dotrino_relay'
export const RELAY_ACK_TAG = '__dotrino_relay_ack'
/** Lo que reenvía un superpar: una parte de canal directo. Lo grande va por su escalera. */
export const SUPERPEER_MAX_CHARS = 48 * 1024
/** Cuánto espera A el acuse antes de mandar por el proxio. */
export const RELAY_ACK_MS = 1500
/** Un marco más viejo que esto no se cree (y los ids vistos se olvidan pasado esto). */
export const RELAY_MAX_AGE_MS = 2 * 60 * 1000

/** @param {any} o */
export const isRelay = (o) => !!(o && typeof o === 'object' && o.t === RELAY_TAG && typeof o.id === 'string' && typeof o.to === 'string' && typeof o.from === 'string' && typeof o.sig === 'string' && o.env !== undefined)
/** @param {any} o */
export const isRelayAck = (o) => !!(o && typeof o === 'object' && o.t === RELAY_ACK_TAG && typeof o.id === 'string')

/** @param {any} env @returns {Promise<string>} */
export async function envHash (env) {
  const bytes = new TextEncoder().encode(canonicalStringify(env))
  const d = new Uint8Array(await globalThis.crypto.subtle.digest('SHA-256', bytes))
  let s = ''
  for (const b of d) s += String.fromCharCode(b)
  return btoa(s)
}

/**
 * Lo que firma quien manda.
 * @param {{ id: string, to: string, from: string, ts: number, h: string }} f
 */
export const relaySigned = (f) => ({ t: 'relay', id: f.id, to: f.to, from: f.from, ts: f.ts, h: f.h })

/**
 * Arma el marco firmado.
 * @param {{ id: string, to: string, from: string, env: any, now?: number, sign: (data: any) => Promise<string> }} a
 */
export async function makeRelay ({ id, to, from, env, now = Date.now(), sign }) {
  const h = await envHash(env)
  const sig = await sign(relaySigned({ id, to, from, ts: now, h }))
  return { t: RELAY_TAG, id, to, from, ts: now, env, sig }
}

/**
 * ¿Lo mandó de verdad `from`, para mí, hace poco y sin tocar?
 * @param {any} f
 * @param {{ me: string, now?: number, verify: (pub: string, data: any, sig: string) => Promise<boolean>, same?: (a: string, b: string) => boolean }} o
 * @returns {Promise<{ ok: true } | { ok: false, reason: string }>}
 */
export async function checkRelay (f, { me, now = Date.now(), verify, same = (a, b) => a === b }) {
  if (!isRelay(f)) return { ok: false, reason: 'shape' }
  if (!same(f.to, me)) return { ok: false, reason: 'not-for-me' }
  if (!Number.isFinite(f.ts) || Math.abs(now - f.ts) > RELAY_MAX_AGE_MS) return { ok: false, reason: 'stale' }
  const h = await envHash(f.env)
  let good = false
  try { good = await verify(f.from, relaySigned({ ...f, h }), f.sig) } catch (_) { good = false }
  if (!good) return { ok: false, reason: 'bad-signature' }
  return { ok: true }
}
