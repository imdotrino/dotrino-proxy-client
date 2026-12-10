// POR DÓNDE SALE UN MENSAJE SELLADO A UN DESTINATARIO: la escalera de transporte como una
// función pura. La usa client.js (sendSealed / sendSealedTo) y la enseña @dotrino/decisions
// (`npx @dotrino/decisions serve`), para que el dueño marque caso por caso si es lo correcto.
// Cambiar la escalera es cambiar ESTA función: la tabla y las pruebas salen de ella.
//
// Las entradas son TODOS los estados que intervienen, también los que el código no mira o no
// puede saber (dónde está la otra punta): en la tabla salen como «cualquiera», y así se ve
// dónde el código no los tiene en cuenta.
//
// Sin dependencias (ni de @dotrino/decisions): es un objeto con la forma que esa librería lee.
import { DIRECT_PART_CHARS, DIRECT_PART_BYTES, PROXY_PART_CHARS, PROXY_PART_BYTES } from './parts.js'

/** @typedef {'direct-part' | 'proxy-part' | 'bigger'} SizeClass */
/** @typedef {'socket' | 'rtc-direct' | 'bluetooth' | 'rtc-turn' | 'none'} Channel */
/**
 * @typedef {object} RouteSituation
 * @property {'token' | 'pubkey'} addressing  por token (sendSealedTo) o por llave (sendSealed)
 * @property {SizeClass} size
 * @property {'text' | 'bytes'} payload
 * @property {boolean} localAvailable   socket local encendido en este cliente (`local: true`, Node)
 * @property {boolean} proxyConnected   conectado al proxio
 * @property {boolean} rtcAvailable     WebRTC encendido en este cliente
 * @property {boolean} bleAvailable     Bluetooth encendido y con adaptador
 * @property {boolean} turnConfigured   el perfil tiene TURN
 * @property {boolean} mailbox          el perfil tiene buzón
 * @property {Channel} channel        el mejor canal directo abierto con la otra punta (lo elige transport.channel)
 * @property {boolean} peerOnline       la otra punta está conectada (por token siempre)
 * @property {boolean} peerBinary       la otra punta entiende mensajes con bytes
 * @property {boolean} proxyBinary      el proxio admite tramas binarias
 * @property {boolean} directArrives    si se espera, se abre un canal directo a tiempo (10 s)
 */
/**
 * @typedef {object} RouteOutcome
 * @property {'socket' | 'rtc-direct' | 'bluetooth' | 'rtc-turn' | 'first-direct' | 'proxy' | 'mailbox' | 'none'} route
 * @property {boolean} parts        sale troceado
 * @property {boolean} waitsDirect  espera a que se abra un canal directo antes de mandar
 * @property {boolean} upgrade      sale ya y abre un canal directo para la próxima, sin esperar
 * @property {'proxy' | 'error' | 'n/a'} ifChannelDrops  si el canal directo se cae a mitad
 * @property {'none' | 'needs-direct-or-config' | 'NOT_CONNECTED' | 'peer-no-binary' | 'no-binary-support'} error
 */

/**
 * El mejor canal abierto, en el orden de la escalera (CLAUDE.md, «el camino más directo»).
 * @param {{ socket: boolean, rtcChannel: 'none' | 'direct' | 'turn', ble: boolean }} s
 * @returns {Channel}
 */
export function bestChannel (s) {
  return decideChannel(s).best
}

/**
 * EL ORDEN ENTRE CANALES ABIERTOS, como decisión propia: socket local, WebRTC directo, Bluetooth, TURN.
 * @param {{ socket: boolean, rtcChannel: 'none' | 'direct' | 'turn', ble: boolean }} s
 * @returns {{ best: Channel }}
 */
export function decideChannel (s) {
  return { best: pickChannel(s) }
}

