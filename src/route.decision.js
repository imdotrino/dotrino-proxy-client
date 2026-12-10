// POR DÓNDE SALE UN MENSAJE SELLADO A UN DESTINATARIO: la escalera de transporte como una
// función pura. La usa client.js (sendSealed / sendSealedTo) y la enseña @dotrino/decisions
// (`npx @dotrino/decisions serve`), para que el dueño marque caso por caso si es lo correcto.
// Cambiar la escalera es cambiar ESTA función: la tabla y las pruebas salen de ella.
//
// Sin dependencias (ni de @dotrino/decisions): es un objeto con la forma que esa librería lee.
import { DIRECT_PART_CHARS, DIRECT_PART_BYTES, PROXY_PART_CHARS, PROXY_PART_BYTES } from './parts.js'

/** @typedef {'direct-part' | 'proxy-part' | 'bigger'} SizeClass */
/** @typedef {'rtc-direct' | 'bluetooth' | 'rtc-turn' | 'none'} Channel */
/**
 * @typedef {object} RouteSituation
 * @property {'token' | 'pubkey'} addressing  por token (sendSealedTo) o por llave (sendSealed)
 * @property {SizeClass} size
 * @property {boolean} rtcDirect   canal WebRTC abierto sin relevo
 * @property {boolean} ble         canal Bluetooth abierto
 * @property {boolean} rtcTurn     canal WebRTC abierto por el TURN del perfil
 * @property {boolean} peerOnline  la otra punta está conectada (por token siempre)
 * @property {boolean} directArrives  si se espera, se abre un canal directo a tiempo (10 s)
 * @property {boolean} mailbox     el perfil tiene buzón configurado
 */
/**
 * @typedef {object} RouteOutcome
 * @property {'rtc-direct' | 'bluetooth' | 'rtc-turn' | 'first-direct' | 'proxy' | 'mailbox' | 'none'} route
 * @property {boolean} parts        sale troceado
 * @property {boolean} waitsDirect  espera a que se abra un canal directo antes de mandar
 * @property {boolean} upgrade      sale ya y abre un canal directo para la próxima, sin esperar
 * @property {'proxy' | 'error' | 'n/a'} ifChannelDrops  si el canal directo se cae a mitad
 * @property {'none' | 'needs-direct-or-config'} error
 */

/**
 * El mejor canal abierto, en el orden de la escalera (docs/bluetooth.md §1).
 * @param {{ rtcDirect: boolean, ble: boolean, rtcTurn: boolean }} s
 * @returns {Channel}
 */
export function bestChannel (s) {
  if (s.rtcDirect) return 'rtc-direct'
  if (s.ble) return 'bluetooth'
  if (s.rtcTurn) return 'rtc-turn'
  return 'none'
}

/**
 * La clase de tamaño de un mensaje medido (`_measure`).
 * @param {{ len: number, bin: boolean }} m
 * @returns {SizeClass}
 */
export function sizeClass (m) {
  if (m.len <= (m.bin ? DIRECT_PART_BYTES : DIRECT_PART_CHARS)) return 'direct-part'
  if (m.len <= (m.bin ? PROXY_PART_BYTES : PROXY_PART_CHARS)) return 'proxy-part'
  return 'bigger'
}

/**
 * @param {RouteSituation} s
 * @returns {RouteOutcome}
 */
export function decideRoute (s) {
  const channel = bestChannel(s)
  const open = channel !== 'none'
  /** @type {RouteOutcome} */
  const out = { route: 'none', parts: false, waitsDirect: false, upgrade: false, ifChannelDrops: 'n/a', error: 'none' }
  // Lo que no cabe por el proxio (una parte, 768 KB) no va por él: canal directo o buzón.
  const tooBigForProxy = s.size === 'bigger'
  if (!open) {
    if (!tooBigForProxy) {
      // Sale YA por el proxio (por llave queda esperando si no está), y se sube de escalón por debajo.
      return { ...out, route: 'proxy', upgrade: true }
    }
    // Lo grande espera un rato al canal directo, si hay con quién.
    const canWait = s.peerOnline
    if (canWait && s.directArrives) return { ...out, route: 'first-direct', parts: true, waitsDirect: true, ifChannelDrops: 'error' }
    if (s.mailbox) return { ...out, route: 'mailbox', waitsDirect: canWait }
    return { ...out, route: 'none', waitsDirect: canWait, error: 'needs-direct-or-config' }
  }
  // Con un canal directo abierto sale por él. Lo que pasa de una parte del canal va troceado; si
  // el canal se cae a mitad, el resto va por el proxio solo si el mensaje entero cabe ahí.
  const parts = s.size !== 'direct-part'
  return { ...out, route: channel, parts, ifChannelDrops: parts ? (tooBigForProxy ? 'error' : 'proxy') : 'n/a' }
}

