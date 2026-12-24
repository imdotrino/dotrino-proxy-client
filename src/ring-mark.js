/**
 * LA MARCA DEL TIMBRE (dueño, 2026-12-24): de qué es un timbre, sellado para el aparato que lo recibe.
 * Viaja en el `ring: { wrap, envelope }` de `sendByPubkey`, que el proxio (≥ 1.18.0) copia en el
 * timbre como `sealed` sin poder abrirlo. Es la misma pieza que `RingMark` de `dotrino-native`.
 *
 * Aquí está el formato y nada más: qué mensaje merece qué marca lo dice la app (`ringMark` en las
 * opciones del cliente), porque el transporte no sabe qué es un DM.
 *
 * DOS CAPAS. Dentro, el sobre de la identidad (v2), que prueba QUIÉN la mandó. Fuera, llave efímera
 * (`wrapForMember`), para que ni Google, ni Apple, ni el proxio vean de quién ni para quién. Siempre
 * mide lo mismo, y dos envíos no se parecen.
 */
import { sealingPrimitives } from './sealing.js'
import { errorWithCode } from './errors.js'

/** @typedef {import('./index.js').RingMark} RingMark */

/** Bytes del texto claro, siempre. */
export const RING_MARK_PAD = 352
/** Lo más que el proxio copia en un timbre (`RING_SEALED_MAX`). */
export const RING_SEALED_MAX = 2048

const KINDS = ['msg', 'req', 'none', 'seen']
const TEXT = /^[\x21-\x7e]{1,64}$/
const size = (/** @type {string} */ s) => new TextEncoder().encode(s).length

/** @param {unknown} id @returns {boolean} ¿puede ir este id en una marca? */
export const isMarkId = (id) => typeof id === 'string' && TEXT.test(id)

/** @param {any} m @returns {m is Required<RingMark>} */
const valid = (m) => KINDS.includes(m.k) && Number.isSafeInteger(m.t) &&
  (m.c === '' || isMarkId(m.c)) && (m.m === '' || isMarkId(m.m)) &&
  !((m.k === 'msg' || m.k === 'seen') && !m.m)

/** El texto claro, con las claves en su orden y relleno hasta `RING_MARK_PAD`. @param {RingMark} mark */
export function padRingMark ({ k, c = '', m = '', t = Date.now() }) {
  if (!valid({ k, c, m, t })) throw errorWithCode('ring mark: bad shape', 'bad-ring-mark')
  const text = (/** @type {string} */ p) => JSON.stringify({ v: 1, k, c, m, t, p })
  const room = RING_MARK_PAD - size(text(''))
  if (room < 0) throw errorWithCode('ring mark: too long', 'bad-ring-mark')
  return text(' '.repeat(room))
}

/**
 * El `ring` de `sendByPubkey` para UN aparato.
 * @param {RingMark} mark
 * @param {import('./index.js').SealingBridge} bridge  quien sella con la llave de quien envía (`sealText`)
 * @param {string} encPub  la llave de cifrado de quien la recibe
 * @returns {Promise<{ wrap: any, envelope: any }>}
 */
export async function sealRingMark (mark, bridge, encPub) {
  if (typeof bridge?.sealText !== 'function') throw errorWithCode('ring mark: this sealing cannot prove who sends (no sealText)', 'no-ring-sealing')
  const { from, sealed } = await bridge.sealText(padRingMark(mark), encPub)
  const me = JSON.parse(from)
  const wrap = Object.entries(sealed?.wrap || {})
  // Se vuelve a escribir campo a campo: un campo de más diría qué programa envía.
  if (sealed?.v !== 2 || wrap.length !== 1) throw errorWithCode('ring mark: it must be sealed for exactly one key', 'bad-ring-mark')
  const [id, w] = /** @type {[string, any]} */ (wrap[0])
  const inner = JSON.stringify({ from: `${me.x}.${me.y}`, sealed: { v: 2, iv: sealed.iv, ct: sealed.ct, wrap: { [id]: { iv: w.iv, ct: w.ct } } } })
  const { makeContentKey, wrapForMember, encryptWithCek } = await sealingPrimitives()
  const cek = await makeContentKey()
  const { epk, iv, ct } = await wrapForMember({ cek, memberEncPub: encPub })
  const { x, y } = JSON.parse(epk)
  const env = await encryptWithCek({ cek, gen: 0, plaintext: inner })
  return {
    wrap: { epk: JSON.stringify({ kty: 'EC', crv: 'P-256', x, y }), iv, ct },
    envelope: { gen: 0, iv: env.iv, ct: env.ct },
  }
}

/**
 * Abre el `sealed` de un timbre. Lanza si no es para mí, no es una marca o la tocaron. NO dice si es
 * de fiar: `from` es la llave de cifrado de quien la selló, y hay que buscarla en la libreta y el acta.
 * @param {string} sealed
 * @param {{ openValue: (o: { wrap: any, envelope: any }) => Promise<string>, openText: (from: string, sealed: any) => Promise<string> }} me
 * @returns {Promise<{ mark: Required<RingMark>, from: string }>}
 */
export async function openRingMark (sealed, me) {
  if (typeof sealed !== 'string' || !sealed || sealed.length > RING_SEALED_MAX) throw errorWithCode('ring mark: not a mark', 'bad-ring-mark')
  const inner = JSON.parse(await me.openValue(JSON.parse(sealed)))
  const xy = typeof inner?.from === 'string' ? inner.from.split('.') : []
  if (xy.length !== 2 || !inner.sealed) throw errorWithCode('ring mark: it does not say who made it', 'bad-ring-mark')
  const from = JSON.stringify({ kty: 'EC', crv: 'P-256', x: xy[0], y: xy[1] })
  const { v, k, c, m, t } = JSON.parse(await me.openText(from, inner.sealed))
  const mark = { k, c, m, t }
  if (v !== 1 || !valid(mark)) throw errorWithCode('ring mark: bad shape', 'bad-ring-mark')
  return { mark, from }
}