/** @param {{ socket: boolean, rtcChannel: 'none' | 'direct' | 'turn', ble: boolean }} s @returns {Channel} */
function pickChannel (s) {
  if (s.socket) return 'socket'
  if (s.rtcChannel === 'direct') return 'rtc-direct'
  if (s.ble) return 'bluetooth'
  if (s.rtcChannel === 'turn') return 'rtc-turn'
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
  /** @type {RouteOutcome} */
  const base = { route: 'none', parts: false, waitsDirect: false, upgrade: false, ifChannelDrops: 'n/a', error: 'none' }
  /** @param {RouteOutcome['error']} error @param {Partial<RouteOutcome>} [more] */
  const fail = (error, more = {}) => ({ ...base, ...more, route: /** @type {const} */ ('none'), parts: false, upgrade: false, ifChannelDrops: /** @type {const} */ ('n/a'), error })
  const bytes = s.payload === 'bytes'
  const channel = s.channel
  const open = channel !== 'none'
  const tooBigForProxy = s.size === 'bigger'
  // Lo grande por llave pregunta primero por el proxio dónde está el destinatario (locate).
  if (s.addressing === 'pubkey' && tooBigForProxy && !s.proxyConnected) return fail('NOT_CONNECTED')

  /** @type {RouteOutcome} */
  let out
  if (open) {
    // Con un canal directo abierto sale por él. Lo que pasa de una parte del canal va troceado; si
    // el canal se cae a mitad, el resto va por el proxio solo si el mensaje entero cabe ahí.
    const parts = s.size !== 'direct-part'
    out = { ...base, route: channel, parts, ifChannelDrops: parts ? (tooBigForProxy ? 'error' : 'proxy') : 'n/a' }
  } else if (!tooBigForProxy) {
    // Sale YA por el proxio (por llave queda esperando si no está), y se sube de escalón por debajo.
    out = { ...base, route: 'proxy', upgrade: s.rtcAvailable || s.bleAvailable }
  } else {
    // Lo grande espera un rato al canal directo, si hay con quién y con qué.
    const waits = s.peerOnline
    if (waits && s.directArrives) out = { ...base, route: 'first-direct', parts: true, waitsDirect: true, ifChannelDrops: 'error' }
    else if (s.mailbox) out = { ...base, route: 'mailbox', waitsDirect: waits }
    else return fail('needs-direct-or-config', { waitsDirect: waits })
  }
  // Con bytes, la otra punta tiene que entenderlos (por llave al buzón no se le pregunta).
  if (bytes && !s.peerBinary && !(s.addressing === 'pubkey' && out.route === 'mailbox')) return fail('peer-no-binary')
  // Lo que va por el proxio (también el aviso del buzón) necesita estar conectado.
  if ((out.route === 'proxy' || out.route === 'mailbox') && !s.proxyConnected) return fail('NOT_CONNECTED', { waitsDirect: out.waitsDirect })
  if (out.route === 'proxy' && bytes && !s.proxyBinary) return fail('no-binary-support')
  return out
}

const yesNo = { true: { es: 'sí', en: 'yes' }, false: { es: 'no', en: 'no' } }
/** @param {string} es @param {string} en */
const L = (es, en) => ({ es, en })

