// EL SUPERPAR (nodo Dotrino, fase 1; docs/nodo-dotrino.md). Un aparato con canales directos abiertos
// con A y con B reenvía entre ellos lo que A sella para B, cuando A y B no consiguen ir directo
// entre sí. El proxio no lleva ese tráfico.
//
// El sobre ya va sellado para B: el superpar no lo abre. Lo que añade el marco es QUIÉN lo manda:
// por el proxio eso lo dice el proxio (A se identificó) y por un canal directo lo dice el canal,
// pero aquí lo diría el superpar, y podría mentir. Por eso A firma el marco con su llave
// (`{ to, from, id, ts, h }`, `h` = hash del sobre) y B lo comprueba antes de creerlo.
//
//   relay:  { t: RELAY_TAG, id, to, from, ts, env, sig }          A → superpar → B
//   recibo: { t: RELAY_ACK_TAG, id, ok: true, to, from, sig }      B → superpar → A, firmado por B
//   no:     { t: RELAY_ACK_TAG, id, ok: false, code }              superpar → A
//
// El «llegó» lo firma B, no el superpar: un superpar que dijera «pasado» y tirara el mensaje no
// puede falsificarlo, y A lo manda por el proxio al no recibir el recibo. El «no» del superpar no
// va firmado porque no hace falta: si miente, el mensaje solo va por el proxio.
//
// LOS NODOS SE ENCUENTRAN POR EL PROXIO: cada superpar se apunta en el canal público
// NODES_CHANNEL, y los aparatos lo leen para saber en qué nodos apoyarse.

import { canonicalStringify } from './canonical.js'

export const RELAY_TAG = '__dotrino_relay'
export const RELAY_ACK_TAG = '__dotrino_relay_ack'
/** Lo que reenvía un superpar: una parte de canal directo. Lo grande va por su escalera. */
export const SUPERPEER_MAX_CHARS = 48 * 1024
/** Cuánto espera A el recibo de B (dos saltos) antes de mandar por el proxio. */
export const RELAY_ACK_MS = 2500
/** El canal público donde se apuntan los nodos. */
export const NODES_CHANNEL = 'dotrino-nodes'
/** En cuántos nodos se apoya un aparato a la vez. */
export const MAX_NODES = 2
/** Lo que firma la cuenta del dueño de un nodo: «este nodo es mío» (`signedFor`, aud). */
/** La app con la que se conecta un nodo: a ella van los saludos por llave que lo buscan. */
export const NODE_APP = 'dotrino-node'
export const NODE_CLAIM_AUD = 'dotrino-node'
export const NODE_CLAIM_REQ_TAG = '__dotrino_node_claim_req'
export const NODE_CLAIM_TAG = '__dotrino_node_claim'
/** Un nodo que no entregó se deja de usar este tiempo. */
export const NODE_PENALTY_MS = 10 * 60 * 1000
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

/** Lo que firma B al recibir. @param {{ id: string, to: string, from: string }} a */
export const ackSigned = (a) => ({ t: 'relay-ack', id: a.id, to: a.to, from: a.from })

/** @param {{ id: string, to: string, from: string, sign: (data: any) => Promise<string> }} a */
export async function makeAck ({ id, to, from, sign }) {
  return { t: RELAY_ACK_TAG, id, ok: true, to, from, sig: await sign(ackSigned({ id, to, from })) }
}

/**
 * ¿El recibo lo firmó de verdad el destinatario esperado, para mí?
 * @param {any} a @param {{ id: string, me: string, recipient: string, verify: (pub: string, data: any, sig: string) => Promise<boolean>, same?: (a: string, b: string) => boolean }} o
 */
export async function checkAck (a, { id, me, recipient, verify, same = (x, y) => x === y }) {
  if (!isRelayAck(a) || a.ok !== true || a.id !== id || typeof a.sig !== 'string' || typeof a.to !== 'string' || typeof a.from !== 'string') return false
  if (!same(a.to, me) || !same(a.from, recipient)) return false
  try { return await verify(recipient, ackSigned(a), a.sig) } catch (_) { return false }
}

/**
 * ¿Este «es mío» vale para ESTE nodo? Lo firma una cuenta (cadena de selladores) con
 * `aud: NODE_CLAIM_AUD` y `node` = la llave del nodo. Cualquier cuenta vale (dueño, 2026-12-17):
 * lo que se quita son los nodos anónimos. Devuelve la cuenta, o null.
 * @param {any} claim @param {string} node
 * @param {{ verifySignedFor: (a: any) => Promise<{ ok: boolean, profileId?: string }>, same: (a: string, b: string) => boolean, now?: number }} o
 * @returns {Promise<{ profileId: string, exp: number } | null>}
 */
export async function checkNodeClaim (claim, node, { verifySignedFor, same, now = Date.now() }) {
  const b = claim?.body
  if (!b || typeof b.node !== 'string' || !same(b.node, node)) return null
  const r = await verifySignedFor({ data: b, signature: claim.signature, publickey: claim.publickey, chain: claim.chain, audience: NODE_CLAIM_AUD, now })
  if (!r.ok || !r.profileId) return null
  return { profileId: r.profileId, exp: Number.isFinite(b.exp) ? b.exp : now + 24 * 60 * 60 * 1000 }
}