const yesNo = { true: { es: 'sí', en: 'yes' }, false: { es: 'no', en: 'no' } }

export default {
  id: 'transport.route',
  title: { es: 'Escalera de transporte: por dónde sale un mensaje sellado', en: 'Transport ladder: which way a sealed message goes' },
  describe: {
    es: 'sendSealed (por llave) y sendSealedTo (por token) a UN destinatario. El socket local no está aquí: hoy lo elige la terminal, no el pilar.',
    en: 'sendSealed (by key) and sendSealedTo (by token) to ONE recipient. The local socket is not here: today the terminal picks it, not the pillar.',
  },
  inputs: {
    addressing: { label: { es: 'Dirigido por', en: 'Addressed by' }, values: ['token', 'pubkey'], valueLabels: { token: 'token', pubkey: { es: 'llave', en: 'key' } } },
    size: {
      label: { es: 'Tamaño', en: 'Size' },
      values: ['direct-part', 'proxy-part', 'bigger'],
      valueLabels: { 'direct-part': '≤ 48 KB', 'proxy-part': '≤ 768 KB', bigger: '> 768 KB' },
    },
    rtcDirect: { label: { es: 'WebRTC directo abierto', en: 'Direct WebRTC open' }, values: [true, false], valueLabels: yesNo },
    ble: { label: { es: 'Bluetooth abierto', en: 'Bluetooth open' }, values: [true, false], valueLabels: yesNo },
    rtcTurn: { label: { es: 'WebRTC por TURN abierto', en: 'WebRTC via TURN open' }, values: [true, false], valueLabels: yesNo },
    peerOnline: { label: { es: 'Destinatario conectado', en: 'Recipient online' }, values: [true, false], valueLabels: yesNo },
    directArrives: { label: { es: 'Esperando, se abre un directo', en: 'Waiting, a direct one opens' }, values: [true, false], valueLabels: yesNo },
    mailbox: { label: { es: 'Buzón del perfil', en: 'Profile mailbox' }, values: [true, false], valueLabels: yesNo },
  },
  outputs: {
    route: {
      label: { es: 'Camino', en: 'Route' },
      values: ['rtc-direct', 'bluetooth', 'rtc-turn', 'first-direct', 'proxy', 'mailbox', 'none'],
      valueLabels: {
        'rtc-direct': { es: 'WebRTC directo', en: 'direct WebRTC' }, bluetooth: 'Bluetooth', 'rtc-turn': 'WebRTC TURN',
        'first-direct': { es: 'el directo que se abra', en: 'the direct one that opens' }, proxy: { es: 'proxio', en: 'proxy' },
        mailbox: { es: 'buzón', en: 'mailbox' }, none: { es: 'no sale', en: 'not sent' },
      },
    },
    parts: { label: { es: 'En partes', en: 'In parts' }, values: [true, false], valueLabels: yesNo },
    waitsDirect: { label: { es: 'Espera al directo', en: 'Waits for direct' }, values: [true, false], valueLabels: yesNo },
    upgrade: { label: { es: 'Abre directo para la próxima', en: 'Opens direct for next time' }, values: [true, false], valueLabels: yesNo },
    ifChannelDrops: {
      label: { es: 'Si el canal se cae a mitad', en: 'If the channel drops midway' },
      values: ['proxy', 'error', 'n/a'],
      valueLabels: { proxy: { es: 'sigue por el proxio', en: 'goes on via proxy' }, error: { es: 'error (direct-lost)', en: 'error (direct-lost)' }, 'n/a': '—' },
    },
    error: { label: 'Error', values: ['none', 'needs-direct-or-config'], valueLabels: { none: '—' } },
  },
  impossible: [
    { addressing: 'token', peerOnline: false },                         // un token es una conexión viva
    { rtcDirect: true, rtcTurn: true },                                  // un canal WebRTC va directo o por TURN
    { peerOnline: false, rtcDirect: true }, { peerOnline: false, ble: true }, { peerOnline: false, rtcTurn: true },
    { directArrives: true, peerOnline: false },
    // Con un canal ya abierto no hay nada que esperar: «se abre» no cambia nada.
    { directArrives: true, rtcDirect: true }, { directArrives: true, ble: true }, { directArrives: true, rtcTurn: true },
  ],
  decide: decideRoute,
}