const route = {
  id: 'transport.route',
  title: L('Escalera de transporte: por dónde sale un mensaje sellado', 'Transport ladder: which way a sealed message goes'),
  describe: L(
    'sendSealed (por llave) y sendSealedTo (por token) a UN destinatario. Están todos los estados que intervienen, también los que el código no mira: esos salen como «cualquiera». Si la otra punta está en esta máquina, el canal local se abre antes de decidir (_openLocal), y sale como «socket local».',
    'sendSealed (by key) and sendSealedTo (by token) to ONE recipient. Every state involved is here, also the ones the code ignores: those show as «any». If the other end is on this machine, the local channel is opened before deciding (_openLocal) and shows as «local socket».'),
  concern: 'transport.route',
  // Cómo se lee el árbol: primero qué canal hay abierto, después el tamaño, y así.
  order: ['channel', 'size', 'addressing', 'proxyConnected', 'peerOnline', 'directArrives', 'mailbox', 'payload', 'peerBinary', 'proxyBinary', 'localAvailable', 'rtcAvailable', 'bleAvailable', 'turnConfigured'],
  // Lo que delata que un código elige camino por su cuenta, fuera de esta función.
  signals: [
    { pattern: String.raw`\bnet\.(connect|createConnection|createServer)\(`, why: L('abre un socket local: elige el escalón 1 por su cuenta', 'opens a local socket: picks step 1 on its own') },
    { pattern: String.raw`\b(DirectLadder|BluetoothDirect)\b`, why: L('la escalera nativa (Kotlin/Swift): otra implementación de la misma decisión', 'the native ladder (Kotlin/Swift): another implementation of the same decision') },
    { pattern: String.raw`enableWebRTC\s*:\s*false`, why: L('apaga WebRTC: quita escalones', 'turns WebRTC off: removes steps') },
    { pattern: String.raw`\b(routeTo|routeToPubkey|isWebRTCOpen|connectWebRTC)\(`, why: L('pregunta o fuerza el camino desde fuera del pilar', 'asks or forces the route from outside the pillar') },
    { pattern: String.raw`\b(_directFor|trySend|sendDirect)\(`, why: L('elige canal directo a mano', 'picks a direct channel by hand') },
    { pattern: String.raw`needs-direct-or-config|too-big-for-relay|RELAY_MAX_|PROXY_PART_`, why: L('trata el límite del proxio por su cuenta', 'handles the proxy limit on its own') },
  ],
  inputs: {
    addressing: { source: L('quien llama: sendSealedTo (token) o sendSealed (llave)', 'the caller: sendSealedTo (token) or sendSealed (key)'), label: L('Dirigido por', 'Addressed by'), values: ['token', 'pubkey'], valueLabels: { token: 'token', pubkey: L('llave', 'key') } },
    size: { source: 'client.js: _measure + sizeClass', label: L('Tamaño', 'Size'), values: ['direct-part', 'proxy-part', 'bigger'], valueLabels: { 'direct-part': '≤ 48 KB', 'proxy-part': '≤ 768 KB', bigger: '> 768 KB' } },
    payload: { source: 'client.js: _measure (hasBinary)', label: L('Contenido', 'Content'), values: ['text', 'bytes'], valueLabels: { text: L('texto', 'text'), bytes: L('bytes (archivo)', 'bytes (file)') } },
    localAvailable: { source: L('opción `local: true` de quien crea el cliente (Node)', '`local: true` option of whoever creates the client (Node)'), label: L('Socket local encendido aquí', 'Local socket on here'), values: [true, false], valueLabels: yesNo },
    proxyConnected: { source: 'client.js: _proxyOpen', label: L('Conectado al proxio', 'Connected to the proxy'), values: [true, false], valueLabels: yesNo },
    rtcAvailable: { source: L('opción enableWebRTC de quien crea el cliente; en Node, @dotrino/webrtc instalado', 'enableWebRTC option of whoever creates the client; in Node, @dotrino/webrtc installed'), label: L('WebRTC disponible aquí', 'WebRTC available here'), values: [true, false], valueLabels: yesNo },
    bleAvailable: { source: L('opción `bluetooth: true` de quien crea el cliente + adaptador', '`bluetooth: true` option of whoever creates the client + adapter'), label: L('Bluetooth disponible aquí', 'Bluetooth available here'), values: [true, false], valueLabels: yesNo },
    turnConfigured: { source: L('cajón `transport` del perfil (bóveda)', 'profile `transport` drawer (vault)'), label: L('TURN en el perfil', 'TURN in the profile'), values: [true, false], valueLabels: yesNo },
    mailbox: { source: L('cajón `transport` del perfil (bóveda)', 'profile `transport` drawer (vault)'), label: L('Buzón en el perfil', 'Mailbox in the profile'), values: [true, false], valueLabels: yesNo },
    channel: {
      source: L('el mejor canal abierto con ese aparato', 'the best channel open with that device'),
      from: [{ decision: 'transport.channel', output: 'best' }],
      label: L('Qué canal hay abierto', 'Which channel is open'), values: ['socket', 'rtc-direct', 'bluetooth', 'rtc-turn', 'none'],
      valueLabels: { socket: L('socket local', 'local socket'), 'rtc-direct': L('WebRTC directo', 'direct WebRTC'), bluetooth: 'Bluetooth', 'rtc-turn': 'WebRTC TURN', none: L('ninguno', 'none') },
    },
    peerOnline: { source: L('token = conectado; por llave, locate()', 'token = online; by key, locate()'), label: L('Destinatario conectado', 'Recipient online'), values: [true, false], valueLabels: yesNo },
    peerBinary: { source: L('saludo de la otra punta (speaks)', 'greeting of the other end (speaks)'), label: L('Destinatario entiende bytes', 'Recipient takes bytes'), values: [true, false], valueLabels: yesNo },
    proxyBinary: { source: L('caps del proxio', 'proxy caps'), label: L('Proxio admite bytes', 'Proxy takes bytes'), values: [true, false], valueLabels: yesNo },
    directArrives: { from: [{ decision: 'transport.signal', output: 'delivered' }], source: L('la red; necesita que la señal llegue', 'the network; needs the signal to arrive'), label: L('Esperando, se abre un directo', 'Waiting, a direct one opens'), values: [true, false], valueLabels: yesNo },
  },
  outputs: {
    route: {
      label: L('Camino', 'Route'),
      values: ['socket', 'rtc-direct', 'bluetooth', 'rtc-turn', 'first-direct', 'proxy', 'mailbox', 'none'],
      valueLabels: {
        socket: L('socket local', 'local socket'), 'rtc-direct': L('WebRTC directo', 'direct WebRTC'), bluetooth: 'Bluetooth', 'rtc-turn': 'WebRTC TURN',
        'first-direct': L('el directo que se abra', 'the direct one that opens'), proxy: L('proxio', 'proxy'),
        mailbox: L('buzón', 'mailbox'), none: L('no sale', 'not sent'),
      },
    },
    parts: { label: L('En partes', 'In parts'), values: [true, false], valueLabels: yesNo },
    waitsDirect: { label: L('Espera al directo', 'Waits for direct'), values: [true, false], valueLabels: yesNo },
    upgrade: { label: L('Abre directo para la próxima', 'Opens direct for next time'), values: [true, false], valueLabels: yesNo },
    ifChannelDrops: {
      label: L('Si el canal se cae a mitad', 'If the channel drops midway'), values: ['proxy', 'error', 'n/a'],
      valueLabels: { proxy: L('sigue por el proxio', 'goes on via proxy'), error: 'error (direct-lost)', 'n/a': '—' },
    },
    error: { label: 'Error', values: ['none', 'needs-direct-or-config', 'NOT_CONNECTED', 'peer-no-binary', 'no-binary-support'], valueLabels: { none: '—' } },
  },
  impossible: [
    { addressing: 'token', peerOnline: false },                    // un token es una conexión viva
    { peerOnline: false, channel: ['socket', 'rtc-direct', 'bluetooth', 'rtc-turn'] },
    { localAvailable: false, channel: 'socket' },                  // sin socket local no hay canal local
    { rtcAvailable: false, channel: ['rtc-direct', 'rtc-turn'] },  // sin WebRTC no hay canal WebRTC
    { bleAvailable: false, channel: 'bluetooth' },
    { turnConfigured: false, channel: 'rtc-turn' },                // sin TURN no hay canal por TURN
    { directArrives: true, peerOnline: false },
    { directArrives: true, rtcAvailable: false, bleAvailable: false },
    // Con un canal ya abierto no hay nada que esperar: «se abre» no cambia nada.
    { directArrives: true, channel: ['socket', 'rtc-direct', 'bluetooth', 'rtc-turn'] },
    // Lo que no lleva bytes no pregunta por bytes: se fija en «sí» para no duplicar filas.
    { payload: 'text', peerBinary: false }, { payload: 'text', proxyBinary: false },
  ],
  decide: decideRoute,
}

