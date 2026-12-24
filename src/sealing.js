/**
 * End-to-end sealing for directed messages.
 *
 * The proxy routes by public key but does NOT encrypt the payload: `sendByPubkey`
 * serializes it and sends it as-is. Anything sensitive that travels this way is
 * readable by whoever runs the proxy — which is exactly what the ecosystem promises
 * does not happen.
 *
 * This is NOT new cryptography. It is `wrapForMember`/`openWrap` from
 * `@dotrino/identity/content`, the same primitives the vault uses for sealed secrets:
 * ephemeral ECDH P-256 against the recipient's encryption public key, plus AES-GCM.
 * Each message carries its own ephemeral key, so there is no shared state to keep.
 *
 * `@dotrino/identity` is a PEER dependency on purpose: bundling it here would ship a
 * second, older copy of a pillar inside every consumer.
 */

import { errorWithCode } from './errors.js'

const ECDH = { name: 'ECDH', namedCurve: 'P-256' }

const VERSION = 1

/**
 * Lo que se usa de `@dotrino/identity/content`. Se declara aquí porque ese subpath no
 * publica tipos.
 * @typedef {{
 *   wrapForMember (args: { cek: string, memberEncPub: string }): Promise<any>,
 *   openWrap (args: { wrap: any, myEncPrivateKey: CryptoKey | import('./index.js').ExternalEncKey }): Promise<string>,
 *   makeContentKey: () => Promise<string>,
 *   encryptWithCek (args: { cek: string, gen: number, plaintext: string }): Promise<{ iv: string, ct: string }>,
 *   decryptWithCek (args: { cek: string, envelope: { iv: string, ct: string } }): Promise<string>,
 *   encryptBytesWithCek?: (args: { cek: string, bytes: Uint8Array }) => Promise<{ iv: Uint8Array, ct: Uint8Array }>,
 *   decryptBytesWithCek?: (args: { cek: string, iv: Uint8Array, ct: Uint8Array }) => Promise<Uint8Array>,
 * }} SealingPrimitives
 */

/** @type {SealingPrimitives | null} */
let primitives = null

/** @returns {Promise<SealingPrimitives>} */
async function crypto_ () {
  if (primitives) return primitives
  try {
    // @ts-expect-error -- `@dotrino/identity/content` no publica declaraciones de tipos (dependencia).
    primitives = /** @type {SealingPrimitives} */ (await import('@dotrino/identity/content'))
  } catch (e) {
    throw new Error(
      'sealing requires @dotrino/identity (peer dependency) — install it, or pass ' +
      'your own primitives to setSealingPrimitives()')
  }
  return primitives
}

/** Las primitivas del pilar de identidad, para las otras piezas de este paquete (`records.js`). */
export const sealingPrimitives = crypto_

/**
 * Inject the primitives instead of resolving `@dotrino/identity` (bundlers, tests).
 * @param {SealingPrimitives} mod
 */
export function setSealingPrimitives (mod) {
  primitives = mod
}

/**
 * A durable encryption keypair for this device. Its public half goes in the pairing code.
 * @returns {Promise<{ privateKey: CryptoKey, publicKey: CryptoKey, encPub: string }>}
 */
export async function makeEncKeypair () {
  const pair = await globalThis.crypto.subtle.generateKey(ECDH, true, ['deriveBits'])
  const pub = await globalThis.crypto.subtle.exportKey('jwk', pair.publicKey)
  return {
    privateKey: pair.privateKey,
    publicKey: pair.publicKey,
    encPub: JSON.stringify({ kty: pub.kty, crv: pub.crv, x: pub.x, y: pub.y }),
  }
}

/** @param {JsonWebKey} jwk @returns {Promise<CryptoKey>} */
export async function importEncPrivate (jwk) {
  return globalThis.crypto.subtle.importKey('jwk', jwk, ECDH, true, ['deriveBits'])
}

/** @param {CryptoKey} privateKey @returns {Promise<JsonWebKey>} */
export async function exportEncPrivate (privateKey) {
  return globalThis.crypto.subtle.exportKey('jwk', privateKey)
}

/**
 * Seal a message towards a peer's encryption public key.
 * @param {unknown} message
 * @param {string} peerEncPub
 * @returns {Promise<{ v: number, sealed: any }>}
 */
export async function seal (message, peerEncPub) {
  if (!peerEncPub) throw new Error('seal: missing peer encryption key')
  const { wrapForMember } = await crypto_()
  const sealed = await wrapForMember({ cek: JSON.stringify(message), memberEncPub: peerEncPub })
  return { v: VERSION, sealed }
}

/**
 * Open a message sealed to me. Throws if it is not mine or was tampered with.
 * @param {any} envelope
 * @param {CryptoKey | import('./index.js').ExternalEncKey} myEncPrivateKey
 * @returns {Promise<any>}
 */
