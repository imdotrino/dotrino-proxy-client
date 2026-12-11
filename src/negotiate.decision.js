// LA NEGOCIACIÓN DE WEBRTC CON UNA PUNTA: qué se hace cuando algo quiere ir directo con ella
// (un mensaje que sale, `trySend`, o quien sube de escalón, `connect`). La usa webrtc.js y la
// enseña @dotrino/decisions. Las señales que lleva van por donde diga `transport.signal`, y de que
// el canal se abra depende «se abre un directo» de `transport.route`.
//
// Lo que pasa DESPUÉS de empezar no se decide aquí, lo marca el reloj: si en NEGOTIATE_TIMEOUT_MS
// (30 s) no se abre el canal, el par queda fallido y se vuelve a probar a los 2 min
// (RETRY_AFTER_FAIL_MS), o antes si llegan servidores ICE nuevos (el TURN del perfil).
//
// Sin dependencias: es un objeto con la forma que @dotrino/decisions lee.

/**
 * @typedef {object} NegotiateSituation
 * @property {'send' | 'connect'} asks    quién pide: un mensaje que sale (`trySend`) o quien sube de escalón (`connect`)
 * @property {'none' | 'negotiating' | 'open' | 'failed'} peer  cómo está el par con esa punta
 * @property {'recent' | 'old'} failedAgo  si falló: hace menos de 2 min o más
 * @property {boolean} iceChanged          falló con otra lista de servidores ICE (llegó el TURN del perfil)
 * @property {boolean} pcAvailable         hay RTCPeerConnection aquí (navegador, o werift en Node)
 * @property {'me' | 'other' | 'unknown'} creates  quién crea el canal: el de token mayor; sin token propio no se sabe
 */
/**
 * @typedef {object} NegotiateOutcome
 * @property {'direct' | 'proxy' | 'wait' | 'fail'} now  qué pasa con lo que pidió: sale directo, sigue por el proxio, espera a que abra, o se rechaza
 * @property {'none' | 'offer' | 'ask'} start  empieza a negociar: crea el canal (la oferta sale sola) o le pide a la otra punta que lo cree
 * @property {boolean} fresh  tira el par fallido y empieza con uno nuevo
 */

/**
 * @param {NegotiateSituation} s
 * @returns {NegotiateOutcome}
 */
export function decideNegotiate (s) {
  // Un fallo no es para siempre: pasados 2 min, o con servidores ICE nuevos, se vuelve a probar.
  const fresh = s.peer === 'failed' && (s.iceChanged || s.failedAgo === 'old')
  const peer = fresh ? 'none' : s.peer
  if (peer === 'open') return { now: 'direct', start: 'none', fresh }
  const waits = s.asks === 'connect' ? 'wait' : 'proxy'
  if (peer === 'negotiating') return { now: waits, start: 'none', fresh }
  if (peer === 'failed') return { now: s.asks === 'connect' ? 'fail' : 'proxy', start: 'none', fresh }
  // Sin WebRTC aquí no se arranca: fallaría y el par quedaría fallido 2 min.
  if (!s.pcAvailable) return { now: s.asks === 'connect' ? 'fail' : 'proxy', start: 'none', fresh }
  // Sin token propio no se sabe quién crea el canal: no se empieza nada.
  if (s.creates === 'unknown') return { now: s.asks === 'connect' ? 'fail' : 'proxy', start: 'none', fresh }
  // Crea el canal UNO solo (el de token mayor), así no se cruzan ofertas. El otro se lo pide.
  return { now: waits, start: s.creates === 'me' ? 'offer' : 'ask', fresh }
}

const yesNo = { true: { es: 'sí', en: 'yes' }, false: { es: 'no', en: 'no' } }
/** @param {string} es @param {string} en */
const L = (es, en) => ({ es, en })