const channelDecision = {
  id: 'transport.channel',
  concern: 'transport.channel',
  title: L('Qué canal directo se usa si hay varios abiertos', 'Which direct channel is used when several are open'),
  describe: L('El orden de la escalera entre canales ya abiertos con un aparato: socket local, WebRTC directo, Bluetooth, WebRTC por TURN. client.js: _directFor.',
    'The ladder order among channels already open with a device: local socket, direct WebRTC, Bluetooth, WebRTC via TURN. client.js: _directFor.'),
  order: ['socket', 'rtcChannel', 'ble'],
  inputs: {
    socket: { source: 'local/manager.js', label: L('Canal local abierto (esta máquina)', 'Local channel open (this machine)'), values: [true, false], valueLabels: yesNo },
    rtcChannel: {
      source: 'webrtc.js', label: L('Canal WebRTC abierto', 'WebRTC channel open'), values: ['direct', 'turn', 'none'],
      valueLabels: { direct: L('directo', 'direct'), turn: L('por TURN', 'via TURN'), none: L('no', 'no') },
    },
    ble: { source: 'ble/manager.js', label: L('Canal Bluetooth abierto', 'Bluetooth channel open'), values: [true, false], valueLabels: yesNo },
  },
  outputs: {
    best: {
      label: L('Se usa', 'Used'), values: ['socket', 'rtc-direct', 'bluetooth', 'rtc-turn', 'none'],
      valueLabels: { socket: L('socket local', 'local socket'), 'rtc-direct': L('WebRTC directo', 'direct WebRTC'), bluetooth: 'Bluetooth', 'rtc-turn': 'WebRTC TURN', none: L('ninguno', 'none') },
    },
  },
  decide: decideChannel,
}

export default [route, channelDecision]