export async function open (envelope, myEncPrivateKey) {
  if (!isSealed(envelope)) throw new Error('open: not a sealed envelope')
  if (!myEncPrivateKey) throw new Error('open: missing my encryption key')
  const { openWrap } = await crypto_()
  return JSON.parse(await openWrap({ wrap: envelope.sealed, myEncPrivateKey }))
}

/** @param {any} msg @returns {boolean} */
export function isSealed (msg) {
  return !!msg && msg.v === VERSION && !!msg.sealed?.ct && !!msg.sealed?.epk
}

/**
 * EL PUENTE DE LA BÓVEDA: sellar y abrir cuando la llave privada NO está aquí.
 *
 * En un aparato headless la privada de cifrado es suya y basta con `myEncPrivateKey`. En
 * el navegador no: la privada vive dentro del iframe de la bóveda y no sale nunca, así
 * que sellar y abrir se le delegan a `@dotrino/identity` (`encrypt` / `decrypt`), que es
 * la MISMA cripto —ECDH P-256 efímero + AES-GCM— y no cripto nueva.
 *
 * Estaba escrito en el gestor de contraseñas, que fue la primera app que selló de verdad,
 * y sube aquí porque son las dos puntas del MISMO sobre: si una cambia de forma, la otra
 * deja de abrirlo, y ese fallo no hace ruido —la petición sale, al otro lado «no es para
 * mí», y desde fuera se ve como que nadie contestó—. Con una sola pieza no hay dos formas.
 *
 * Dos DIALECTOS de identidad, porque no son el mismo objeto y los dos son correctos:
 *   · la clase `Identity` (la que habla con el iframe): `getEncryptionPubkey()` y
 *     `decrypt(remitente, miToken, sobre)` que devuelve `{ plaintext }`
 *   · el núcleo que corre dentro de un service worker: `encryptionPubkey()` y
 *     `decrypt(remitente, sobre)` que devuelve la cadena
 *
 * `app` es la MARCA del sobre: quien recibe lo que no es suyo lo descarta por aquí. Es
 * estable por app y no se cambia a la ligera — cambiarla es dejar de abrir lo de la
 * versión anterior.
 *
 * @param {any} identity cualquiera de los dos dialectos
 * @param {{ app?: string }} [opts]
 * @returns {Required<Omit<import('./index.js').SealingBridge, 'transport' | 'openValue'>> & Pick<import('./index.js').SealingBridge, 'transport' | 'openValue'>}
 */
export function identitySealing (identity, { app = 'dotrino' } = {}) {
  // El dialecto se decide UNA vez, por lo que el objeto expone, y no por el resultado de
  // cada llamada: así, si llega un tercero que no es ninguno de los dos, revienta aquí y
  // con nombre, en vez de devolver sobres que nadie abre.
  const iframe = typeof identity?.getEncryptionPubkey === 'function'
  if (!iframe && typeof identity?.encryptionPubkey !== 'function') {
    throw new Error('identitySealing: this identity exposes neither getEncryptionPubkey() nor encryptionPubkey()')
  }
  if (typeof identity?.encrypt !== 'function' || typeof identity?.decrypt !== 'function') {
    throw new Error('identitySealing: this identity does not expose encrypt()/decrypt()')
  }

  const myEncPub = () => (iframe ? identity.getEncryptionPubkey() : identity.encryptionPubkey())
  /** @param {string} from @param {any} envelope @returns {Promise<string>} */
  const openEnvelope = async (from, envelope) => {
    const r = iframe
      ? await identity.decrypt(from, null, envelope)
      : await identity.decrypt(from, envelope)
    // Un dialecto devuelve `{ plaintext }` y el otro la cadena. Nada más se admite: un
    // `?? ''` aquí sería un sobre vacío haciéndose pasar por un mensaje.
    if (typeof r === 'string') return r
    if (typeof r?.plaintext === 'string') return r.plaintext
    throw new Error('identitySealing: decrypt returned neither a string nor { plaintext }')
  }

  return {
    /** @param {unknown} msg @param {string} peerEncPub @param {{ publickey?: string }} [opts] */
    async seal (msg, peerEncPub, { publickey } = {}) {
      if (!peerEncPub) throw errorWithCode('no encryption key for the other side', 'unsealed')
      // Destinatarios como OBJETOS, y CON SU `publickey`: `encrypt` expande cada uno a
      // todos los aparatos de esa persona por su tarjeta de perfil, y la tarjeta se busca
      // por la pubkey. Sin ella el sobre solo lo abría el aparato que anunció la llave, y
      // los demás aparatos de esa persona recibían un mensaje que «no es para mí».
      const recipient = publickey ? { publickey, encryptionPubkey: peerEncPub } : { encryptionPubkey: peerEncPub }
      const sealed = await identity.encrypt([recipient], JSON.stringify(msg))
      // Y SE COMPRUEBA QUE ENVOLVIÓ A ALGUIEN. `encrypt` se salta en silencio al
      // destinatario cuya llave no puede importar, y devuelve un sobre con el llavero
      // VACÍO: cifrado de verdad, y que no abre nadie. Eso no es un sobre, es un mensaje
      // perdido con cara de enviado.
      if (!sealed || !sealed.wrap || Object.keys(sealed.wrap).length === 0) {
        throw errorWithCode('identitySealing: the vault wrapped the message for nobody', 'unsealed')
      }
      return { app, sealed, from: await myEncPub() }
    },
    /** @param {any} env */
    async open (env) { return JSON.parse(await openEnvelope(env.from, env.sealed)) },
    /**
     * La llave de cifrado de QUIEN SELLÓ. El sobre de la bóveda es ECDH entre la llave de
     * quien sella y la mía, así que solo lo pudo armar quien tiene la privada de `from`:
     * es lo que dice de quién viene de verdad (el token no lo dice, y el saludo no
     * autentica). La app la compara con la que conoce de su contacto.
     */
    /** @param {any} env */
    senderOf: (env) => (typeof env?.from === 'string' ? env.from : null),
    // LA MARCA DEL TIMBRE (ring-mark.js): el mismo sobre, pero para UNA llave (sin `publickey`, que
    // lo expandiría a todos los aparatos de la tarjeta y cambiaría su tamaño).
    /** @param {string} text @param {string} encPub */
    sealText: async (text, encPub) => ({ from: await myEncPub(), sealed: await identity.encrypt([{ encryptionPubkey: encPub }], text) }),
    openText: openEnvelope,
    // Lo sellado con llave efímera (`{ wrap, envelope }`): solo la identidad que sabe abrirlo.
    ...(typeof identity.openSealedValue === 'function' ? { openValue: (/** @type {any} */ o) => identity.openSealedValue(o) } : {}),
    /** @param {any} m */
    isSealed: (m) => !!m && m.app === app && !!m.sealed,
    // EL TRANSPORTE DEL PERFIL viaja con la identidad (identity ≥ 0.143.0): el cliente lo toma de
    // aquí si nadie le pasa otro, y la app que sella con su identidad tiene TURN y buzón sin
    // escribir nada más (CLAUDE.md: ningún servicio elige su transporte).
    ...(identity.transport ? { transport: identity.transport } : {}),
  }
}