export default {
  id: 'transport.negotiate',
  concern: 'transport.negotiate',
  order: ['peer', 'failedAgo', 'iceChanged', 'pcAvailable', 'creates', 'asks'],
  title: L('Negociación de WebRTC con una punta', 'WebRTC negotiation with a peer'),
  describe: L('Qué se hace cuando algo quiere ir directo con una punta: usar el canal, esperar, empezar a negociar o seguir por el proxio. Si en 30 s no abre, queda fallido y se reintenta a los 2 min o con un TURN nuevo.',
    'What happens when something wants to go direct with a peer: use the channel, wait, start negotiating or stay on the proxy. If it does not open in 30 s it is marked failed and retried after 2 min or with a new TURN.'),
  signals: [
    { pattern: String.raw`\b(createDataChannel|setLocalDescription|createOffer)\b`, why: L('negocia WebRTC por su cuenta', 'negotiates WebRTC on its own') },
  ],
  inputs: {
    asks: {
      label: L('Quién pide', 'Who asks'), values: ['send', 'connect'],
      valueLabels: { send: L('un mensaje que sale', 'an outgoing message'), connect: L('subir de escalón', 'stepping up') },
      source: 'webrtc.js: trySend / connect',
    },
    peer: {
      label: L('Cómo está el par', 'Peer state'), values: ['none', 'negotiating', 'open', 'failed'],
      valueLabels: { none: L('no hay', 'none'), negotiating: L('negociando', 'negotiating'), open: L('canal abierto', 'channel open'), failed: L('falló', 'failed') },
      source: 'webrtc.js: peers (usable, negotiating, failed)',
    },
    failedAgo: {
      label: L('Falló hace', 'Failed'), values: ['recent', 'old'],
      valueLabels: { recent: L('< 2 min', '< 2 min ago'), old: L('≥ 2 min', '≥ 2 min ago') },
      source: 'webrtc.js: failedAt + RETRY_AFTER_FAIL_MS',
    },
    iceChanged: { label: L('Servidores ICE nuevos desde el fallo', 'New ICE servers since the failure'), values: [true, false], valueLabels: yesNo, source: 'webrtc.js: iceGen (setIceServers, el TURN del perfil)' },
    pcAvailable: { label: L('WebRTC disponible aquí', 'WebRTC available here'), values: [true, false], valueLabels: yesNo, source: L('navegador, o @dotrino/webrtc / werift en Node', 'browser, or @dotrino/webrtc / werift in Node') },
    creates: {
      label: L('Quién crea el canal', 'Who creates the channel'), values: ['me', 'other', 'unknown'],
      valueLabels: { me: L('yo (token mayor)', 'me (bigger token)'), other: L('la otra punta', 'the other end'), unknown: L('no se sabe (sin token propio)', 'unknown (no own token)') },
      source: 'webrtc.js: getSelfToken() > remoto',
    },
  },
  outputs: {
    now: {
      label: L('Lo que pidió', 'What it asked'), values: ['direct', 'proxy', 'wait', 'fail'],
      valueLabels: { direct: L('sale directo', 'goes direct'), proxy: L('sigue por el proxio', 'stays on the proxy'), wait: L('espera a que abra', 'waits for it to open'), fail: L('se rechaza', 'rejected') },
    },
    start: {
      label: L('Empieza a negociar', 'Starts negotiating'), values: ['none', 'offer', 'ask'],
      valueLabels: { none: L('no', 'no'), offer: L('crea el canal (oferta)', 'creates the channel (offer)'), ask: L('pide a la otra punta que lo cree', 'asks the other end to create it') },
    },
    fresh: { label: L('Par nuevo (tira el fallido)', 'New peer (drops the failed one)'), values: [true, false], valueLabels: yesNo },
  },
  impossible: [
    // Cuándo falló y con qué servidores solo existe si falló.
    { peer: ['none', 'negotiating', 'open'], failedAgo: 'old' },
    { peer: ['none', 'negotiating', 'open'], iceChanged: true },
  ],
  decide: decideNegotiate,
}
