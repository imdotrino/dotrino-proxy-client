/**
 * EL ACTA Y EL PROXIO (dueño, 2026-12-23: «Nada tiene que pasar claro el próximo. Nunca.»).
 *
 * El proxio necesita dos cosas de una cuenta y ninguna es su acta:
 *   · para enrutar, saber que esta llave es de la cuenta. Se lo dice la CREDENCIAL DE RUTA
 *     (`acta.route`, la firma quien sella; ver `makeRoute` en `@dotrino/identity/acta`): la
 *     cuenta, el número de acta y el resumen de cada llave. Ni nombres, ni máquinas, ni permisos;
 *   · guardar la última acta para que un aparato atrasado se ponga al día sin despertar a la
 *     bóveda. Esa la guarda SELLADA a los miembros, y no la abre.
 *
 * La caja: el acta cerrada una vez con una clave al azar, y esa clave envuelta a cada miembro. Es
 * la pareja `{ wrap, envelope }` de siempre (`openSealedValue` de la identidad la abre). `keys` va
 * por el resumen de la llave de cifrado, para no probarlas todas.
 */
import { sealingPrimitives } from './sealing.js'
import { errorWithCode } from './errors.js'

/** @typedef {{ epk: string, iv: string, ct: string }} Wrap */
/** @typedef {{ v: 1, envelope: { iv: string, ct: string }, keys: Record<string, Wrap> }} RecordBox */

/** Con qué nombre se busca la clave de quien abre con `encPub`. @param {string} encPub */
export async function boxKeyId (encPub) {
  const h = new Uint8Array(await globalThis.crypto.subtle.digest('SHA-256', new TextEncoder().encode(encPub)))
  return [...h.subarray(0, 12)].map((b) => b.toString(16).padStart(2, '0')).join('')
}

/**
 * La credencial de ruta de esta acta, o `null` si no la tiene (la selló una bóveda de antes) o
 * es de un acta anterior: una vieja no nombra a quien entró después.
 * @param {any} acta
 */
export const routeOf = (acta) => (acta?.route && acta.route.seq === acta.seq ? acta.route : null)

/** @param {any} acta @param {string[]} encPubs @returns {Promise<RecordBox>} */
export async function sealRecord (acta, encPubs) {
  if (!encPubs.length) throw errorWithCode('sealRecord: no member has an encryption key', 'no-encpub')
  const { makeContentKey, encryptWithCek, wrapForMember } = await sealingPrimitives()
  const cek = await makeContentKey()
  const { iv, ct } = await encryptWithCek({ cek, gen: 0, plaintext: JSON.stringify(acta) })
  /** @type {Record<string, Wrap>} */
  const keys = {}
  await Promise.all([...new Set(encPubs)].map(async (k) => { keys[await boxKeyId(k)] = await wrapForMember({ cek, memberEncPub: k }) }))
  return { v: 1, envelope: { iv, ct }, keys }
}

/**
 * @param {any} box
 * @param {{ encPub?: string | null, open: (o: { wrap: Wrap, envelope: { iv: string, ct: string } }) => Promise<string> }} me
 * @returns {Promise<any>} el acta; lanza `record-unsealable` si ninguna clave es para mí
 */
export async function openRecord (box, { encPub = null, open }) {
  if (box?.v !== 1 || !box.keys || !box.envelope) throw errorWithCode('openRecord: not a sealed record', 'bad-record')
  const mine = encPub ? box.keys[await boxKeyId(encPub)] : null
  for (const wrap of mine ? [mine] : Object.values(box.keys)) {
    try { return JSON.parse(await open({ wrap, envelope: box.envelope })) } catch (_) { /* no es la mía */ }
  }
  throw errorWithCode('openRecord: the record is not sealed to this device', 'record-unsealable')
}

/** Abre con una de estas privadas. @param {Array<CryptoKey | import('./index.js').ExternalEncKey>} keys */
export const openWithKeys = (keys) => async (/** @type {{ wrap: Wrap, envelope: any }} */ { wrap, envelope }) => {
  const { openWrap, decryptWithCek } = await sealingPrimitives()
  /** @type {unknown} */
  let last = errorWithCode('no encryption key to open a record with', 'unsealed')
  for (const k of keys) { try { return await decryptWithCek({ cek: await openWrap({ wrap, myEncPrivateKey: k }), envelope }) } catch (e) { last = e } }
  throw last
}