/**
 * SELLAR BYTES (0.35.0). Un archivo no pasa por el sellado de texto —que lo volvería a
 * base64—: se cifra con una CEK nueva (`encryptBytesWithCek` de `@dotrino/identity/content`,
 * AES-GCM) y lo que se sella con el sellado de siempre es SOLO la CEK. Así la bóveda del
 * navegador ve una llave de 44 caracteres y no los megas, y no hay cripto nueva: la misma
 * envoltura de siempre más el AES-GCM del pilar de identidad.
 *
 * El sobre binario es un paquete (`binpack.js`) con `{ bv: 1, k, iv, ct }`:
 *   · `k`  el sobre de siempre (del sellado propio o de la bóveda) con `{ cek }` dentro
 *   · `iv`, `ct`  los bytes cifrados, como bytes
 *
 * Una CEK vale para todas las partes de un mensaje (cada parte con su `iv`, que es lo que
 * AES-GCM exige), así que la bóveda sella una vez por mensaje y no una por parte.
 */
export const BIN_SEALED = 1

/** @param {any} env @returns {boolean} */
export function isBinSealed (env) {
  return !!env && env.bv === BIN_SEALED && !!env.k && typeof env.k === 'object' &&
    env.iv instanceof Uint8Array && env.ct instanceof Uint8Array
}

/**
 * Una CEK nueva para un mensaje con bytes.
 * @returns {Promise<string>}
 */
export async function makeMessageKey () {
  const { makeContentKey } = await crypto_()
  if (typeof makeContentKey !== 'function') throw errorWithCode('sealing bytes needs @dotrino/identity >= 0.117.0', 'no-bytes-sealing')
  return makeContentKey()
}

/**
 * Cifra `bytes` con la CEK y devuelve los campos del sobre (`iv`, `ct`).
 * @param {string} cek @param {Uint8Array} bytes
 * @returns {Promise<{ iv: Uint8Array, ct: Uint8Array }>}
 */
export async function encryptBytes (cek, bytes) {
  const { encryptBytesWithCek } = await crypto_()
  if (typeof encryptBytesWithCek !== 'function') throw errorWithCode('sealing bytes needs @dotrino/identity >= 0.117.0', 'no-bytes-sealing')
  return encryptBytesWithCek({ cek, bytes })
}

/**
 * Descifra el `ct` de un sobre binario con su CEK ya abierta.
 * @param {string} cek @param {{ iv: Uint8Array, ct: Uint8Array }} env
 * @returns {Promise<Uint8Array>}
 */
export async function decryptBytes (cek, env) {
  const { decryptBytesWithCek } = await crypto_()
  if (typeof decryptBytesWithCek !== 'function') throw errorWithCode('opening bytes needs @dotrino/identity >= 0.117.0', 'no-bytes-sealing')
  return decryptBytesWithCek({ cek, iv: env.iv, ct: env.ct })
}
