// POR DÓNDE VA UNA SEÑAL (la negociación de WebRTC o Bluetooth): por la red local si la otra
// punta es un aparato del acta que está en ella, y si no por el proxio. La usa client.js
// (`_signalSend`) y la enseña @dotrino/decisions. Alimenta a `transport.route`: de que la señal
// llegue depende que se abra el canal directo.
//
// Sin dependencias: es un objeto con la forma que @dotrino/decisions lee.

/**
 * @typedef {object} SignalSituation
 * @property {boolean} lanSignals   este cliente tiene encendidas las señales por la red local
 * @property {boolean} peerInLan    la otra punta es un aparato del acta visto en la red local
 * @property {boolean} lanTimedOut  hace menos de 2 min una negociación por la red local no llegó
 * @property {boolean} proxyConnected
 * @property {boolean} lanSendOk    mandarla por la red local sale bien
 */
/**
 * @typedef {object} SignalOutcome
 * @property {'lan' | 'proxy'} tries        por dónde lo intenta primero
 * @property {'lan' | 'proxy' | 'lost'} delivered  por dónde sale al final
 * @property {boolean} silent               si se pierde, nadie se entera
 */

/**
 * @param {SignalSituation} s
 * @returns {SignalOutcome}
 */
export function decideSignal (s) {
  const viaLan = s.lanSignals && s.peerInLan && !s.lanTimedOut
  if (viaLan && s.lanSendOk) return { tries: 'lan', delivered: 'lan', silent: false }
  // Lo que no sale por la red local va por el proxio; sin proxio se pierde sin avisar.
  const delivered = s.proxyConnected ? 'proxy' : 'lost'
  return { tries: viaLan ? 'lan' : 'proxy', delivered, silent: delivered === 'lost' }
}

const yesNo = { true: { es: 'sí', en: 'yes' }, false: { es: 'no', en: 'no' } }
/** @param {string} es @param {string} en */
const L = (es, en) => ({ es, en })

export default {
  id: 'transport.signal',
  concern: 'transport.signal',
  order: ['lanSignals', 'peerInLan', 'lanTimedOut', 'lanSendOk', 'proxyConnected'],
  title: L('Señales de WebRTC/Bluetooth: red local o proxio', 'WebRTC/Bluetooth signals: local network or proxy'),
  describe: L('Por dónde va la negociación que abre un canal directo. Si no llega, no se abre el canal (transport.route).',
    'Which way the negotiation that opens a direct channel goes. If it does not arrive, the channel does not open (transport.route).'),
  signals: [
    { pattern: String.raw`\b(sendSignal|signalSend|_signalSend)\b`, why: L('manda señales por su cuenta', 'sends signals on its own') },
    { pattern: String.raw`\b(useLanSignals|enableLanSignals|LanSignals)\b`, why: L('señales por la red local (nativo)', 'local network signals (native)') },
  ],
  inputs: {
    lanSignals: {
      label: L('Señales por red local encendidas', 'Local network signals on'), values: [true, false], valueLabels: yesNo,
      source: L('opción `lan: true` de quien crea el cliente (cada app o agente)', '`lan: true` option of whoever creates the client (each app or agent)'),
    },
    peerInLan: {
      label: L('La otra punta, del acta y en la red', 'The other end, in the acta and on the network'), values: [true, false], valueLabels: yesNo,
      source: L('lan/signals.js: peerByToken (miembros del acta con llave de cifrado)', 'lan/signals.js: peerByToken (acta members with an encryption key)'),
    },
    lanTimedOut: { label: L('La red local falló hace < 2 min', 'Local network failed < 2 min ago'), values: [true, false], valueLabels: yesNo, source: 'client.js: _lanSkip (webrtc_timeout)' },
    proxyConnected: { label: L('Conectado al proxio', 'Connected to the proxy'), values: [true, false], valueLabels: yesNo, source: 'client.js: _proxyOpen' },
    lanSendOk: { label: L('Mandar por la red local sale bien', 'Sending over the local network works'), values: [true, false], valueLabels: yesNo, source: L('la red (no lo decide el código)', 'the network (not decided by the code)') },
  },
  outputs: {
    tries: { label: L('Lo intenta por', 'Tries'), values: ['lan', 'proxy'], valueLabels: { lan: L('red local', 'local network'), proxy: L('proxio', 'proxy') } },
    delivered: { label: L('Sale por', 'Goes out via'), values: ['lan', 'proxy', 'lost'], valueLabels: { lan: L('red local', 'local network'), proxy: L('proxio', 'proxy'), lost: L('se pierde', 'lost') } },
    silent: { label: L('Se pierde sin avisar', 'Lost without telling'), values: [true, false], valueLabels: yesNo },
  },
  impossible: [
    { lanSignals: false, peerInLan: true },            // sin señales locales no se ve a nadie en la red
    { lanSignals: false, lanTimedOut: true },
  ],
  decide: decideSignal,
}
