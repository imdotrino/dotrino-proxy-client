import { SignalBox, SIGNAL_TAG } from './signalbox.js'
import { makeEncKeypair } from './sealing.js'
import { routeOf, sealRecord, openRecord, openWithKeys } from './records.js'
import { keepReminder, readReminder, forgetReminder, dropReminder } from './reminders.js'
import { buildSignedChannel, getPublicKeyJwk, signData, samePubkey, pubkeyKey, verifyData } from './signature.js'
import { seal, open, isSealed, isBinSealed, BIN_SEALED, makeMessageKey, encryptBytes, decryptBytes } from './sealing.js'
import { buildEncPubStatement, readEncPubStatement, isEncPub } from './encpub.js'
import { WebRTCManager, RTC_TAG, DEFAULT_ICE_SERVERS, loadNodePeerConnection, resolvePeerConnection, pinTurnToIPv4 } from './webrtc.js'
import { BluetoothManager } from './ble/manager.js'
import { LocalManager } from './local/manager.js'
import { BLE_TAG, b64u, unb64u } from './ble/wire.js'
import { TrafficStats, utf8Length, registerTransport, unregisterTransport } from './stats.js'
import { postToMailbox, fetchFromMailbox, isMailboxNotice, isMailboxNack, mailboxMessageId, mailboxTransient, needsDirectOrConfig, MAILBOX_PROGRESS_BLOCK, MAILBOX_NACK_TAG, MAILBOX_IDLE_MS } from './mailbox.js'
import { decideRoute, bestChannel, sizeClass } from './route.decision.js'
import { decideSignal } from './signal.decision.js'
import { splitParts, splitBinParts, isPart, isPartsAsk, readPartsAsk, PARTS_ASK_TAG, SentParts, Reassembler, DIRECT_PART_CHARS, PROXY_PART_CHARS, QUEUE_MAX_CHARS, RELAY_MAX_CHARS, DIRECT_PART_BYTES, PROXY_PART_BYTES, QUEUE_MAX_BYTES, RELAY_MAX_BYTES } from './parts.js'
import { pack, unpack, hasBinary, isPacked, encodeFrame, decodeFrame } from './binpack.js'
import { errorWithCode } from './errors.js'
import { sealRingMark, openRingMark } from './ring-mark.js'
import { RELAY_TAG, RELAY_ACK_TAG, RELAY_ACK_MS, RELAY_MAX_AGE_MS, SUPERPEER_MAX_CHARS, NODES_CHANNEL, NODE_APP, MAX_NODES, NODE_PENALTY_MS, NODE_CLAIM_REQ_TAG, NODE_CLAIM_TAG, checkNodeClaim, isRelay, isRelayAck, makeRelay, checkRelay, makeAck, checkAck } from './superpeer.js'
import { CDN_TAG, CDN_MAX_HASHES, CDN_RELAY_MAX_BYTES, wireHash, cdnHashes, recipientKey, wrapKeyOf, sealedFor } from './cdn.js'

/**
 * EL SALUDO: «este token es de esta identidad».
 *
 * Es una trama de CONTROL del transporte, como la señalización de WebRTC, y por eso va
 * en claro y no la para `requireSealed`: lo único que lleva es una llave PÚBLICA que el
 * proxio ya tiene atada a esta conexión desde `identify`. Nada del usuario viaja aquí.
 */
const HELLO_TAG = '__cc_hello__'
/**
 * Lo que este cliente entiende, y lo dice en el saludo. Toda la red habla ya binario (tramas con
 * bytes, binpack.js): `binary` se sigue anunciando, pero nadie lo comprueba antes de mandar.
 */
// Lo que este cliente entiende, y lo dice al saludar (`helloTo`):
//  - `binary`: tramas con bytes (0.36.0).
//  - `parts`: rearma también lo que llega EN CLARO en partes (0.49.0). Lo sellado se rearma
//    desde 0.33.0; esto es lo que deja trocear a `send` y `sendToOrQueue`, que llevan lo que la
//    app ya cifró por su cuenta (el canal de `@dotrino/remote-agent`).
const SPEAKS = ['binary', 'parts']
/** Cuánto espera lo grande a que abra un canal directo antes de ir al buzón (o fallar). */
const DIRECT_WAIT_MS = 10000
/** Tras fallar una negociación por la red local, cuánto va por el proxio la siguiente con ese token. */
const LAN_SKIP_MS = 2 * 60_000
/** Los almacenes de lo grande, en orden (`_sendViaMailbox`): el túnel del agente y el buzón del perfil. */
const STORE_STEPS = ['tunnel', 'mailbox']
/**
 * Códigos de un escalón que no está o no está listo: se salta sin avisar. `tunnel-not-ready`: el
 * túnel se está abriendo, o espera tras un fallo o un 429 (remote-agent ≥ 0.64.0; lo dice su log).
 */
const NOT_CONFIGURED = new Set(['no-tunnel', 'no-mailbox', 'no-transport-permission', 'tunnel-not-ready'])
/** Lo enviado por un almacén se guarda esto, por si quien recibe no lo baja. */
const BIG_KEEP_MS = 60 * 60 * 1000
/** Y entre todo lo guardado, como mucho esto (sale lo más viejo). */
const BIG_KEEP_BYTES = 1024 * 1024 * 1024
/** Un escalón que no le sirvió a un destinatario se salta con él esto. */
const STEP_SKIP_MS = 10 * 60 * 1000
/**
 * @typedef {{ payload: any, m: Measured, opts: any, step: number, pks: Set<string>, at: number }} BigSent
 */
/** @typedef {import('./index.js').RingMark} RingMark */

/** @typedef {import('./index.js').WebSocketProxyClientOptions} WebSocketProxyClientOptions */
/** @typedef {import('./index.js').SignFn} SignFn */
/** @typedef {import('./index.js').TransportStats} TransportStats */
/**
 * Una trama JSON del proxio, de ida o de vuelta. Llega de la red: su forma la decide `type`.
 * @typedef {Record<string, any>} Frame
 */
/**
 * Lo que acompaña a un mensaje entregado a la app (`via`, `fromPubkey`, `sealed`…).
 * @typedef {Record<string, any>} MessageMeta
 */
/**
 * El acuse de un mensaje de la cola (proxio ≥ 1.16.0). Sale cuando se suelta la última retención
 * (`hold`/`release`); `keep` lo anula: no se acusa y el proxio lo da otra vez en la próxima conexión
 * (un fallo pasajero, como el buzón sin red).
 * @typedef {{ hold: () => void, release: () => void, keep: () => void }} QueueAck
 */
/** @typedef {(...args: any[]) => void} Handler */
/**
 * Una petición que espera su respuesta del proxio.
 * @typedef {{ resolve: (data: Frame) => void, reject: (e: unknown) => void,
 *   timer: ReturnType<typeof setTimeout>, expectedType: string, channelKey?: string }} PendingRequest
 */
/**
 * Un mensaje por token que, si el token murió, sale por pubkey (`_tokenFailed`).
 * @typedef {{ token: string, envelope: any, peerPubkey: string,
 *   timer: ReturnType<typeof setTimeout>, queueFallback: boolean, app: string | null, ringing: Ringing | null }} TokenWatch
 */
/**
 * CÓMO TIMBRA un mensaje si sale por pubkey (`_ringing`): callado, con su marca, o como siempre. La
 * marca se sella la primera vez que se pide, y las partes de un mensaje comparten la misma.
 * @typedef {() => ({ quiet?: true, ring?: object } | Promise<{ quiet?: true, ring?: object }>)} Ringing
 */
/**
 * Un mensaje medido para sus topes: su paquete si lleva bytes, su JSON si no.
 * @typedef {{ bin: true, whole: Uint8Array, len: number } | { bin: false, whole: string, len: number }} Measured
 */
/** El relevo TURN en `stats()`. @typedef {NonNullable<TransportStats['turn']>} TurnState */
/** Un canal directo (socket local, WebRTC o Bluetooth): los tres tienen la misma forma. @typedef {WebRTCManager | BluetoothManager | LocalManager} DirectChannel */

/**
 * Dotrino WebSocket proxy client.
 * Minimal API: connection + token + messages + channels (publish/list/count/disconnect)
 * with ECDSA P-256 signed envelopes.
 *
 * Events emitted:
 *   - 'connect'           ()                          : socket open
 *   - 'token'             (token)                     : token assigned by proxy
 *   - 'disconnect'        ({code, reason})            : socket closed
 *   - 'error'             (errorObj)                  : transport or server error
 *   - 'message'           (from, payload, raw)        : incoming peer message
 *   - 'channel_joined'    (channel, token)            : new peer joined the channel
 *   - 'channel_left'      (channel, token)            : peer unpublished
 *   - 'peer_disconnected' (token, channel?)           : peer dropped (with channel if it was published there)
 *   - 'peer_identity'     (token, publickey)          : that token said whose it is (helloTo)
 *   - 'reidentified'      (token)                     : identified again on its own after a reconnect (identifyAs)
 *   - 'reconnecting'      (attempt, max)
 *   - 'reconnect_failed'  (attempts)
 */
const APP_RE = /^[a-z0-9][a-z0-9-]{0,31}$/

/**
 * Valida un nombre de app (`messenger`, `vault`…). Lo que no tiene forma LANZA: un nombre mal
 * escrito haría que el timbre no sonara nunca en esa app, y eso no se ve.
 *
 * @param {unknown} app
 * @returns {string | null}
 */
function checkApp (app) {
  if (app == null) return null
  if (typeof app !== 'string' || !APP_RE.test(app)) {
    throw errorWithCode(`app: "${app}" is not a valid app name (a-z, 0-9, -; up to 32)`, 'bad-app')
  }
  return app
}

/** Un aparato de la cuenta que me mandó algo: se le pregunta qué guarda pasado este rato (cdn.js). */
const CDN_CONFIRM_MS = 30_000
/** Las huellas de lo recibido que se recuerdan. */
const CDN_SEEN_MAX = 5000
/** Cada cuánto, como mucho, se limpia el almacén del CDN. */
const CDN_PRUNE_MS = 60 * 60 * 1000
/** La app del cable de un `ask` cuando este cliente no dijo la suya. */
const CDN_APP = 'cdn'
/** A un aparato que aparece cerca (su `hi` se repite cada 30 s) se le pregunta como mucho una vez por minuto. */
const CDN_FOUND_MS = 60_000

export class WebSocketProxyClient {
  /** @param {WebSocketProxyClientOptions} [options] */
  constructor (options = {}) {
    this.url = options.url || 'wss://proxy.dotrino.com'
    this.autoReconnect = options.autoReconnect !== false
    this.maxReconnectAttempts = options.maxReconnectAttempts ?? 5
    this.reconnectDelay = options.reconnectDelay ?? 3000
    // EL TOPE DE LA ESPERA ENTRE REINTENTOS. La espera crece con cada intento fallido y lleva
    // azar (`_reconnectWait`): cuando el proxio se reinicia, todos sus clientes pierden el
    // socket en el mismo instante, y con una espera fija volvían todos en el mismo segundo.
    // Medido el 2026-10-25: el proxio identifica unas 2.500 conexiones por segundo, así que
    // 100.000 bóvedas a la vez lo tenían ~40 s saturado justo al volver.
    this.reconnectMaxDelay = options.reconnectMaxDelay ?? 30000
    // UN SOCKET QUE NO ABRE NI FALLA. El WebSocket de Node (y el del navegador) no tiene
    // tope para el saludo: si el TCP entra y nadie contesta el upgrade, se queda en
    // CONNECTING sin disparar `open`, `error` ni `close`. Como el siguiente reintento solo
    // se programa desde esos eventos, la cadena de reconexión se paraba ahí, en silencio.
    // Se abandona el intento pasado este tiempo y cuenta como un fallo más.
    this.connectTimeout = options.connectTimeout ?? 15000
    this.enableWebRTC = options.enableWebRTC !== false
    this.iceServers = options.iceServers || null
    /**
     * EL TRANSPORTE DEL PERFIL (docs/transporte-del-perfil.md): de dónde salen el TURN y el buzón.
     * `{ ice(), mailbox() }`; en el navegador, `identity.vaultTransport('ice' | 'mailbox')`. Sin
     * él no hay TURN (no hay TURN público) y lo grande solo sale por canal directo.
     * @type {import('./index.js').ProfileTransport | null}
     */
    this._transport = options.transport || options.sealing?.transport || null
    /** Para las pruebas: el `fetch` del buzón. */
    this._fetch = options.fetch || undefined

    /**
     * Refuse to send or accept directed messages in the clear.
     *
     * The proxy does not encrypt payloads, so anything sensitive sent with
     * `sendByPubkey` is readable by whoever runs the proxy. With this on:
     *   · `sendSealed()` is the only way out — plain `sendByPubkey` throws
     *   · unsealed directed messages are dropped and reported as 'unsealed'
     *
     * Off by default so existing apps keep working; public channels are unaffected
     * either way, since they are public by design.
     */
    this.requireSealed = options.requireSealed === true
    this.myEncPrivateKey = options.myEncPrivateKey || null
    /**
     * OTRAS LLAVES CON LAS QUE TAMBIÉN SE ABRE (0.85.0), que no se anuncian. Un servicio se conecta
     * con una de un solo uso para la respuesta de su bóveda, y a la vez le llegan avisos sellados a
     * su llave fija del acta: con una sola, esos avisos salían como «no es para mí».
     * @type {Set<CryptoKey | import('./index.js').ExternalEncKey>}
     */
    this._openKeys = new Set(options.openWith || [])

    /**
     * QUÉ APP ES ESTA (websocket-proxy ≥ 1.4.0). En un teléfono varias apps hablan con la
     * MISMA llave (el perfil del teléfono), y el proxio necesita saber a cuál despertar y a
     * cuál entregarle la cola: sin esto, la última en suscribirse se llevaba todos los
     * timbres y la primera en conectarse, los mensajes de todas. Es ruteo, no contenido.
     *
     * Se dice al identificarse (solo baja lo suyo de la cola), al suscribirse al timbre (solo
     * suena con lo suyo) y quien le escribe lo marca con `sendByPubkey(…, { app })`.
     * Sin `app`, como antes: recibe todo.
     */
    this.app = checkApp(options.app)

    /**
     * ¿ES UN BUZÓN? (websocket-proxy ≥ 1.13.0). `false` en una conexión de CONSULTA, corta, que
     * se identifica para que se sepa quién habla pero no es donde la app recibe (el iframe de
     * identidad pidiéndole algo a la bóveda, un sondeo). El proxio no le entrega nada por pubkey
     * ni le vacía la cola; lo que va a su token le llega igual. Sin esto se tragaba lo que iba al
     * messenger y lo daba por entregado (smoke:messenger-ladder, 2026-12-09).
     */
    this.inbox = options.inbox !== false

    /**
     * MI llave de cifrado, la pública. Con ella puesta, `identify` anuncia al proxio
     * —firmado— que esta identidad se abre por aquí, y cualquiera que sepa mi pubkey puede
     * averiguarla y sellarme sin habernos emparejado nunca. Sin ella, los demás no tienen
     * de dónde sacarla y `sendSealed` hacia mí no sale: falla en vez de ir en claro.
     *
     * En un aparato headless es `(await makeEncKeypair()).encPub`; en el navegador,
     * `await identity.getEncryptionPubkey()` — ahí la privada vive en la bóveda y no se
     * pasa, se delega en `sealing`.
     */
    this.myEncPub = options.myEncPub || null

    /**
     * Llaves de cifrado ajenas YA VERIFICADAS (pubkey → encpub). Solo entra aquí lo que
     * pasó por `readEncPubStatement`, así que lo de dentro está atado a su identidad.
     * No se cachean los fallos: «hoy no la tengo» no es un hecho, es un momento.
     */
    /** @type {Map<string, string>} */
    this._encPubs = new Map()
    /** @type {Map<string, Promise<string>>} */
    this._encPubInflight = new Map()

    /**
     * QUIÉN ESTÁ AL OTRO LADO DE CADA TOKEN (token → publickey), aprendido del saludo.
     *
     * Un token es una dirección del proxio y no dice de quién es. Hasta que alguien lo
     * diga, a ese token no se le puede sellar nada: no se sabe a qué identidad, y por lo
     * tanto tampoco a qué llave de cifrado. Es el hueco por el que una sala de
     * desconocidos seguía hablando en claro aunque el sellado ya existiera.
     *
     * Se vacía al reconectar: los tokens se reparten por conexión y los de antes ya no
     * son de nadie.
     */
    /** @type {Map<string, string>} */
    this._tokenPubkeys = new Map()
    // Lo que dijo entender cada token en su saludo, y cada identidad (para lo que va por
    // pubkey). Sin saludo no se sabe, y entonces no se frena nada.
    /** @type {Map<string, Set<string>>} */
    this._tokenSpeaks = new Map()
    /** @type {Map<string, Set<string>>} */
    this._pubkeySpeaks = new Map()
    /** @type {Set<string>} */
    this._helloSent = new Set()
    /** Con qué se cierran las señales del canal directo. */
    this._signals = new SignalBox((t) => {
      // Sin identificarse no hay saludo que mandar: el otro no contesta a uno sin llave.
      if (!this.myPublickey) throw errorWithCode('not identified yet', 'not-identified')
      this._askHello(t)
    })
    // La app que dijo ser cada token en su saludo (`null`: ninguna, o sea todas las de su llave).
    // Sin entrada no se sabe (un saludo de antes de 0.58.0) y no se le manda nada por un canal
    // directo en lugar de por su pubkey: el proxio podría haberlo entregado a otra conexión.
    /** @type {Map<string, string | null>} */
    this._tokenApps = new Map()
    /** Tokens a los que ya se preguntó de qué app son (`_knownTokensOf`). @type {Set<string>} */
    this._appAsked = new Set()

    /**
     * Mi propia identidad en el cable, la que `identify` dejó atada a este token.
     * @type {string | null}
     */
    this.myPublickey = null

    /**
     * QUIEN YA SABE LA RESPUESTA, QUE NO PREGUNTE. Los aparatos de un mismo dueño llevan su
     * llave de cifrado escrita en el ACTA (`memberEncPub` de `@dotrino/identity`), firmada
     * por el master: eso es más fuerte que el anuncio y no hace falta ir al proxio a por
     * ello. Una app con acta enchufa aquí
     * `encPubResolver: (pub) => memberEncPub(acta, pub)`.
     *
     * Devolver `null` significa «yo no sé», y entonces se pregunta al proxio. No es un
     * repliegue: si no lo sabe nadie, no se manda nada — se sigue fallando cerrado.
     *
     * @type {((publickey:string)=>Promise<string|null>|string|null)|null}
     */
    this.encPubResolver = typeof options.encPubResolver === 'function' ? options.encPubResolver : null

    /**
     * Who does the sealing. Two worlds, and only one of them holds the key:
     *
     *   · headless devices (a CLI, an agent) have their own encryption private key,
     *     so `myEncPrivateKey` is enough
     *   · browser apps do NOT: the private key lives in the vault, and they delegate
     *     with `identity.encrypt` / `identity.decrypt`
     *
     * Pass `sealing: { seal(msg, peerEncPub), open(envelope), isSealed(msg) }` to
     * plug the second case in. Without it, the built-in sealing is used.
     *
     * BOTH AT ONCE (0.47.0): a vault inside an app (the password extension) seals the app's
     * own messages with `sealing` and still has to open what the ecosystem seals to its
     * transport key with the pilar's envelope. With `myEncPrivateKey` next to `sealing`,
     * the pilar envelope is opened too, and `sendSealed*(…, { pilar: true })` seals with it.
     *
     * @type {import('./index.js').SealingBridge | null}
     */
    this.sealing = options.sealing || null

    /**
     * LA MARCA DEL TIMBRE DE CADA CONTENIDO (ring-mark.js). La pone la app o su libreta de amigos,
     * que saben qué es cada mensaje; el transporte no. `none` sale callado (`quiet`), lo demás lleva
     * su marca sellada, y `null` es «timbra como siempre». Sin esto, todo como siempre.
     * @type {import('./index.js').RingMarkFn | null}
     */
    this.ringMark = options.ringMark || null

    // Heartbeat de aplicación: el WebSocket del browser NO expone ping/pong de
    // protocolo, así que mandamos `{type:'ping'}` y esperamos cualquier tráfico
    // de vuelta (el server responde `pong`). Si no hay respuesta en
    // `heartbeatTimeout`, la conexión está "half-open" (TCP muerto sin FIN) y
    // forzamos la reconexión. Sin esto, una caída silenciosa pasa inadvertida y
    // los `send` se pierden en el vacío.
    this.enableHeartbeat = options.enableHeartbeat !== false
    this.heartbeatInterval = options.heartbeatInterval ?? 20000
    this.heartbeatTimeout = options.heartbeatTimeout ?? 8000
    /** @type {ReturnType<typeof setInterval> | null} */
    this._hbTimer = null
    /** @type {ReturnType<typeof setTimeout> | null} */
    this._hbDeadTimer = null

    /** @type {WebSocket | null} */
    this.ws = null
    /** @type {string | null} */
    this.token = null
    this._connected = false
    this._reconnectAttempts = 0
    /** @type {ReturnType<typeof setTimeout> | null} */
    this._reconnectTimer = null
    /** @type {Map<string, Set<Handler>>} */
    this._handlers = new Map()
    /** @type {Map<string, PendingRequest>} messageId -> { resolve, reject, timer } */
    this._pending = new Map()
    /** Lo último que se pasó a `identifyAs`: con eso se vuelve a identificar al reconectar. @type {{ publickey: string, sign: (data: any) => Promise<any>, cert?: any, acta?: any } | null} */
    this._identifyArgs = null
    /** La identificación de la conexión actual (una por token). @type {{ token: string, publickey: string, cert?: any, acta?: any, promise: Promise<any> } | null} */
    this._identifying = null
    this._nextId = 1
    /** @type {Map<string, TokenWatch>} messageId -> { token, sobre, peerPubkey, timer, queueFallback } */
    this._tokenWatch = new Map()
    /** @type {Map<string, Promise<void>>} token → lo que todavía sale hacia él en partes (send) */
    this._outChains = new Map()
    // Mensajes grandes que llegan en partes (parts.js). Uno que se queda a medias se DICE:
    // con él se pierde el mensaje entero, y eso no puede pasar callado.
    // Y mientras llega, se AVISA (`incoming`): un archivo grande tarda, y sin aviso el chat no
    // enseña nada hasta la última parte (dueño, 2026-12-05: «si está sincronizando algo, no
    // debería aparecer en el chat algo como (...)?»).
    /** @type {Map<string, { from: string, meta: MessageMeta }>} */
    this._incoming = new Map()
    this._parts = new Reassembler({
      onExpire: (info) => {
        const key = `${info.sender}|${info.id}`
        const seen = this._incoming.get(key)
        this._incoming.delete(key)
        if (seen) this._emit('incoming', seen.from, { id: info.id, got: info.parts - info.missing, of: info.parts, failed: true, via: seen.meta.via || 'proxy', code: 'parts-incomplete', retrying: false }, seen.meta)
        this._emit('error', { type: 'parts_incomplete', code: 'parts-incomplete', id: info.id, parts: info.parts, missing: info.missing })
      },
      // DEJARON DE LLEGAR PARTES: se piden las que faltan a quien las selló (dueño, 2026-12-18).
      onAsk: (info) => { this._askParts(info) }
    })
    /** Lo enviado en partes, para reenviar las que pidan (parts.js, `PARTS_ASK_TAG`). */
    this._sentParts = new SentParts()
    // Las CEK de los mensajes con bytes ya abiertas, por su sobre: todas las partes de un
    // mensaje traen la misma, y abrirla es una vuelta a la bóveda. Pocas: un mensaje vivo.
    /** @type {Map<string, Promise<string>>} */
    this._msgKeys = new Map()
    this._traffic = new TrafficStats()

    // Lo que se rellena después (al conectar, al pedir TURN…). Declarado aquí para el
    // chequeo de tipos; leerlo no cambia nada.
    /** @type {boolean | undefined} */
    this._closed // eslint-disable-line no-unused-expressions
    /** @type {Set<string> | undefined} */
    this._rtcTried // eslint-disable-line no-unused-expressions
    /** @type {ReturnType<typeof setTimeout> | null | undefined} */
    this._turnTimer // eslint-disable-line no-unused-expressions
    /** @type {TurnState | undefined} */
    this._turn // eslint-disable-line no-unused-expressions
    /** @type {((token: string) => void) | null | undefined} */
    this._connectResolve // eslint-disable-line no-unused-expressions
    /** @type {((e: unknown) => void) | null | undefined} */
    this._connectReject // eslint-disable-line no-unused-expressions
    /** @type {string | undefined} */
    this.instance // eslint-disable-line no-unused-expressions
    /** @type {string | null | undefined} The proxy node this connection landed on (set on `connected`). */
    this.node // eslint-disable-line no-unused-expressions
    /** @type {string[] | undefined} */
    this.peers // eslint-disable-line no-unused-expressions
    /** @type {string[] | undefined} */
    this.knownNodes // eslint-disable-line no-unused-expressions
    /** @type {number | null | undefined} */
    this.protocol // eslint-disable-line no-unused-expressions
    /** @type {string[] | null | undefined} */
    this.caps // eslint-disable-line no-unused-expressions

    this._rtc = this.enableWebRTC ? new WebRTCManager({
      getSelfToken: () => this.token,
      signalSend: (to, payload) => this._signalSend(to, payload),
      deliverMessage: (from, parsed, meta) => this._deliverDirect(from, parsed, meta),
      emit: (event, ...args) => {
        // UN CANAL QUE SE CAE SE VUELVE A INTENTAR. Sin esto, el «un intento y no más» de
        // `_upgradeDirect` sería para siempre: una desconexión momentánea condenaría a ese
        // destinatario a ir por el proxio el resto de la vida del proceso.
        if (event === 'webrtc_close') this._rtcTried?.delete(args[0])
        // Falló negociado con servidores ICE que ya no son los de ahora (llegó el TURN del perfil
        // mientras negociaba): se vuelve a probar enseguida, no dentro de 2 min.
        if (event === 'webrtc_stale_fail') { this._retryStale(); return }
        // Si negociar por la red local no salió, el siguiente intento con ese token va por el proxio.
        if (event === 'webrtc_timeout' && this._lanSig?.peerByToken(args[0])) this._lanSkip.set(args[0], Date.now())
        this._emit(event, ...args)
      },
      count: (dir, token, bytes, route) =>
        this._traffic.peer(dir, route, { token, pubkey: this._tokenPubkeys.get(token) || null }, bytes),
      config: this.iceServers ? { iceServers: this.iceServers } : null
    }) : null
    // QUIÉN PUEDE HACERTE NEGOCIAR UN CANAL DIRECTO. Sin política, cualquiera que sepa
    // alcanzarte por el proxio — y negociar arranca DTLS/ICE/SCTP, o sea código que parsea
    // red no confiable. En un navegador se vive con ello; en un proceso que guarda llaves,
    // no. Quien monta el cliente lo acota (`acceptDirectFrom`).
    if (this._rtc && typeof options.acceptDirectFrom === 'function') {
      this._rtc.acceptFrom = options.acceptDirectFrom
    }

    // EL BLUETOOTH (docs/bluetooth.md): escalón entre WebRTC directo y TURN. Se enciende a
    // propósito, con `bluetooth: true` (en Node busca BlueZ, solo en Linux) o con un
    // adaptador propio. Encenderlo hace que el aparato anuncie que está ahí, y eso no lo
    // decide un script cualquiera que importe el pilar: lo decide quien monta el cliente.
    this._bleOption = options.bluetooth || null

    // EL SUPERPAR (docs/nodo-dotrino.md, fase 1). `superpeer: true`: este aparato reenvía entre los
    // aparatos con los que tiene canal directo lo que se sellan entre sí. `superpeers`: las llaves
    // de los superpares en los que me apoyo; lo pequeño a quien no alcanzo directo va por uno de
    // ellos (si tiene canal con los dos) antes que por el proxio.
    this._isSuperpeer = !!options.superpeer
    /** @type {Set<string>} */
    this._superpeers = new Set(Array.isArray(options.superpeers) ? options.superpeers : [])
    // Sin lista a mano, los nodos se buscan solos en el canal público (`findNodes: false` lo apaga).
    this._findNodes = !this._isSuperpeer && !Array.isArray(options.superpeers) && options.findNodes !== false
    /** @type {Map<string, number>} llave del nodo → hasta cuándo no se usa (no entregó) */
    this._nodePenalty = new Map()
    /** @type {string[]} nodos del canal, aún sin comprobar quién los firma */
    this._nodeCandidates = []
    /** @type {Map<string, { profileId: string, exp: number }>} nodo → la cuenta que lo firmó */
    this._nodeVerified = new Map()
    /** @type {Map<string, number>} nodo → cuándo se le pidió su firma */
    this._nodeClaimAsked = new Map()
    /** El «es mío» de este nodo, firmado por la cuenta de su dueño (solo si `superpeer`). */
    this._nodeClaim = options.nodeClaim || null
    /** @type {Map<string, (ack: { ok: boolean, code?: string }) => void>} */
    this._relayWaiting = new Map()
    /** @type {Map<string, number>} id → cuándo se vio (no se entrega dos veces) */
    this._relaySeen = new Map()
    /** @type {ReturnType<typeof setInterval> | null} */
    this._superpeerTimer = null
    /** @type {string | null} con qué token se apuntó este nodo en el canal de nodos */
    this._nodesPublishedAs = null
    this._ble = this._bleOption ? new BluetoothManager({
      getSelfToken: () => this.token,
      signalSend: (to, payload) => this._signalSend(to, payload),
      deliverMessage: (from, parsed, meta) => this._deliverDirect(from, parsed, meta),
      emit: (event, ...args) => this._emit(event, ...args),
      count: (dir, token, bytes, route) =>
        this._traffic.peer(dir, route, { token, pubkey: this._tokenPubkeys.get(token) || null }, bytes),
    }) : null
    if (this._ble && typeof options.acceptDirectFrom === 'function') this._ble.acceptFrom = options.acceptDirectFrom
    this._bleStarting = null
    // EL SOCKET LOCAL (docs/socket-local.md): escalón 1, la otra punta en ESTA máquina. Solo en
    // Node, y a propósito (`local: true`): escuchar en un socket es abrir una puerta, aunque sea
    // solo para el mismo usuario. Arranca al identificarse (necesita la llave para firmar).
    this._localOption = options.local || null
    /** @type {{ publickey: string, sign: SignFn } | null} */
    this._localSelf = null
    /** @type {Promise<void> | null} */
    this._localStarting = null
    /** @type {any} */
    this._localEncpub = null
    this._local = this._localOption ? new LocalManager({
      self: () => {
        const me = /** @type {{ publickey: string, sign: SignFn }} */ (this._localSelf)
        return { publickey: me.publickey, sign: me.sign, hello: () => this._localHello() }
      },
      verify: verifyData,
      samePubkey,
      onPeer: (peer) => this._onLocalPeer(peer),
      deliverMessage: (from, parsed, meta) => this._deliverDirect(from, parsed, meta),
      emit: (event, ...args) => this._emit(event, ...args),
      count: (dir, token, bytes, route) =>
        this._traffic.peer(dir, route, { token, pubkey: this._tokenPubkeys.get(token) || null }, bytes),
    }) : null
    // `acceptDirectFrom` NO se aplica aquí: existe porque negociar WebRTC/Bluetooth es parsear red
    // de cualquiera; al socket solo llega el mismo usuario, y el saludo ya probó con firma quién es.
    // Lo que se le pida pasa por la misma puerta que lo que llega por el proxio (la de la app).
    // LA RED LOCAL (docs/lan.md): anunciar y buscar por mDNS, solo en Node. Como el Bluetooth,
    // se pide a propósito (`lan: true`): anunciar le dice a la red que aquí hay algo.
    this._lanOption = !!options.lan
    // SEÑALES POR LA RED LOCAL ENTRE MIEMBROS DEL ACTA (docs/senales-locales.md): con `lan: true`,
    // la llave de cifrado del aparato y los miembros del acta (`accountMembers`). Sin los
    // miembros no se enciende: hablar con alguien de fuera del acta va por el proxio.
    /** @type {(() => Array<{ pub: string, encPub: string }> | Promise<Array<{ pub: string, encPub: string }>>) | null} */
    this._accountMembers = typeof options.accountMembers === 'function' ? options.accountMembers : null
    // EL CDN DE LA CUENTA (cdn.js, docs/cdn-de-la-cuenta.md). `cdnStore`: este aparato GUARDA lo que
    // manda sellado por pubkey (todo aparato Node). Con `accountMembers`, este aparato PIDE a los
    // demás de su cuenta lo que tengan para él.
    /** @type {import('./cdn.js').CdnStore | null} */
    this._cdnStore = options.cdnStore || null
    // LO QUE YA SE TIENE NO SE BAJA OTRA VEZ (0.71.0): ver `_fetchMailbox`.
    /** @type {import('./index.js').WebSocketProxyClientOptions['hasMessage'] | null} */
    this._hasMessage = typeof options.hasMessage === 'function' ? options.hasMessage : null
    /** Lo que se está bajando del buzón ahora, por `<quién selló>|<id del mensaje>`. @type {Set<string>} */
    this._fetching = new Set()
    // EL ACUSE DE LA COLA (proxio ≥ 1.16.0): lo que llega de la cola con `qid` se acusa cuando ya
    // está entregado a la app (y un archivo del buzón, cuando bajó entero; unas partes, cuando el
    // mensaje está entero). Hasta entonces el proxio lo guarda, y si esta conexión muere se lo da a
    // la siguiente (dueño, 2026-12-15: el teléfono despertado por el timbre moría con la cola en RAM).
    /** @type {number[]} */
    this._ackIds = []
    /** @type {ReturnType<typeof setTimeout> | null} */
    this._ackTimer = null
    /** Los acuses de las partes, hasta que el mensaje está entero. @type {Map<string, Array<() => void>>} */
    this._partAcks = new Map()
    // LO GRANDE QUE SALIÓ POR UN ALMACÉN (túnel o buzón) SE GUARDA UN RATO (dueño, 2026-12-15: el
    // túnel vuelve «solamente si al fallar sube de escalón y no falla silenciosamente»). Si quien
    // recibe no puede bajarlo, contesta `mailbox-nack` y se reenvía por el siguiente escalón.
    /** @type {Map<string, BigSent>} por el id del mensaje */
    this._bigSent = new Map()
    /** Escalones que fallaron con un destinatario y hasta cuándo se saltan: `<pk>|<escalón>` → ms. @type {Map<string, number>} */
    this._stepSkip = new Map()
    /** Esta instancia: va en el aviso y el «no pude bajarlo» vuelve con ella (la misma llave puede tener varias). */
    this._instanceId = randomId()
    /** El plazo de las subidas y bajadas del buzón y el túnel (mailbox.js); las pruebas lo acortan. */
    this._mailboxIdleMs = MAILBOX_IDLE_MS
    /** Las huellas de lo que llegó en esta sesión: lo que ya se tiene, para contestar a un `offer`. */
    this._cdnSeen = new Set()
    /** @type {Promise<void>} las huellas se calculan en orden; un `offer` espera a las que van antes. */
    this._cdnSeenQ = Promise.resolve()
    /** @type {Map<string, ReturnType<typeof setTimeout>>} un `ask` aplazado por aparato de la cuenta */
    this._cdnAskTimers = new Map()
    this._cdnPrunedAt = 0
    /** @type {Map<string, number>} cuándo se le preguntó a un aparato que apareció cerca */
    this._cdnFoundAt = new Map()
    /** @type {import('./lan/signals.js').LanSignals | null} */
    this._lanSig = null
    /** @type {Promise<void> | null} */
    this._lanSigStarting = null
    /** @type {Map<string, number>} token → cuándo falló negociar por la red local */
    this._lanSkip = new Map()
    /** Los canales de emparejar en la red local, por invitación (lan/invite.js). @type {Set<import('./lan/invite.js').LanInvite>} */
    this._invites = new Set()
    /** @type {Promise<void>} las señales salen en orden */
    this._lanQueue = Promise.resolve()
  }

  /**
   * Una señal (WebRTC o Bluetooth): por la red local si ese token es de un miembro del acta que
   * está en ella, y si no por el proxio. Lo que no sale por la red local va por el proxio.
   * @param {string} to @param {any} payload
   */
  _signalSend (to, payload) {
    // El camino lo decide signal.decision.js; aquí solo se ejecuta.
    const lan = this._lanSig
    const skipped = this._lanSkip.get(to)
    const facts = {
      lanSignals: !!lan, peerInLan: !!lan && !!lan.peerByToken(to),
      lanTimedOut: !!skipped && Date.now() - skipped < LAN_SKIP_MS, proxyConnected: this._proxyOpen(),
    }
    if (decideSignal({ ...facts, lanSendOk: true }).tries === 'lan' && lan) {
      this._lanQueue = this._lanQueue.then(async () => {
        let ok = false
        try { ok = await lan.sendSignal(to, payload) } catch (_) { ok = false }
        if (!ok && decideSignal({ ...facts, proxyConnected: this._proxyOpen(), lanSendOk: false }).delivered === 'proxy') this._proxySignal(to, payload)
      })
      return
    }
    if (decideSignal({ ...facts, lanSendOk: false }).delivered === 'proxy') this._proxySignal(to, payload)
  }

  /** La señal por el proxio va cerrada (signalbox.js). @param {string} to @param {any} payload */
  _proxySignal (to, payload) { this._signals.send(to, payload, (t, p) => this._proxySendOne(t, p)) }

  /**
   * EMPAREJAR EN LA RED LOCAL SIN EL PROXIO (lan/invite.js; Node). Abre el canal de una
   * invitación: `host` es la bóveda que la abrió, `guest` el aparato que la tiene. Lo que llega
   * sale por `message` con remitente `lan:<id>`, y `send('lan:<id>', …)` contesta por el mismo
   * canal. No necesita estar conectado al proxio: es justo para cuando no lo hay.
   * @param {string} secret el `sn` de la invitación
   * @param {'host' | 'guest'} role
   * @param {{ dgram?: any, os?: any, port?: number }} [opts] solo para las pruebas
   * @returns {Promise<{ waitHost: (ms: number) => Promise<string | null>, stop: () => void }>}
   */
  async openLocalPairing (secret, role, opts = {}) {
    if (!secret) throw errorWithCode('lan: pairing needs the invitation secret', 'bad-request')
    const mod = './lan/invite.js'
    const { LanInvite } = /** @type {typeof import('./lan/invite.js')} */ (await import(/* @vite-ignore */ mod))
    const inv = new LanInvite({
      secret, role, ...opts,
      onMessage: (from, payload) => this._emit('message', 'lan:' + from, payload, { via: 'lan' })
    })
    await inv.start()
    this._invites.add(inv)
    return {
      waitHost: async (ms) => { const id = await inv.waitHost(ms); return id ? 'lan:' + id : null },
      stop: () => { inv.stop(); this._invites.delete(inv) }
    }
  }

  /** @param {string} to `lan:<id>` @param {any} payload */
  _sendLocalPairing (to, payload) {
    const id = to.slice(4)
    for (const inv of this._invites) {
      if (inv.remotes.has(id)) { inv.send(id, payload).catch((e) => this._emit('error', { type: 'lan_pairing', error: e })); return }
    }
    this._emit('error', { type: 'lan_pairing', error: errorWithCode(`lan: nobody at ${to}`, 'no-peer') })
  }

  /** Arranca (o, si ya está, repite el `hi` con el token nuevo) las señales por la red local. */
  async _startLanSignals () {
    if (!this._lanOption || !this._accountMembers || !this.myEncPrivateKey || !this.myPublickey) return
    if (this._lanSig) { await this._lanSig.hi(); return }
    if (this._lanSigStarting) return this._lanSigStarting
    this._lanSigStarting = (async () => {
      const mod = './lan/signals.js'
      const { LanSignals } = await import(/* @vite-ignore */ mod)
      const lan = new LanSignals({
        myPub: /** @type {string} */ (this.myPublickey),
        myEncPrivateKey: this.myEncPrivateKey,
        members: /** @type {any} */ (this._accountMembers),
        myToken: () => this.token,
        app: this.app || null,
        samePubkey,
        onPeer: (/** @type {string} */ pub, /** @type {{ token: string | null }} */ info) => {
          if (info.token) this._tokenPubkeys.set(info.token, pub)
          // Un aparato de la cuenta en esta red (el `hi` va cifrado con su llave: es él): se le
          // pregunta YA qué guarda para mí (cdn.js), sin esperar a identificarse ni a los 30 s.
          this._cdnAskFound(pub)
        },
        onSignal: (/** @type {string} */ pub, /** @type {string | null} */ token, /** @type {any} */ body) => {
          if (!token || !body || typeof body !== 'object') return
          this._tokenPubkeys.set(token, pub)
          if (this._rtc && body.t === RTC_TAG) {
            Promise.resolve().then(() => this._prepareWebRTC()).then(() => this._rtc?.handleIncoming(token, body)).catch(() => {})
          } else if (body.t === BLE_TAG) {
            this._ble?.handleIncoming(token, body)
          }
        }
      })
      await lan.start()
      this._lanSig = lan
    })().catch((err) => {
      this._emit('error', { type: 'lan_unavailable', error: err })
    }).finally(() => { this._lanSigStarting = null })
    return this._lanSigStarting
  }

  // ---------- public API ----------

  get isConnected () { return this._connected }

  /**
   * WEBRTC EN NODE, si hay con qué. Se busca UNA vez al conectar y no en medio de una
   * negociación: importar un paquete es asíncrono y hacerlo tarde metería una espera justo
   * donde no puede haberla. Si no hay implementación, no pasa nada — se sigue por el
   * proxio, que es el escalón que siempre funciona.
   */
  async _prepareWebRTC () {
    if (!this._rtc || resolvePeerConnection()) return
    await loadNodePeerConnection()
  }

  /**
   * ENCIENDE EL SOCKET LOCAL (docs/socket-local.md), una vez. Lo llama `identify` solo; se expone
   * para quien tiene que hablar en la misma máquina sin haber llegado al proxio (la bóveda).
   * @param {{ publickey: string, sign: SignFn }} me
   * @returns {Promise<void>}
   */
  startLocal ({ publickey, sign } = /** @type {any} */ ({})) {
    if (!this._local) return Promise.reject(errorWithCode('local: this client was made without it (option `local`)', 'no-local'))
    if (typeof sign !== 'function' || !publickey) return Promise.reject(new Error('startLocal requires { publickey, sign }'))
    if (this._localSelf && !samePubkey(this._localSelf.publickey, publickey)) {
      return Promise.reject(errorWithCode('local: already listening as another key', 'local-other-key'))
    }
    this._localSelf = { publickey, sign }
    if (this._local.available) return Promise.resolve()
    if (this._localStarting) return this._localStarting
    const local = this._local
    this._localStarting = (async () => {
      /** @type {import('./local/manager.js').LocalAdapter} */
      let adapter
      if (this._localOption === true) {
        const mod = './local/node.js'
        const { openLocalNode } = /** @type {typeof import('./local/node.js')} */ (await import(/* @vite-ignore */ mod))
        adapter = openLocalNode()
      } else {
        adapter = /** @type {import('./local/manager.js').LocalAdapter} */ (this._localOption)
      }
      await local.start(adapter)
      if (this._closed) await local.stop()
    })().catch((e) => {
      this._emit('error', { type: 'local_unavailable', error: e, code: codeOf(e) })
      throw e
    }).finally(() => { this._localStarting = null })
    return this._localStarting
  }

  /**
   * ¿ESA LLAVE ESTÁ EN ESTA MÁQUINA, con canal local abierto (o que se abre ahora)? Para lo que
   * solo tiene sentido en la misma máquina (la huella de un proceso que la bóveda mira en `/proc`).
   * @param {string} pubkey
   * @returns {Promise<boolean>}
   */
  async isLocal (pubkey) {
    if (!this._local?.available) return false
    return !!(await this._local.open(pubkey))
  }

  /** Lo que digo de mí al abrir un canal local: lo mismo que en el saludo, y mi llave de cifrado firmada. */
  async _localHello () {
    const me = /** @type {{ publickey: string, sign: SignFn }} */ (this._localSelf)
    if (this.myEncPub && !this._localEncpub) {
      this._localEncpub = await buildEncPubStatement({ publickey: me.publickey, encPub: this.myEncPub, sign: me.sign })
    }
    return { publickey: me.publickey, token: this.token || null, app: this.app || null, speaks: SPEAKS, encpub: this._localEncpub }
  }

  /**
   * Un canal local abierto: la otra punta ya probó con su firma de quién es, así que se apunta
   * como un saludo (`_onHello`) y su llave de cifrado como una que llega firmada por su dueño.
   * @param {import('./local/manager.js').LocalPeer} peer
   */
  async _onLocalPeer ({ token, pubkey, hello }) {
    const antes = this._tokenPubkeys.get(token)
    if (antes && !samePubkey(antes, pubkey)) throw errorWithCode('local: that token already belongs to another key', 'hello-conflict')
    this._tokenPubkeys.set(token, pubkey)
    this._tokenApps.set(token, typeof hello.app === 'string' && APP_RE.test(hello.app) ? hello.app : null)
    const speaks = new Set(Array.isArray(hello.speaks) ? hello.speaks.filter((x) => typeof x === 'string').slice(0, 32) : [])
    this._tokenSpeaks.set(token, speaks)
    this._pubkeySpeaks.set(pubkey, speaks)
    if (hello.encpub) {
      await this.learnEncPub(hello.encpub, { publickey: pubkey }).catch((e) => {
        this._emit('error', { type: 'local_encpub', token, error: e, code: codeOf(e) })
      })
    }
    this._emit('peer_identity', token, pubkey)
    // En esta misma máquina y de mi cuenta: lo que guarde para mí, ahora (cdn.js).
    this._cdnAskFound(pubkey)
  }

  /**
   * Antes de decidir por dónde va a esas llaves: si alguna está en esta máquina, se abre su
   * canal local. Es local: o está ya o no está, así que no retrasa nada.
   * @param {string[]} pubkeys
   */
  async _openLocal (pubkeys) {
    const local = this._local
    if (!local?.available) return
    await Promise.all(pubkeys.map((pk) => local.open(pk)))
  }

  /**
   * ENCIENDE EL BLUETOOTH, una vez. Corre por detrás desde `connect()`: tiene que estar
   * anunciando antes de que el otro quiera subir de escalón. Que no haya Bluetooth es el caso
   * normal y no se dice; que lo haya y no arranque, sí (`bluetooth_unavailable`).
   */
  _prepareBluetooth () {
    if (!this._ble || this._ble.available || this._bleStarting) return this._bleStarting
    const ble = this._ble
    this._bleStarting = (async () => {
      /** @type {import('./index.js').BluetoothAdapter | null} */
      let adapter
      if (this._bleOption === true) {
        const mod = './ble/bluez.js'
        const { openBluez } = /** @type {typeof import('./ble/bluez.js')} */ (await import(/* @vite-ignore */ mod))
        adapter = await openBluez()
        if (!adapter) return
      } else {
        adapter = this._bleOption
      }
      // Cerrado mientras se abría el bus: el stop() de close() no lo vio, así que se cierra aquí.
      if (this._closed) { if (this._bleOption === true) await /** @type {import('./index.js').BluetoothAdapter} */ (adapter).stop().catch(() => {}); return }
      await ble.start(/** @type {import('./index.js').BluetoothAdapter} */ (adapter))
      if (this._closed) await ble.stop().catch(() => {})
    })().catch((e) => {
      this._emit('error', { type: 'bluetooth_unavailable', error: e, code: codeOf(e) })
    }).finally(() => { this._bleStarting = null })
    return this._bleStarting
  }

  /** Hay Bluetooth encendido en este cliente. */
  get bluetoothAvailable () { return !!this._ble?.available }

  /**
   * Anuncia `{kind, data}` por Bluetooth hasta que se llame a lo que devuelve
   * (docs/bluetooth.md §3). `kind: 'pair'` es la invitación de emparejar; `'contact'`, la
   * tarjeta de contacto. Lanza `no-bluetooth` si aquí no lo hay.
   * @param {string} kind
   * @param {string} data
   * @returns {() => void}
   */
  announceBluetooth (kind, data) {
    if (!this._ble) throw errorWithCode('bluetooth: this client was made without it (option `bluetooth`)', 'no-bluetooth')
    return this._ble.announce(kind, data)
  }

  /**
   * Lo que anuncian por Bluetooth los aparatos de alrededor con ese `kind`. No necesita el
   * proxio. `onFound` avisa de cada uno según aparece.
   * @param {{ kind: string, timeoutMs?: number, onFound?: (b: import('./index.js').BluetoothBeacon) => void }} opts
   * @returns {Promise<{kind: string, data: string}[]>}
   */
  async discoverBluetooth ({ kind, timeoutMs, onFound } = /** @type {any} */ ({})) {
    if (!this._ble) throw errorWithCode('bluetooth: this client was made without it (option `bluetooth`)', 'no-bluetooth')
    await this._prepareBluetooth()
    return this._ble.discover({ kind, timeoutMs, onFound })
  }

  /**
   * La red local (docs/lan.md), cargada una vez y solo si se pidió (`lan: true`, Node).
   * @returns {Promise<typeof import('./lan/mdns.js') | null>}
   */
  async _lanModule () {
    if (!this._lanOption) return null
    const mod = './lan/mdns.js'
    return import(/* @vite-ignore */ mod)
  }

  /**
   * ANUNCIA CERCA: `{kind, data}` por cada medio que este cliente tenga, el Bluetooth y la red
   * local, hasta que se llame a lo que devuelve. Un medio que falla no tumba a los otros; si no
   * queda ninguno, lanza `no-nearby`.
   * @param {string} kind
   * @param {string} data
   * @returns {Promise<() => void>}
   */
  async announceNearby (kind, data) {
    /** @type {Array<() => void>} */
    const stops = []
    if (this._ble) {
      await this._prepareBluetooth()
      if (this._ble.available) stops.push(this._ble.announce(kind, data))
    }
    const lan = await this._lanModule()
    if (lan) {
      try { stops.push(await lan.announceLan(kind, data)) } catch (e) {
        this._emit('error', { type: 'lan_unavailable', error: e, code: codeOf(e) })
      }
    }
    if (!stops.length) throw errorWithCode('nearby: neither Bluetooth nor the local network is available here', 'no-nearby')
    return () => { for (const s of stops) { try { s() } catch (_) {} } }
  }

  /**
   * BUSCA CERCA, por los mismos medios y a la vez. Cada hallazgo lleva `via` (`'bluetooth'` o
   * `'lan'`); lo mismo visto por los dos medios sale una vez. Sin ningún medio, `no-nearby`.
   * @param {{ kind: string, timeoutMs?: number, onFound?: (b: import('./index.js').NearbyBeacon) => void }} opts
   * @returns {Promise<{kind: string, data: string, via: 'bluetooth'|'lan'}[]>}
   */
  async discoverNearby ({ kind, timeoutMs = 8000, onFound } = /** @type {any} */ ({})) {
    /** @type {import('./index.js').NearbyBeacon[]} */
    const found = []
    /** @param {'bluetooth' | 'lan'} via */
    const add = (via) => (/** @type {{ kind: string, data: string }} */ f) => {
      if (found.some((x) => x.kind === f.kind && x.data === f.data)) return
      const item = { kind: f.kind, data: f.data, via }
      found.push(item)
      try { onFound?.(item) } catch (_) {}
    }
    /** @type {Array<Promise<unknown>>} */
    const runs = []
    if (this._ble) {
      await this._prepareBluetooth()
      if (this._ble.available) runs.push(this._ble.discover({ kind, timeoutMs, onFound: add('bluetooth') }))
    }
    const lan = await this._lanModule()
    if (lan) {
      runs.push(lan.discoverLan({ kind, timeoutMs, onFound: add('lan') }).catch((e) => {
        this._emit('error', { type: 'lan_unavailable', error: e, code: codeOf(e) })
        return null
      }))
    }
    if (!runs.length) throw errorWithCode('nearby: neither Bluetooth nor the local network is available here', 'no-nearby')
    const results = await Promise.all(runs)
    if (!this._ble?.available && results.every((r) => r === null)) {
      throw errorWithCode('nearby: neither Bluetooth nor the local network is available here', 'no-nearby')
    }
    return found
  }

  /** @returns {Promise<string>} */
  connect () {
    this._closed = false
    this._rtc?.reopen()
    this._prepareBluetooth()
    return new Promise(/** @param {(token: string) => void} resolve @param {(e: unknown) => void} reject */ (resolve, reject) => {
      if (this._connected) return resolve(/** @type {string} */ (this.token))
      // Un reintento que estaba esperando su turno sobra: este `connect()` ya abre uno.
      if (this._reconnectTimer) { clearTimeout(this._reconnectTimer); this._reconnectTimer = null }
      this._connectResolve = resolve
      this._connectReject = reject
      this._open()
    })
  }

  close () {
    this._closed = true
    if (this._superpeerTimer) { clearInterval(this._superpeerTimer); this._superpeerTimer = null }
    this._identifyArgs = null
    this.autoReconnect = false
    unregisterTransport(this)
    if (this._reconnectTimer) {
      clearTimeout(this._reconnectTimer)
      this._reconnectTimer = null
    }
    if (this._turnTimer) {
      clearTimeout(this._turnTimer)
      this._turnTimer = null
    }
    if (this._lanSig) { this._lanSig.stop(); this._lanSig = null }
    for (const inv of this._invites) inv.stop()
    this._invites.clear()
    if (this._rtc) this._rtc.closeAll()
    if (this._ble) this._ble.stop().catch(() => {})
    if (this._local) this._local.stop().catch(() => {})
    if (this.ws) {
      try { this.ws.close(1000) } catch (_) {}
    }
    // Cerrar es una decisión de la app: lo que estuviera en vuelo ya no va a
    // llegar (`close()` apaga autoReconnect, y una reconexión tampoco reenvía
    // las peticiones pendientes). Sin esto, quien esperaba un `publish` se comía
    // los 10 s completos del timeout para enterarse de algo que ya se sabía, y
    // el temporizador mantenía vivo el proceso en Node ese rato.
    this._rejectAllPending(errorWithCode('Connection closed', 'CONNECTION_CLOSED'))
  }

  /**
   * Corta en seco todo lo que esperaba respuesta, con su motivo.
   * @param {Error} error
   */
  _rejectAllPending (error) {
    const pending = [...this._pending.values()]
    this._pending.clear()
    for (const entry of pending) {
      clearTimeout(entry.timer)
      entry.reject(error)
    }
  }

  /** Alias for close() to ease migration from older clients. */
  disconnect () { return this.close() }

  /**
   * Update connection options before (re)connecting.
   * @param {WebSocketProxyClientOptions} [options]
   */
  updateConfig (options = {}) {
    if (options.url) this.url = options.url
    if (typeof options.autoReconnect === 'boolean') this.autoReconnect = options.autoReconnect
    if (typeof options.maxReconnectAttempts === 'number') this.maxReconnectAttempts = options.maxReconnectAttempts
    if (typeof options.reconnectDelay === 'number') this.reconnectDelay = options.reconnectDelay
    if (typeof options.reconnectMaxDelay === 'number') this.reconnectMaxDelay = options.reconnectMaxDelay

    // La configuración de sellado TAMBIÉN se aplica aquí. Casi todas las apps piden el
    // cliente con `getWebSocketProxyClient()`, que es un singleton: si el primero en
    // pedirlo no puso `requireSealed`, el que sí lo pide después se quedaba sin él y
    // sin enterarse — la garantía perdida en silencio, que es la peor forma de
    // perderla.
    if (options.sealing) this.sealing = options.sealing
    if (options.ringMark) this.ringMark = options.ringMark
    // El transporte del perfil: el que se pasa, o el que trae el sellado de la identidad.
    if (options.transport) this.setTransport(options.transport)
    else if (options.sealing?.transport && !this._transport) this.setTransport(options.sealing.transport)
    if (options.myEncPrivateKey) this.myEncPrivateKey = options.myEncPrivateKey
    // Los miembros del acta pueden llegar después de crear el cliente (el singleton lo crea otro).
    if (typeof options.accountMembers === 'function') {
      this._accountMembers = options.accountMembers
      if (this.myPublickey && this.token) this._startLanSignals().catch(() => {})
    }
    if (options.myEncPub) this.myEncPub = options.myEncPub
    if (options.cdnStore) this._cdnStore = options.cdnStore
    if (typeof options.hasMessage === 'function') this._hasMessage = options.hasMessage
    if (typeof options.encPubResolver === 'function') this.encPubResolver = options.encPubResolver

    // Se puede ENCENDER, no apagar. Bajar la exigencia en caliente dejaría que
    // cualquier otro módulo de la app la desactivara sin querer, y no hay ningún
    // motivo legítimo para hacerlo a mitad de una sesión.
    if (options.requireSealed === true) this.requireSealed = true

    // La APP también, por la misma razón (el singleton): si se perdiera, esta app ni sonaría
    // con lo suyo ni se llevaría solo su cola. Se fija una vez; otra distinta después es que
    // dos apps comparten el cliente de la página, y eso es un error, no algo que resolver aquí.
    if (options.app != null) {
      const app = checkApp(options.app)
      if (this.app && this.app !== app) {
        throw errorWithCode(`app: this client is already "${this.app}", not "${app}"`, 'app-conflict')
      }
      this.app = app
    }
  }

  /**
   * @param {import('./index.js').ProxyEvent | string} event
   * @param {Handler} handler
   * @returns {() => void}
   */
  on (event, handler) {
    let set = this._handlers.get(event)
    if (!set) { set = new Set(); this._handlers.set(event, set) }
    set.add(handler)
    return () => this.off(event, handler)
  }

  /** @param {import('./index.js').ProxyEvent | string} event @param {Handler} handler */
  off (event, handler) {
    const set = this._handlers.get(event)
    if (set) set.delete(handler)
  }

  /**
   * Send a payload to one or many peer tokens.
   * The payload is JSON-stringified into the envelope's `message` field.
   *
   * @param {string | string[]} to
   * @param {any} payload
   */
  send (to, payload) {
    // `requireSealed` vale para los DOS caminos dirigidos, no solo para el de pubkey
    // (CONVENCIONES §4.1 nombra `sendByPubkey` / `send`). Guardar uno y dejar el otro
    // abierto es no guardar ninguno: la app manda por donde le sale y el proxio lo lee
    // igual. Para sellar por token está `sendSealedTo`.
    if (this.requireSealed && !this._isSealed(payload)) {
      throw errorWithCode(
        'requireSealed: refusing to send a directed message in the clear — use sendSealedTo()',
        'unsealed')
    }
    let tokens = Array.isArray(to) ? to : [to]
    // Lo de emparejar en la red local no toca el proxio (openLocalPairing).
    const local = tokens.filter((t) => typeof t === 'string' && t.startsWith('lan:'))
    for (const t of local) this._sendLocalPairing(t, payload)
    if (local.length) { tokens = tokens.filter((t) => !local.includes(t)); if (!tokens.length) return }
    // UNO GRANDE, EN PARTES, A QUIEN LO ENTIENDE (0.49.0): lo que pasa de lo que admite el camino
    // de ese token sale troceado (parts.js) si su saludo dijo `parts`. Y lo que va detrás a un
    // token que está recibiendo partes espera su turno: si no, adelantaría al grande.
    const now = this._queueBehindParts(tokens, payload)
    if (!now.length) return
    this._sendNow(now, payload)
  }

  /**
   * Lo de `send` que ya no espera a nadie: por el mejor canal de cada token, entero.
   * @param {string[]} tokens
   * @param {any} payload
   */
  _sendNow (tokens, payload) {
    const messageStr = this._wire(payload)
    if (!this._rtc && !this._ble && !this._local) {
      this._sendRaw({ to: tokens, message: messageStr })
      return
    }
    const proxyTokens = []
    for (const t of tokens) {
      if (!this._tryDirect(t, messageStr)) proxyTokens.push(t)
    }
    if (proxyTokens.length) {
      this._sendRaw({ to: proxyTokens, message: messageStr })
      // Y SE INTENTA IR DIRECTO PARA LA PRÓXIMA, sin esperar a nadie.
      this._upgradeDirect(proxyTokens)
    }
  }

  /**
   * SIEMPRE EL CAMINO MÁS DIRECTO (dueño, 2026-09-03), pero sin pagar por ello.
   *
   * Hablarle a alguien por primera vez sale por el proxio, que es lo que hay AHORA. En
   * paralelo se abre un canal directo, y desde el segundo mensaje `trySend` ya lo prefiere
   * solo — eso no hay que cambiarlo, ya estaba.
   *
   * **No se espera a la negociación.** Bloquear el primer mensaje hasta tener canal directo
   * haría más lento justo el arranque, que es lo que se quiere arreglar: se manda por donde
   * se pueda y la conexión mejora por debajo.
   *
   * Un intento por destinatario y no más: si no salió, casi siempre es que no se puede
   * (dos NAT que no se dejan, un navegador sin permisos) y reintentar en cada mensaje sería
   * quemar CPU y señalización para nada. Si el canal se cae, `webrtc_close` lo desapunta y
   * el siguiente mensaje vuelve a intentarlo.
   */
  /** @param {string[]} tokens */
  _upgradeDirect (tokens) {
    // Si la otra punta está en esta máquina, el socket (escalón 1).
    if (this._local?.available) for (const t of tokens) { const pk = this._tokenPubkeys.get(t); if (pk && !this._local.isOpen(t)) this._local.open(pk) }
    // El Bluetooth negocia en paralelo con WebRTC y deduplica solo (ble/manager.js).
    if (this._ble?.available) for (const t of tokens) if (!this._ble.isOpen(t)) this._ble.upgrade(t)
    const rtc = this._rtc
    if (!rtc) return
    const tried = this._rtcTried = this._rtcTried || new Set()
    for (const t of tokens) {
      if (tried.has(t) || rtc.isOpen(t)) continue
      tried.add(t)
      // La implementación se busca AQUÍ, justo antes de negociar, y no al conectar: esto ya
      // corre desatendido, así que la espera no se la come nadie. Lanzarlo desde `connect`
      // metía un microtask de más y descuadraba los tiempos de otras cosas — lo cazaron
      // las pruebas del protocolo, que fallaban solo al correr todas juntas.
      Promise.resolve()
        .then(() => this._prepareWebRTC())
        .then(() => /** @type {WebRTCManager} */ (this._rtc).connect(t))
        .catch(() => {})   // no poder ir directo no es un fallo: es el caso normal en internet
    }
  }

  /**
   * Force opening (or reusing) a WebRTC DataChannel to a peer.
   * Resolves once the channel is open. Rejects on failure.
   * @param {string} token
   * @returns {Promise<void>}
   */
  connectWebRTC (token) {
    if (!this._rtc) return Promise.reject(new Error('WebRTC disabled'))
    return this._rtc.connect(token)
  }

  /**
   * True if there is an open DataChannel to the given peer.
   * @param {string} token
   * @returns {boolean}
   */
  isWebRTCOpen (token) {
    return !!(this._rtc && this._rtc.isOpen(token))
  }

  /**
   * EL MEJOR CANAL ABIERTO, en el orden de la escalera (docs/bluetooth.md §1): WebRTC si va
   * directo, si no Bluetooth, si no WebRTC por TURN. False = por el proxio.
   *
   * @param {string} token
   * @returns {DirectChannel | null}
   */
  _directFor (token) {
    const rtcOpen = !!this._rtc?.isOpen(token)
    const turn = rtcOpen && this._rtc?.peers?.get(token)?.route === 'turn'
    const c = bestChannel({ socket: !!this._local?.isOpen(token), rtcChannel: rtcOpen ? (turn ? 'turn' : 'direct') : 'none', ble: !!this._ble?.isOpen(token) })
    if (c === 'socket') return this._local
    if (c === 'bluetooth') return this._ble
    if (c === 'rtc-direct' || c === 'rtc-turn') return this._rtc
    return null
  }

  /**
   * Manda por el mejor canal abierto; si no hay, deja que WebRTC empiece a negociar y da false.
   * @param {string} token
   * @param {string | Uint8Array} wire
   * @returns {boolean}
   */
  _tryDirect (token, wire) {
    const d = this._directFor(token)
    if (d) return d.trySend(token, wire)
    return this._rtc ? this._rtc.trySend(token, wire) : false
  }

  /** @param {string} to @param {any} payload */
  _proxySendOne (to, payload) {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return
    this._sendRaw({
      to: [to],
      message: typeof payload === 'string' ? payload : JSON.stringify(payload)
    })
  }

  /**
   * Publish self into a public channel.
   * @param {string} channelName
   * @param {Record<string, any>} [extraData] Extra fields baked into channel.data and signed.
   * @returns {Promise<Frame>}
   */
  async publish (channelName, extraData = {}) {
    const channel = await buildSignedChannel(channelName, extraData)
    return this._request({ type: 'publish', channel }, 'published', 'channel')
  }

  /**
   * Unpublish self from a public channel.
   * @param {string} channelName
   * @returns {Promise<Frame>}
   */
  async unpublish (channelName) {
    const channel = await buildSignedChannel(channelName)
    return this._request({ type: 'unpublish', channel }, 'unpublished', 'channel')
  }

  /**
   * List the tokens currently in a channel.
   * @param {string} channelName
   * @returns {Promise<import('./index.js').ChannelTokens>}
   */
  async list (channelName) {
    const channel = await buildSignedChannel(channelName)
    const res = await this._request({ type: 'list', channel }, 'channel_list', 'channel')
    /** @type {import('./index.js').ChannelTokens} */
    const tokens = res.tokens || []
    // Vacío pero con una bóveda despertándose detrás (websocket-proxy ≥ 1.7.0): quien lista
    // puede esperar unos segundos en vez de concluir que no hay nadie.
    if (res.waking) tokens.waking = true
    return tokens
  }

  /**
   * Alias for list() to ease migration from older clients.
   * @param {string} channelName
   */
  listChannel (channelName) { return this.list(channelName) }

  /**
   * Watch a channel read-only: receive its `channel_joined`/`channel_left`/
   * `peer_disconnected` events live WITHOUT being listed as a member (you won't
   * appear in others' list()). Ideal for a lobby that shows rooms in real time
   * without publishing itself as a phantom room. Resolves with the current tokens.
   *
   * @param {string} channelName
   * @returns {Promise<string[]>}
   */
  async watch (channelName) {
    const channel = await buildSignedChannel(channelName)
    const res = await this._request({ type: 'watch', channel }, 'watched', 'channel')
    return res.tokens || []
  }

  /**
   * Stop watching a channel.
   * @param {string} channelName
   * @returns {Promise<Frame>}
   */
  async unwatch (channelName) {
    const channel = await buildSignedChannel(channelName)
    return this._request({ type: 'unwatch', channel }, 'unwatched', 'channel')
  }

  /**
   * List public channel names (optionally filtered by prefix).
   * @param {import('./index.js').ListChannelsOptions} [options]
   * @returns {Promise<import('./index.js').ChannelEntry[]>}
   */
  async listChannels (options = {}) {
    /** @type {Frame} */
    const msg = { type: 'list_channels' }
    if (typeof options.prefix === 'string') msg.prefix = options.prefix
    const res = await this._request(msg, 'channels_list')
    return res.channels || []
  }

  /**
   * How many tokens are in a channel right now (no listing).
   * @param {string} channelName
   * @returns {Promise<number>}
   */
  async channelCount (channelName) {
    const res = await this._request(
      { type: 'channel_count', channel: channelName },
      'channel_count', 'channel'
    )
    return res.count || 0
  }

  /**
   * Direccionar uno o varios mensajes por **publickey** (con cola offline en
   * el proxy hasta 24h). El destinatario debe haber llamado previamente a
   * `identify` para que el proxy sepa qué token tiene asignado en cada momento.
   *
   * Si el destinatario está conectado, se entrega de inmediato; si no, queda
   * en cola y se entrega cuando se reconecte e identifique. Los WebRTC peers
   * NO se usan para esta ruta (el proxy debe ser el broker).
   *
   * @param {string|string[]} toPubkeys publickey JWK string o array
   * @param {any} payload
   */
  /**
   * Enviar a una o varias pubkeys.
   *
   * `opts.ephemeral` marca el mensaje como de TIEMPO REAL: si el destinatario no
   * está conectado en ese momento, se descarta en vez de guardarse en la cola
   * offline de 24 h. Úsalo para lo que caduca —jugadas de una partida,
   * señalización WebRTC, presencia—: entregar eso mañana no es tarde, es
   * incorrecto (reinicia negociaciones imposibles y muestra movimientos fuera de
   * contexto). NO lo uses para mensajes de chat, que sí quieren esperar.
   *
   * `opts.quiet` hace lo contrario de despertar: el mensaje SE GUARDA en la cola igual,
   * pero el proxio no toca el timbre push del destinatario. Úsalo para lo que puede
   * esperar a que la otra punta abra por su cuenta —un aviso de que algo cambió—. Sin
   * él, cada aviso hace sonar el teléfono, y un timbre que no trae nada que hacer
   * enseña a ignorar el siguiente, que sí lo trae.
   */
  /**
   * Seal a payload towards a peer's encryption key and send it. This is what an app
   * should use for anything that is not meant for the proxy's eyes.
   */
  /**
   * @param {string|string[]} toPubkeys
   * @param {any} payload
   * `id`: el id del MENSAJE, el mismo si se manda otra vez. Va en el aviso del buzón para que quien
   * ya lo tiene no lo vuelva a bajar (`hasMessage`).
   * `ring`: el asunto del timbre ya sellado al teléfono (`{ wrap, envelope }`), que va al lado del sobre.
   * `about`: interno, el mensaje del que habla este (el aviso del buzón lleva la marca de lo que avisa).
   * @param {{ peerEncPub?: string, pilar?: boolean, ephemeral?: boolean, quiet?: boolean, app?: string, id?: string, ring?: object, about?: any }} [options]
   * @returns {Promise<void>}
   */
  async sendSealed (toPubkeys, payload, { peerEncPub, pilar = false, id, ...opts } = {}) {
    // Por un token también se dice cómo timbra: si está muerto, el mensaje acaba en la cola.
    const how = { quiet: opts.quiet, ephemeral: opts.ephemeral, app: opts.app, ring: opts.ring, about: opts.about }
    const list = Array.isArray(toPubkeys) ? toPubkeys : [toPubkeys]
    await this._openLocal(list)
    // LO QUE PASA DE UNA PARTE DEL PROXIO (768 KB) se decide destinatario a destinatario con la
    // escalera (route.decision.js, dueño 2026-12-15): canal directo con quien esté conectado (se
    // averigua saludándolo, `locate`, y se espera un rato a que abra), si no el buzón del perfil, y
    // si no el proxio en partes: en vivo hasta 25 MB por su token, o esperando en la cola hasta
    // 8 MB por su llave. Se resuelve el camino de TODOS antes de mandar nada: mandar a unos y
    // fallar con otros deja a la app sin saber quién lo tiene.
    const m = this._measure(payload)
    if (m.len > (m.bin ? PROXY_PART_BYTES : PROXY_PART_CHARS)) {
      const routes = await Promise.all(list.map(async (pk) => {
        const here = this._directTokenFor(pk, opts.app)
        const pre = decideRoute(this._routeFacts(here, m, 'pubkey', pk))
        if (pre.error === 'NOT_CONNECTED') return pre   // sin proxio no se puede ni preguntar dónde está
        const token = here || await this.locate(pk, { app: opts.app })
        const r = await this._decideRoute(token, m, 'pubkey', pk)
        if (r.error !== 'none') return r
        return { pk, token: r.route === 'mailbox' ? null : token, route: r.route, seen: token }
      }))
      const bad = routes.find((r) => 'error' in r)
      if (bad) throw this._routeError(/** @type {any} */ (bad), m)
      const ok = /** @type {Array<{ pk: string, token: string | null, route: string, seen?: string | null }>} */ (/** @type {unknown} */ (routes))
      // Por su token (canal directo o el proxio en vivo); ya se esperó al directo: no se espera otra vez.
      for (const r of ok) if (r.token) await this.sendSealedTo(r.token, payload, { ...how, peerPubkey: r.pk, peerEncPub, pilar, id, waited: true })
      // Los que van por el buzón comparten UNA subida: a cada uno solo le va el aviso.
      const byMailbox = ok.filter((r) => r.route === 'mailbox')
      if (byMailbox.length) await this._sendViaMailbox(byMailbox.map((r) => r.pk), payload, m, { peerEncPub, pilar, id, ...opts }, 0, Object.fromEntries(byMailbox.map((r) => [r.pk, /** @type {any} */ (r).seen || null])))
      // Los desconectados, a la cola del proxio por su llave, en partes.
      const queued = ok.filter((r) => !r.token && r.route === 'proxy').map((r) => r.pk)
      if (queued.length) await this._sendSealedByPubkey(queued, payload, m, { peerEncPub, pilar, ...opts })
      return
    }
    // EL CAMINO MÁS DIRECTO TAMBIÉN POR PUBKEY (smoke:messenger-ladder, 2026-12-09). Antes todo
    // lo que iba por pubkey salía por el proxio aunque hubiera un canal directo abierto con ese
    // aparato, y nada lo subía de escalón: la terminal y el messenger se hablaban por internet
    // para siempre mientras solo hubiera texto. Ahora: si con esa llave hay UN canal directo
    // abierto y es de la app a la que va, sale por él; si no, sale por el proxio y la conexión
    // mejora por debajo (sin esperar a nada).
    // Cada destinatario por donde diga la escalera; un error de cualquiera para todo antes de mandar.
    /** @type {Array<[string, string]>} */
    const viaDirect = []
    const decided = list.map((pk) => {
      const t = this._directTokenFor(pk, opts.app)
      return { pk, t, r: decideRoute(this._routeFacts(t, m, 'pubkey', pk)) }
    })
    const failed = decided.find((d) => d.r.error !== 'none')
    if (failed) throw this._routeError(failed.r, m)
    for (const { pk, t, r } of decided) {
      if (t && r.route !== 'proxy') viaDirect.push([pk, t])
      else if (r.upgrade) this._upgradeDirect(this._knownTokensOf(pk))
    }
    for (const [pk, t] of viaDirect) await this.sendSealedTo(t, payload, { ...how, peerPubkey: pk, peerEncPub, pilar, id })
    if (viaDirect.length === list.length) return
    if (viaDirect.length) return this.sendSealed(list.filter((pk) => !viaDirect.some(([d]) => d === pk)), payload, { peerEncPub, pilar, id, ...opts })
    // La escalera dijo superpar: por él; si no puede, al proxio.
    const viaSuperpeer = await Promise.all(decided.map((d) => d.r.route === 'superpeer' ? this._sendViaSuperpeer(d.pk, payload, m, { peerEncPub, pilar }) : false))
    const rest = list.filter((_, i) => !viaSuperpeer[i])
    if (rest.length) await this._sendSealedByPubkey(rest, payload, m, { peerEncPub, pilar, ...opts })
  }

  /**
   * Por el proxio, por llave (en vivo si está conectado, si no a la cola), en partes si hace falta.
   * @param {string[]} list @param {any} payload @param {Measured} m
   * @param {{ peerEncPub?: string, pilar?: boolean, ephemeral?: boolean, quiet?: boolean, app?: string, ring?: object, about?: any }} [opts]
   */
  async _sendSealedByPubkey (list, payload, m, { peerEncPub, pilar = false, about, ...opts } = {}) {
    const partSize = m.bin ? PROXY_PART_BYTES : PROXY_PART_CHARS
    const pieces = m.len <= partSize ? [m.bin ? m.whole : payload]
      : m.bin ? splitBinParts(m.whole, partSize) : splitParts(m.whole, partSize)
    if (pieces.length > 1) this._sentParts.keep(/** @type {any} */ (pieces), { bin: m.bin, to: list, pilar, bytes: m.len })
    // Con la llave puesta a mano se respeta tal cual: quien la pasa está diciendo que ya
    // sabe de quién es (se emparejaron), y un sobre vale para todos los destinatarios.
    if (peerEncPub) {
      const sealPiece = await this._sealerFor(m.bin, peerEncPub, list.length === 1 ? list[0] : undefined, pilar)
      const how = { ...opts, ...await this._ringing(about ?? payload, peerEncPub, opts)?.(), keep: true }
      for (const piece of pieces) this._sendByPubkeyRaw(list, await sealPiece(piece), how)
      return
    }
    // Sin ella, se averigua. UNA ENVOLTURA POR DESTINATARIO: cada uno tiene su llave, así
    // que un solo sobre solo lo abriría uno.
    //
    // Y SE RESUELVEN TODAS ANTES DE MANDAR NADA. Enviar a los que se pudo y fallar por el
    // resto deja a la app creyendo que el mensaje salió, con la mitad de la sala sin él y
    // sin forma de saber cuál mitad.
    const keys = await Promise.all(list.map(async (pk) => [pk, await this.encPubOf(pk)]))
    for (const [pk, encPub] of keys) {
      const sealPiece = await this._sealerFor(m.bin, encPub, pk, pilar)
      const how = { ...opts, ...await this._ringing(about ?? payload, encPub, opts)?.(), keep: true }
      for (const piece of pieces) this._sendByPubkeyRaw([pk], await sealPiece(piece), how)
    }
  }

  /**
   * CÓMO TIMBRA ESTE MENSAJE si acaba saliendo por pubkey. `null`: como siempre. Lo que pidió quien
   * llama manda (`quiet`, o un `ring` ya sellado); si no, lo que diga `ringMark` del contenido.
   * Si la marca no se puede sellar, el mensaje sale igual sin ella y se escribe en el registro.
   * @param {any} payload @param {string} encPub
   * @param {{ quiet?: boolean, ephemeral?: boolean, app?: string | null, ring?: object }} o
   * @returns {Ringing | null}
   */
  _ringing (payload, encPub, { quiet, ephemeral, app, ring }) {
    if (quiet) return () => ({ quiet: true })
    if (ring) return () => ({ ring })
    // Lo efímero no se encola ni timbra: no hay a qué ponerle marca.
    if (ephemeral || !this.ringMark) return null
    const failed = (/** @type {unknown} */ e) => { console.warn('[proxy-client] ring mark not sealed, the message goes without it:', codeOf(e) || '', /** @type {Error} */ (e)?.message || e); return {} }
    /** @type {RingMark | null} */
    let mark
    try { mark = this.ringMark(payload, { app: app || null }) } catch (e) { failed(e); return null }
    if (!mark) return null
    if (mark.k === 'none') return () => ({ quiet: true })
    const { k, c, m, t = Date.now() } = mark
    /** @type {Promise<{ ring?: object }> | null} */
    let sealed = null
    return () => (sealed ||= sealRingMark({ k, c, m, t }, /** @type {import('./index.js').SealingBridge} */ (this.sealing), encPub).then((r) => ({ ring: r }), failed))
  }

  /**
   * ABRE EL `sealed` DE UN TIMBRE con lo que tenga este cliente (la identidad de la app o su llave).
   * Sin red. Lanza si no es para mí o no es una marca. `from` es la llave de cifrado de quien la
   * selló: quién es lo dice la libreta (`friends.readRing`), no la marca.
   * @param {string} sealed
   * @returns {Promise<{ mark: Required<RingMark>, from: string }>}
   */
  openRing (sealed) {
    const b = this.sealing
    if (typeof b?.openText !== 'function') return Promise.reject(errorWithCode('openRing: this sealing cannot open a ring mark', 'no-ring-sealing'))
    return openRingMark(sealed, { openValue: b.openValue || openWithKeys(this._pilarKeys()), openText: b.openText })
  }

  /**
   * Sellar y mandar POR TOKEN, que es como hablan entre sí los de una sala (y lo único
   * que puede subir a WebRTC, §transporte: el camino más directo).
   *
   * `peerPubkey` no es un adorno: el token es una dirección del proxio y no dice de quién
   * es. Quien puede afirmar «este token es de esta identidad» es la app —lo sabe por el
   * canal, por el saludo de la sala o por la invitación—, así que lo dice ella y aquí se
   * sella a esa identidad. Sin ese dato no hay a quién sellarle y no se manda nada.
   *
   * @param {string|string[]} toTokens
   * @param {any} payload
   * @param {{ peerPubkey?:string, peerEncPub?:string, pilar?:boolean, id?:string, quiet?:boolean, ephemeral?:boolean, app?:string, ring?:object, about?:any, waited?:boolean, noStores?:boolean }} [opts]  `id`, `quiet`, `app`, `ring`: como en `sendSealed`, para cuando el token murió y sale por la pubkey; `waited`: interno, ya se esperó al canal directo; `noStores`: interno, ni túnel ni buzón (ya fallaron)
   */
  async sendSealedTo (toTokens, payload, { peerPubkey, peerEncPub, pilar = false, id, waited = false, noStores = false, ...how } = {}) {
    const tokens = Array.isArray(toTokens) ? toTokens : [toTokens]
    if (!peerEncPub) {
      // Si la app no lo dice, lo dice el SALUDO: `helloTo` dejó apuntado de quién es
      // cada token. Con más de uno no se adivina —cada identidad tiene su llave y un
      // solo sobre solo lo abriría una—, así que ahí se exige decirlo.
      if (!peerPubkey && tokens.length === 1) peerPubkey = this.pubkeyOfToken(tokens[0]) || undefined
      if (!peerPubkey) {
        throw errorWithCode(
          'sendSealedTo: nobody has said whose this token is — greet it (helloTo) or pass peerPubkey',
          'no-peer-identity')
      }
      peerEncPub = await this.encPubOf(peerPubkey)
    }
    if (!peerPubkey && tokens.length === 1) peerPubkey = this.pubkeyOfToken(tokens[0]) || undefined
    // Por token los dos están conectados y NO HAY TOPE (parts.js): lo que no cabe en un
    // mensaje del camino que toca sale en partes. El tamaño de parte lo decide el camino
    // de ahora: el canal directo admite mucho menos por mensaje que el proxio.
    const m = this._measure(payload)
    if (tokens.length === 1 && peerPubkey) return this._sendSealedToOne(tokens[0], payload, m, peerPubkey, peerEncPub, pilar, id, waited, noStores, how)
    let direct = tokens.length === 1 && !!this._directFor(tokens[0])
    let size = m.bin ? (direct ? DIRECT_PART_BYTES : PROXY_PART_BYTES) : (direct ? DIRECT_PART_CHARS : PROXY_PART_CHARS)
    const relayMax = m.bin ? RELAY_MAX_BYTES : RELAY_MAX_CHARS
    const queueMax = m.bin ? QUEUE_MAX_BYTES : QUEUE_MAX_CHARS
    // Por token decide lo que dijo ESA conexión: lo recordado de la identidad puede ser de una
    // versión que ya se actualizó.
    const sealPiece = await this._sealerFor(m.bin, peerEncPub, peerPubkey, pilar)
    if (m.len <= size) {
      const envelope = await sealPiece(m.bin ? m.whole : payload)
      if (tokens.length === 1 && peerPubkey) { this._sendToTokenOrQueue(tokens[0], envelope, peerPubkey); return }
      // Por `send`, no por `_sendRaw`: así sigue prefiriendo el canal directo si lo hay.
      this.send(tokens, envelope)
      return
    }
    // Por el proxio en vivo hay tope (parts.js, 25 MB): lo que pasa de ahí espera al canal
    // directo o va al buzón del perfil. Si no hay ninguno, el error claro (§5).
    if (!direct && m.len > relayMax) {
      if (tokens.length === 1 && await this._waitDirect(tokens[0])) {
        direct = true
        size = m.bin ? DIRECT_PART_BYTES : DIRECT_PART_CHARS
      } else if (tokens.length === 1 && peerPubkey && typeof this._transport?.mailbox === 'function') {
        await this._sendViaMailbox([peerPubkey], payload, m, { peerEncPub, pilar, id }, 0, { [peerPubkey]: tokens[0] })
        return
      } else {
        throw needsDirectOrConfig(m.len, m.bin)
      }
    }
    // Si el token muere a mitad, lo que quede se iría a la cola por pubkey; solo se permite
    // si el mensaje entero cabe ahí. Si no, se dice (`too-big-for-queue`), no se deja.
    const queueFallback = m.len <= queueMax
    // Y si el canal directo se cae a mitad, el resto va por el proxio en vivo solo si el
    // mensaje entero cabe por ahí; si no, se para y se dice (`direct-lost`).
    const relayFallback = m.len <= relayMax
    const split = m.bin ? splitBinParts(m.whole, size) : splitParts(m.whole, size)
    if (peerPubkey) this._sentParts.keep(split, { bin: m.bin, to: [peerPubkey], pilar, bytes: m.len })
    for (const piece of split) {
      const envelope = await sealPiece(piece)
      if (tokens.length === 1 && peerPubkey) await this._sendPiece(tokens[0], envelope, peerPubkey, queueFallback, relayFallback)
      else this.send(tokens, envelope)
    }
  }

  /**
   * Sellar y mandar a UN token cuyo dueño se conoce, por el camino que decide la escalera
   * (route.decision.js). Lo que la escalera dice es lo que se hace: aquí solo se ejecuta.
   * @param {string} token @param {any} payload @param {Measured} m @param {string} peerPubkey @param {string} peerEncPub @param {boolean} pilar @param {string} [id] @param {boolean} [waited] @param {boolean} [noStores]
   * @param {{ quiet?: boolean, ephemeral?: boolean, app?: string, ring?: object, about?: any }} [how]
   */
  async _sendSealedToOne (token, payload, m, peerPubkey, peerEncPub, pilar, id, waited = false, noStores = false, { about, ...how } = {}) {
    if (this._local?.available && !this._local.isOpen(token)) await this._openLocal([peerPubkey])
    const r = await this._decideRoute(token, m, 'token', peerPubkey, waited, noStores)
    if (r.error !== 'none') throw this._routeError(r, m)
    // A LA MISMA APP y timbrando igual, también si acaba en la cola: el acuse que caía de un token
    // muerto perdía el `quiet` y hacía sonar el teléfono sin nada que enseñar.
    const app = how.app || this._tokenApps.get(token) || undefined
    if (r.route === 'mailbox') { await this._sendViaMailbox([peerPubkey], payload, m, { ...how, ...(app ? { app } : {}), peerEncPub, pilar, id }, 0, { [peerPubkey]: token }); return }
    const sealPiece = await this._sealerFor(m.bin, peerEncPub, peerPubkey, pilar)
    const ringing = this._ringing(about ?? payload, peerEncPub, { ...how, app })
    // Entero: por el canal abierto, o por el proxio subiendo de escalón por debajo.
    if (!r.parts) { this._sendToTokenOrQueue(token, await sealPiece(m.bin ? m.whole : payload), peerPubkey, { app, ringing }); return }
    // En partes, por el canal directo o por el proxio en vivo. Si el token muere a mitad, lo que
    // quede iría a la cola por pubkey solo si el mensaje entero cabe ahí; si el canal directo se
    // cae, lo que dice `ifChannelDrops`.
    const viaProxy = r.route === 'proxy'
    const size = viaProxy ? (m.bin ? PROXY_PART_BYTES : PROXY_PART_CHARS) : (m.bin ? DIRECT_PART_BYTES : DIRECT_PART_CHARS)
    const queueFallback = m.len <= (m.bin ? QUEUE_MAX_BYTES : QUEUE_MAX_CHARS)
    const relayFallback = viaProxy || r.ifChannelDrops === 'proxy'
    const split = m.bin ? splitBinParts(m.whole, size) : splitParts(m.whole, size)
    this._sentParts.keep(split, { bin: m.bin, to: [peerPubkey], pilar, bytes: m.len })
    for (const piece of split) {
      await this._sendPiece(token, await sealPiece(piece), peerPubkey, queueFallback, relayFallback, { app, ringing })
    }
  }

  /**
   * Lo que sabe este cliente de un destinatario, en la forma que lee la escalera.
   * `where` no lo sabe el cliente (null): la escalera no lo mira, y la tabla lo enseña así.
   * @param {string | null} token @param {Measured} m @param {'token' | 'pubkey'} addressing @param {string} [pubkey]
   * @returns {import('./route.decision.js').RouteSituation}
   */
  _routeFacts (token, m, addressing, pubkey, noStores = false) {
    // El mejor canal abierto lo dice `_directFor` (una sola fuente): basta con saber cuál es.
    const d = token ? this._directFor(token) : null
    const socket = !!d && d === this._local
    const ble = !!d && d === this._ble
    const turn = !!d && !ble && !socket && this._rtc?.peers?.get(/** @type {string} */ (token))?.route === 'turn'
    return {
      addressing, size: sizeClass(m),
      proxyConnected: this._proxyOpen(),
      localAvailable: !!this._local?.available, rtcAvailable: !!this._rtc, bleAvailable: !!this._ble?.available,
      turnConfigured: !!this._transport?.ice,
      // El escalón de los almacenes: el túnel del agente y el buzón del perfil (`_sendViaMailbox`).
      mailbox: !noStores && (typeof this._transport?.mailbox === 'function' || typeof this._transport?.tunnel === 'function'),
      channel: bestChannel({ socket, rtcChannel: d && !ble && !socket ? (turn ? 'turn' : 'direct') : 'none', ble }),
      peerOnline: !!token,
      directArrives: false,
      superpeer: !!pubkey && this._superpeerToken(pubkey) != null,
    }
  }

  /** El token de un superpar con canal directo abierto que me sirve para llegar a `pk` (no él mismo). @param {string} pk */
  _superpeerToken (pk) {
    if (!this._superpeers.size || !this._identifyArgs) return null
    if ([...this._superpeers].some((sp) => samePubkey(sp, pk))) return null
    return [...this._superpeers].map((sp) => this._directTokenFor(sp, undefined)).find((t) => t && this._directFor(t)) || null
  }

  /**
   * El error que decidió la escalera, con el mismo texto y código de siempre.
   * @param {import('./route.decision.js').RouteOutcome} r @param {Measured} m
   */
  _routeError (r, m) {
    switch (r.error) {
      case 'needs-direct-or-config': return needsDirectOrConfig(m.len, m.bin)
      case 'NOT_CONNECTED': return errorWithCode('WebSocket not connected', 'NOT_CONNECTED')
      default: return errorWithCode(`transport.route: unknown error ${r.error}`, 'route-unknown')
    }
  }

  /**
   * La escalera, con la espera al canal directo cuando ella la pide (`waited`: ya se esperó).
   * @param {string | null} token @param {Measured} m @param {'token' | 'pubkey'} addressing @param {string} [pubkey] @param {boolean} [waited] @param {boolean} [noStores]
   */
  async _decideRoute (token, m, addressing, pubkey, waited = false, noStores = false) {
    const r = decideRoute(this._routeFacts(token, m, addressing, pubkey, noStores))
    if (!r.waitsDirect || !token || waited) return r
    // Después de esperar, lo que cuenta es lo que hay abierto ahora.
    await this._waitDirect(token)
    return decideRoute(this._routeFacts(token, m, addressing, pubkey, noStores))
  }

  /**
   * POR DÓNDE LE LLEGA AHORA un mensaje a este token: `socket` (la otra punta en esta
   * máquina), `direct` (WebRTC sin nadie en medio), `turn` (WebRTC por el relevo, que no puede
   * leer lo que pasa), `proxy` (en vivo por el proxio) u `offline` (no hay conexión: por
   * pubkey quedaría esperando en el proxio). Cada camino tiene su tope (parts.js), y para eso
   * existe esto: que la app lo enseñe antes de que el usuario intente algo que no cabe.
   * `webrtc` es un canal directo abierto del que todavía no se sabe si va por TURN.
   * @param {string|null} token
   * @returns {Promise<'socket'|'direct'|'turn'|'webrtc'|'bluetooth'|'proxy'|'offline'>}
   */
  async routeTo (token) {
    if (!this._connected) return 'offline'
    if (!token) return 'offline'
    const d = this._directFor(token)
    if (d && d === this._local) return 'socket'
    if (d && d === this._ble) return 'bluetooth'
    if (d) {
      const rtc = /** @type {WebRTCManager} */ (this._rtc)
      const peer = /** @type {import('./webrtc.js').PeerState} */ (rtc.peers.get(token))
      try { return (await rtc.probeRoute(peer)) || 'webrtc' } catch (_) { return 'webrtc' }
    }
    return 'proxy'
  }

  /**
   * POR DÓNDE LE LLEGA AHORA un mensaje mandado a esta LLAVE (`sendSealed`): el mejor camino de
   * los tokens que se conocen de ella. Sin ninguno, `proxy`: por pubkey el proxio lo entrega en
   * vivo o lo guarda en su cola. Para enseñarlo en un chat con alguien a quien se escribe por llave
   * (los aparatos de tu cuenta, en el messenger).
   * @param {string} pubkey
   * @returns {Promise<'socket'|'direct'|'turn'|'webrtc'|'bluetooth'|'proxy'|'offline'>}
   */
  async routeToPubkey (pubkey) {
    if (!this._connected) return 'offline'
    /** @type {Array<'socket'|'direct'|'turn'|'webrtc'|'bluetooth'|'proxy'|'offline'>} */
    const order = ['socket', 'direct', 'bluetooth', 'webrtc', 'turn', 'proxy', 'offline']
    let best = /** @type {'proxy'} */ ('proxy')
    for (const [t, pk] of this._tokenPubkeys) {
      if (!samePubkey(pk, pubkey)) continue
      const r = await this.routeTo(t)
      if (order.indexOf(r) < order.indexOf(best)) best = /** @type {any} */ (r)
    }
    return best
  }

  /**
   * Una parte por token: por el canal directo esperando a que vacíe su búfer (sin eso, un
   * archivo grande lo desborda y el navegador cierra el canal), o por el proxio en vivo con
   * una pausa corta entre partes, para no chocar con su límite de mensajes por segundo.
   *
   * @param {string} token
   * @param {string | Uint8Array} envelope
   * @param {string} peerPubkey
   * @param {boolean} queueFallback
   * @param {boolean} [relayFallback]
   * @param {{ app?: string, ringing?: Ringing | null }} [how]
   */
  async _sendPiece (token, envelope, peerPubkey, queueFallback, relayFallback = true, how = {}) {
    const d = this._directFor(token)
    if (d && await d.sendDirect(token, this._wire(envelope))) return
    if (!relayFallback) {
      throw errorWithCode('the direct channel closed in the middle of a message too big for the proxy', 'direct-lost')
    }
    this._sendToTokenOrQueue(token, envelope, peerPubkey, { ...how, queueFallback, skipDirect: true })
    await new Promise((r) => setTimeout(r, 20))
  }

  /**
   * Mandar POR TOKEN algo que la app YA CIFRÓ por su cuenta (un canal de sesión propio,
   * como el de `@dotrino/remote-agent`), con la misma red que `sendSealedTo`: sube al
   * canal directo si lo hay, y si el token murió el mismo mensaje sale por `peerPubkey`
   * y se avisa con `token_gone`.
   *
   * Existe porque `sendByPubkey` NUNCA sube de escalón —la cola es del proxio— y `send`
   * a secas pierde en silencio lo que va a un token que ya no existe. Con `requireSealed`
   * se niega igual que los demás: esto no abre una puerta para ir en claro.
   *
   * @param {string} token
   * @param {any} payload
   * @param {{ peerPubkey:string, app?:string }} opts  `app`: a qué app va si sale por la pubkey
   */
  sendToOrQueue (token, payload, { peerPubkey, app } = /** @type {any} */ ({})) {
    if (!token || !peerPubkey) {
      throw errorWithCode('sendToOrQueue: needs the token and whose it is (peerPubkey)', 'no-peer-identity')
    }
    if (!this._queueBehindParts([token], payload, peerPubkey).length) return
    this._sendToTokenOrQueue(token, payload, peerPubkey, { app })
  }

  /**
   * TROCEAR LO QUE LA APP YA CIFRÓ, solo hacia quien sepa rearmarlo (0.49.0).
   *
   * Por cada token: si el mensaje no cabe en un mensaje de su camino y la otra punta dijo `parts`
   * en su saludo, sale en partes; si ya hay partes saliendo hacia ese token, este mensaje se pone
   * detrás, también uno pequeño, para que llegue en el orden en que se mandó. Devuelve los tokens
   * que no tienen nada de eso, que se mandan como siempre.
   *
   * Quien NO dijo `parts` (no ha saludado, o es de antes: las apps nativas todavía) recibe el
   * mensaje entero, como antes de esto. No es un repliegue: es lo que esa punta entiende.
   *
   * @param {string[]} tokens
   * @param {any} payload
   * @param {string} [peerPubkey]  de quién es (si es uno solo); si no, lo que dijo su saludo
   * @returns {string[]}
   */
  _queueBehindParts (tokens, payload, peerPubkey) {
    /** @type {string[]} */
    const now = []
    /** @type {Measured | null} */
    let m = null
    for (const t of tokens) {
      const busy = this._outChains.has(t)
      let pieces = null
      if (!this.requireSealed && this.speaks(t, 'parts') === true) {
        m ||= this._measure(payload)
        const size = this._directFor(t) ? DIRECT_PART_CHARS : PROXY_PART_CHARS
        if (!m.bin && m.len > size) pieces = { list: splitParts(/** @type {string} */ (m.whole), size), len: m.len }
      }
      if (!pieces && !busy) { now.push(t); continue }
      const pk = peerPubkey || this.pubkeyOfToken(t) || undefined
      const job = pieces
        ? async () => {
          if (!this._directFor(t) && pieces.len > RELAY_MAX_CHARS && !(await this._waitDirect(t))) {
            throw needsDirectOrConfig(pieces.len, false)
          }
          for (const piece of pieces.list) {
            if (pk) await this._sendPiece(t, this._wire(piece), pk, pieces.len <= QUEUE_MAX_CHARS, pieces.len <= RELAY_MAX_CHARS)
            else { const d = this._directFor(t); if (!(d && await d.sendDirect(t, this._wire(piece)))) this._sendRaw({ to: [t], message: this._wire(piece) }) }
          }
        }
        : async () => { if (pk) this._sendToTokenOrQueue(t, payload, pk); else this._sendNow([t], payload) }
      this._chainOut(t, job)
    }
    return now
  }

  /**
   * Una cola por token: lo que va a ese token sale en orden. Un fallo se dice por `error`
   * (`send` no devuelve nada que se pueda esperar), con su `code`.
   * @param {string} token
   * @param {() => Promise<void>} job
   */
  _chainOut (token, job) {
    const prev = this._outChains.get(token) || Promise.resolve()
    const next = prev.then(job).catch((e) => {
      this._emit('error', { type: 'client', error: /** @type {{ message?: string }} */ (e).message, code: codeOf(e) || 'send-failed', token })
    })
    this._outChains.set(token, next)
    next.then(() => { if (this._outChains.get(token) === next) this._outChains.delete(token) })
  }

  /**
   * UN TOKEN MUERTO NO SE TRAGA EL MENSAJE. Un token es una conexión, y cuando la otra punta
   * reinicia la app su token deja de existir; la app que lo tenía apuntado sigue mandando ahí
   * y el proxio contesta `message_sent` con ese token en `failed` (solo contesta si algo
   * falla). Antes nadie escuchaba esa respuesta: el mensaje se daba por enviado y se perdía.
   *
   * Si sabemos de quién es el token, el MISMO sobre —ya va sellado a esa identidad— sale por
   * su pubkey: la cola de 24 h del proxio, que además timbra su teléfono. Y se avisa con
   * `token_gone` para que la app deje de usar ese token. No bloquea a nadie: se manda ya y
   * el arreglo, si hace falta, llega detrás.
   *
   * @param {string} token
   * @param {any} envelope
   * @param {string} peerPubkey
   * @param {{ queueFallback?: boolean, skipDirect?: boolean, app?: string | null, ringing?: Ringing | null }} [opts]  `app`: a
   *   qué app va si sale por la pubkey; sin ella, la que dijo el saludo de ese token. `ringing`: cómo timbra
   */
  _sendToTokenOrQueue (token, envelope, peerPubkey, { queueFallback = true, skipDirect = false, app = null, ringing = null } = {}) {
    if (this.requireSealed && !this._isSealed(envelope)) {
      throw errorWithCode('requireSealed: refusing to send a directed message in the clear — use sendSealedTo()', 'unsealed')
    }
    const messageStr = this._wire(envelope)
    if (!skipDirect && this._tryDirect(token, messageStr)) return
    const id = `msg_${this._nextId++}`
    const timer = setTimeout(() => this._tokenWatch.delete(id), 15000)
    timer.unref?.()
    this._tokenWatch.set(id, { token, envelope, peerPubkey, timer, queueFallback, app: checkApp(app) || this._tokenApps.get(token) || null, ringing })
    try {
      this._sendRaw({ to: [token], message: messageStr, id })
    } catch (e) {
      clearTimeout(timer)
      this._tokenWatch.delete(id)
      throw e
    }
    this._upgradeDirect([token])
  }

  /**
   * `message_sent` con fallos: lo que iba a un token que ya no existe sale por pubkey.
   * @param {Frame} data
   */
  _tokenFailed (data) {
    const w = data.id && this._tokenWatch.get(data.id)
    if (!w) return
    clearTimeout(w.timer)
    this._tokenWatch.delete(data.id)
    if (!Array.isArray(data.failed) || !data.failed.includes(w.token)) return
    this._emit('token_gone', w.token, w.peerPubkey)
    // Una parte de un mensaje que no cabe en la cola no se deja en el proxio (parts.js).
    if (!w.queueFallback) {
      this._emit('error', { type: 'client', error: 'the peer left in the middle of a message too big to wait in the proxy', code: 'too-big-for-queue', peerPubkey: w.peerPubkey })
      return
    }
    // A LA MISMA APP: por pubkey, sin app el proxio no timbra a ninguna (proxio ≥ 1.14.0).
    // Y TIMBRANDO COMO IBA A TIMBRAR: un acuse sigue callado y un DM lleva su marca.
    const send = (/** @type {{ quiet?: true, ring?: object }} */ how = {}) => {
      try { this._sendByPubkeyRaw([w.peerPubkey], w.envelope, { ...(w.app ? { app: w.app } : {}), ...how, keep: true }) } catch (e) { this._emit('error', { type: 'client', error: /** @type {{ message?: string }} */ (e).message, code: codeOf(e) }) }
    }
    const how = w.ringing?.()
    if (how instanceof Promise) how.then(send); else send(how)
  }

  // ---------- el saludo: de quién es este token ----------

  /**
   * SALUDAR: decirle a uno o varios tokens quién soy.
   *
   * Un token es una dirección del proxio y no dice de quién es, así que sin esto no hay
   * a quién sellarle: una sala de desconocidos se queda muda o —lo que pasaba— hablando
   * en claro. El saludo lleva SOLO mi llave pública, la misma que el proxio ya tiene
   * atada a esta conexión desde `identify`, y lo que este cliente entiende (`SPEAKS`, que es
   * lo mismo para todos los de esta versión); no hay nada del usuario dentro y por eso no
   * necesita sobre.
   *
   * Quien lo recibe contesta el suyo una vez, así que basta con que salude UNA de las
   * dos puntas y la app no tiene que coreografiar nada.
   *
   * **No autentica, y no hace falta que lo haga.** Mentir sobre la propia identidad solo
   * consigue que te sellen a una llave que no puedes abrir: el embustero se queda sin
   * leer, y nadie se queda suplantado. Quién firma de verdad lo dice el reto de la app,
   * o el `from_publickey` que pone el proxio cuando se enruta por pubkey.
   *
   * @param {string | string[]} to
   */
  helloTo (to) {
    if (!this.myPublickey) {
      throw errorWithCode('helloTo: identify first — a greeting with no identity says nothing', 'not-identified')
    }
    const tokens = Array.isArray(to) ? to : [to]
    for (const t of tokens) {
      if (!t || t === this.token) continue
      this._helloSent.add(t)
      this._proxySendOne(t, { t: HELLO_TAG, publickey: this.myPublickey, speaks: SPEAKS, app: this.app, ...this._signals.hello() })
    }
  }

  /** Saluda y pide el saludo de vuelta aunque ya nos hubiera saludado. @param {string} token */
  _askHello (token) {
    this._proxySendOne(token, { t: HELLO_TAG, publickey: this.myPublickey, speaks: SPEAKS, app: this.app, ask: true, ...this._signals.hello() })
  }

  /**
   * DÓNDE ESTÁ AHORA esta identidad: el token de una conexión suya que esté en línea, o `null`.
   * La saluda POR PUBKEY y sin cola (`ephemeral`: si no está conectada, no hay nada que
   * guardarle), y quien la recibe contesta su saludo desde su token (`_onHello`), aunque ya nos
   * hubiera saludado antes (`ask`; lo entienden proxy-client ≥ 0.50.0 y dotrino-native ≥ 0.52.3:
   * uno anterior que ya saludó no contesta, y entonces esto da `null`). Con `app`,
   * solo la conexión de esa app. Es lo que deja mandar por token —en vivo, sin el tope de la
   * cola— a quien solo se conoce por su llave.
   * @param {string} pubkey
   * @param {{ app?: string, timeoutMs?: number }} [opts]
   * @returns {Promise<string | null>}
   */
  async locate (pubkey, { app, timeoutMs = 6000 } = {}) {
    if (!this.myPublickey) {
      throw errorWithCode('locate: identify first — a greeting with no identity says nothing', 'not-identified')
    }
    return new Promise(/** @param {(t: string | null) => void} resolve */ (resolve) => {
      /** @param {string | null} t */
      const done = (t) => { off(); clearTimeout(timer); resolve(t) }
      const off = this.on('peer_identity', (/** @type {string} */ t, /** @type {string} */ pk) => { if (samePubkey(pk, pubkey)) done(t) })
      const timer = setTimeout(() => done(null), timeoutMs)
      this._sendByPubkeyRaw([pubkey], { t: HELLO_TAG, publickey: this.myPublickey, speaks: SPEAKS, app: this.app, ask: true, ...this._signals.hello() }, { ephemeral: true, app })
    })
  }

  /**
   * De quién es este token, si alguien lo ha dicho. `null` es «todavía no lo sé».
   * @param {string} token
   * @returns {string | null}
   */
  pubkeyOfToken (token) {
    return this._tokenPubkeys.get(token) || null
  }

  /**
   * DE QUIÉN ES ESTE TOKEN, preguntándolo si hace falta: canjear un código da la dirección pero
   * no dice de quién es, y sin eso no hay a quién sellarle. Saluda (`helloTo`) y espera el
   * `peer_identity` de vuelta. No autentica, y no hace falta: lo que se le mande va sellado a la
   * llave que ESA identidad anunció firmada. Espera a estar identificado, porque un saludo sin
   * identidad no dice nada.
   * @param {string} token
   * @param {number} [timeoutMs]
   * @returns {Promise<string|null>} la pubkey, o null si no contestó en `timeoutMs`
   */
  async whoIs (token, timeoutMs = 10000) {
    const known = this.pubkeyOfToken(token)
    if (known) return known
    const t0 = Date.now()
    while (!this.myPublickey && Date.now() - t0 < timeoutMs) await new Promise((r) => setTimeout(r, 150))
    if (!this.myPublickey) return null
    return new Promise(/** @param {(pk: string | null) => void} resolve */ (resolve) => {
      /** @param {string | null} pk */
      const done = (pk) => { off(); clearTimeout(timer); resolve(pk) }
      const off = this.on('peer_identity', (/** @type {string} */ t, /** @type {string} */ pk) => { if (t === token) done(pk) })
      const timer = setTimeout(() => done(null), Math.max(1000, timeoutMs - (Date.now() - t0)))
      try { this.helloTo(token) } catch (_) { done(null) }
    })
  }

  /**
   * PREGUNTAR CERRADO A QUIEN SOLO SE CONOCE POR SU TOKEN (0.85.0): el testigo de un canal, el nodo
   * de alguien. Averigua de quién es, sella la pregunta a la llave que esa identidad anunció y pide la
   * respuesta sellada a una llave de un solo uso, que va dentro (`rek`). Quien contesta la usa así:
   * `sendSealedTo(from, answer, { peerEncPub: msg.rek, pilar: true })`.
   *
   * Lanza `no-peer-identity` si esa conexión no dice quién es, `no-encpub` si no anunció llave y
   * `timeout` si no contesta. En claro no pregunta nunca.
   * @param {string} token
   * @param {object} question
   * @param {{ isReply: (payload: any) => boolean, timeoutMs?: number }} opts
   * @returns {Promise<any>} la respuesta, ya abierta
   */
  async askSealed (token, question, { isReply, timeoutMs = 8000 }) {
    const peerPubkey = await this.whoIs(token, timeoutMs)
    if (!peerPubkey) throw errorWithCode('askSealed: that connection did not say whose it is', 'no-peer-identity')
    const peerEncPub = await this.encPubOf(peerPubkey)
    const reply = await makeEncKeypair()
    const forget = this.openWith(reply.privateKey)
    /** @type {() => void} */
    let stop = () => {}
    try {
      const answered = new Promise((resolve, reject) => {
        const off = this.on('message', (/** @type {string} */ _from, /** @type {any} */ p, /** @type {any} */ meta) => { if (meta?.sealed && isReply(p)) resolve(p) })
        const timer = setTimeout(() => reject(errorWithCode('askSealed: no answer', 'timeout')), timeoutMs)
        stop = () => { off(); clearTimeout(timer) }
      })
      answered.catch(() => {})   // si no salió, se dice eso y no «no contestó»
      await this.sendSealedTo(token, { ...question, rek: reply.encPub }, { peerPubkey, peerEncPub, pilar: true, quiet: true })
      return await answered
    } finally { stop(); forget() }
  }

  /**
   * Olvidar un token (se fue, o se quiere volver a preguntar). Sin argumento, todos.
   * @param {string | null} [token]
   */
  forgetToken (token) {
    if (token == null) { this._tokenPubkeys.clear(); this._helloSent.clear(); this._tokenSpeaks.clear(); this._tokenApps.clear(); this._appAsked.clear(); this._signals.forget(); return }
    this._tokenPubkeys.delete(token)
    this._helloSent.delete(token)
    this._tokenSpeaks.delete(token)
    this._tokenApps.delete(token)
    this._appAsked.delete(token)
    this._signals.forget(token)
  }

  /**
   * ¿Entiende esto la otra punta? `true` o `false` si lo dijo en su saludo, y `null` si
   * todavía no ha saludado (no se sabe). Acepta un token o una pubkey.
   * @param {string} who
   * @param {string} [feature]
   * @returns {boolean|null}
   */
  speaks (who, feature = 'binary') {
    let set = this._tokenSpeaks.get(who) || this._pubkeySpeaks.get(who)
    if (!set) {
      for (const [pk, s] of this._pubkeySpeaks) if (samePubkey(pk, who)) { set = s; break }
    }
    return set ? set.has(feature) : null
  }

  /** @param {string} from @param {Frame} msg */
  _onHello (from, msg) {
    if (typeof msg.publickey !== 'string' || !msg.publickey) return
    const antes = this._tokenPubkeys.get(from)
    // UN TOKEN NO CAMBIA DE DUEÑO: la conexión ES la identidad, y el proxio no recicla
    // tokens. Un segundo saludo con otra identidad es un intento de que le sellemos a
    // otro; manda el primero y esto se dice en voz alta en vez de pisarlo.
    if (antes && !samePubkey(antes, msg.publickey)) {
      this._emit('error', { type: 'hello_conflict', from, code: 'hello-conflict' })
      return
    }
    this._tokenPubkeys.set(from, msg.publickey)
    this._signals.note(from, msg.sk)
    if ('app' in msg) this._tokenApps.set(from, typeof msg.app === 'string' && APP_RE.test(msg.app) ? msg.app : null)
    const speaks = new Set(Array.isArray(msg.speaks) ? msg.speaks.filter((/** @type {unknown} */ x) => typeof x === 'string').slice(0, 32) : [])
    this._tokenSpeaks.set(from, speaks)
    this._pubkeySpeaks.set(msg.publickey, speaks)
    // Contestar UNA vez: el saludo queda simétrico sin rebotar para siempre. Salvo que lo pida
    // (`ask`, de `locate`): quien busca dónde estoy necesita la respuesta aunque ya lo hubiera
    // saludado. La respuesta va sin `ask`, así que tampoco rebota.
    if ((!this._helloSent.has(from) || msg.ask === true) && this.myPublickey) this.helloTo(from)
    this._emit('peer_identity', from, msg.publickey)
  }

  /**
   * Sella con lo que haya: la bóveda de la app (`sealing`) o las primitivas del pilar.
   * `pilar`: con el sobre del pilar aunque haya `sealing` (lo abre quien tenga la privada de
   * `peerEncPub`, sin pasar por ninguna bóveda).
   *
   * @param {any} payload
   * @param {string | undefined} peerEncPub
   * @param {string | undefined} peerPubkey
   * @param {boolean} [pilar]
   * @returns {Promise<any>}
   */
  async _seal (payload, peerEncPub, peerPubkey, pilar = false) {
    if (!peerEncPub) throw errorWithCode('seal: missing peerEncPub', 'unsealed')
    return this.sealing && !pilar
      ? this.sealing.seal(payload, peerEncPub, { publickey: peerPubkey })
      : seal(payload, peerEncPub)
  }

  /**
   * ¿Este sobre es de la bóveda de la app (`sealing`)? Si no, es el del pilar.
   * @param {any} env
   * @returns {boolean}
   */
  _bySealing (env) { return !!this.sealing && this.sealing.isSealed(env) }

  /**
   * Abre un sobre con quien toca: la bóveda de la app o la llave del pilar.
   * @param {any} env
   * @param {MessageMeta} [meta]
   * @returns {Promise<any>}
   */
  _openEnvelope (env, meta) {
    if (this._bySealing(env)) return /** @type {import('./index.js').SealingBridge} */ (this.sealing).open(env, meta)
    return this._openWithMine(env)
  }

  /** Las privadas con las que se abre un sobre del pilar: la anunciada y las de `openWith`. */
  _pilarKeys () { return [...(this.myEncPrivateKey ? [this.myEncPrivateKey] : []), ...this._openKeys] }

  /** @param {any} env @returns {Promise<any>} */
  async _openWithMine (env) {
    const keys = this._pilarKeys()
    if (!keys.length) throw errorWithCode('no encryption key to open a pilar envelope', 'unsealed')
    /** @type {unknown} */
    let last
    for (const k of keys) { try { return await open(env, k) } catch (e) { last = e } }
    throw last
  }

  /**
   * Abre también lo sellado a `key` (no se anuncia: quien la conoce es a quien se le dio).
   * @param {CryptoKey} key
   * @returns {() => void}  deja de usarla
   */
  openWith (key) {
    this._openKeys.add(key)
    return () => { this._openKeys.delete(key) }
  }

  /** El «es mío» de este nodo (lo pide quien se apoya en él). @param {any} claim */
  setNodeClaim (claim) {
    this._nodeClaim = claim || null
    // Que el proxio se entere en el próximo tic: se vuelve a anunciar con la firma nueva.
    this._nodesPublishedAs = null
  }

  /**
   * EL NODO LE DICE AL PROXIO DE QUIÉN ES (`node-claim`, websocket-proxy ≥ 1.17.0): mientras esta
   * conexión siga abierta, la cuenta que lo firmó colabora con la red y el proxio no le aplica el
   * límite de quien no colabora (fase 4, `docs/nodo-dotrino.md`). Un proxio anterior no lo sabe
   * hacer: no se le pide. Un rechazo se avisa con su código.
   */
  async _presentNodeClaim () {
    if (!this._nodeClaim || !Array.isArray(this.caps) || !this.caps.includes('node-claim')) return
    try { await this._request({ type: 'node-claim', claim: this._nodeClaim }, 'node-claim') } catch (e) {
      this._emit('error', { type: 'superpeer', code: codeOf(e) || 'node-claim-failed', error: e })
    }
  }

  /** Las llaves de los superpares en los que me apoyo. @param {string[]} list */
  setSuperpeers (list) {
    this._superpeers = new Set(Array.isArray(list) ? list.filter((x) => typeof x === 'string' && x) : [])
    this._findNodes = false   // una lista a mano manda sobre la búsqueda
    this._keepSuperpeersSoon()
  }

  /**
   * EL CANAL CON EL SUPERPAR SE TIENE ABIERTO: sin él no sirve de nada. Cada 30 s, a cada superpar
   * sin canal directo se le busca por el proxio (`locate`) y se le abre, por debajo y sin bloquear.
   */
  _keepSuperpeersSoon () {
    if (this._superpeerTimer || (!this._superpeers.size && !this._findNodes && !this._isSuperpeer)) return
    let n = 0
    const tick = async () => {
      if (this._closed) return
      if (!this._superpeers.size && !this._findNodes && !this._isSuperpeer) { if (this._superpeerTimer) clearInterval(this._superpeerTimer); this._superpeerTimer = null; return }
      if (!this.myPublickey || !this._proxyOpen()) return
      // Un nodo se apunta en el canal de nodos (los canales caducan a los 20 min: cada 5 min, y al
      // reconectar porque el token cambia).
      if (this._isSuperpeer) {
        if (n % 10 === 0 || this._nodesPublishedAs !== this.token) {
          this._nodesPublishedAs = this.token
          await this.publish(NODES_CHANNEL).catch((e) => { this._nodesPublishedAs = null; this._emit('error', { type: 'superpeer', code: codeOf(e) || 'publish-failed', error: e }) })
          await this._presentNodeClaim()
        }
        n++
        return
      }
      // La lista de nodos cambia poco: se lee al arrancar y cada 5 min (no más: lo pide cada aparato).
      if (this._findNodes && n++ % 10 === 0) await this._findNodesNow().catch(() => {})
      for (const sp of new Set([...this._superpeers, ...this._nodeCandidates])) {
        if (this._directTokenFor(sp, undefined)) { this._askNodeClaim(sp); continue }
        // Sin canal: se busca su conexión de nodo (con app: un saludo por llave sin app es un
        // error del que manda) y, en cuanto abre canal, se le pide la firma (`_askNodeClaimSoon`).
        this.locate(sp, { app: NODE_APP }).then((tok) => { if (tok) { this._upgradeDirect([tok]); this._askNodeClaimSoon(sp) } }).catch(() => {})
      }
    }
    const timer = /** @type {any} */ (setInterval(tick, 30_000))
    timer.unref?.()
    this._superpeerTimer = timer
    const first = /** @type {any} */ (setTimeout(tick, 2_000))
    first.unref?.()
  }

  /**
   * Manda `payload` a `pk` por un superpar con el que tengo canal directo, firmado con mi llave.
   * true si el superpar lo pasó; false si no hay superpar, no cabe o no pudo (y va al proxio).
   * @param {string} pk @param {any} payload @param {Measured} m @param {{ peerEncPub?: string, pilar?: boolean }} o
   * @returns {Promise<boolean>}
   */
  async _sendViaSuperpeer (pk, payload, m, { peerEncPub, pilar = false } = {}) {
    const me = this._identifyArgs
    if (!me || m.bin || m.len > SUPERPEER_MAX_CHARS) return false
    const token = this._superpeerToken(pk)
    if (!token) return false
    const encPub = peerEncPub || await this.encPubOf(pk).catch(() => null)
    if (!encPub) return false
    const env = await this._seal(payload, encPub, pk, pilar)
    const id = `r${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`
    const frame = await makeRelay({ id, to: pk, from: me.publickey, env, sign: (d) => normalizeSignature(me.sign, d) })
    /** @type {Promise<{ ok: boolean, code?: string }>} */
    const acked = new Promise((resolve) => {
      const timer = setTimeout(() => resolve({ ok: false, code: 'timeout' }), RELAY_ACK_MS)
      this._relayWaiting.set(id, async (a) => {
        // «Llegó» solo vale firmado por el destinatario; «no» del nodo vale tal cual.
        if (a.ok && !(await checkAck(a, { id, me: me.publickey, recipient: pk, verify: verifyData, same: samePubkey }))) return
        clearTimeout(timer); resolve({ ok: !!a.ok, code: a.code })
      })
    })
    if (!this._tryDirect(token, JSON.stringify(frame))) { this._relayWaiting.delete(id); return false }
    const ack = await acked
    this._relayWaiting.delete(id)
    if (!ack.ok) {
      this._emit('transport_step_failed', { step: 'superpeer', to: pk, code: ack.code || 'relay-refused' })
      // Sin recibo, el nodo no entregó: se deja de usar un rato y se busca otro.
      if (ack.code === 'timeout') { const node = this._tokenPubkeys.get(token); if (node) this._penalizeNode(node) }
    }
    return ack.ok
  }

  /**
   * Un marco de superpar que llega por un canal directo: si es para mí, lo compruebo y lo entrego
   * como de quien lo firmó; si soy superpar, lo paso a su destinatario si tengo canal con él.
   * @param {string} from @param {string | null} fromPk @param {any} f
   */
  async _onRelay (from, fromPk, f) {
    const me = this._identifyArgs?.publickey
    const ack = (/** @type {boolean} */ ok, /** @type {string} */ code = '') => this._tryDirect(from, JSON.stringify({ t: RELAY_ACK_TAG, id: f.id, ok, ...(code ? { code } : {}) }))
    if (me && samePubkey(f.to, me)) {
      const now = Date.now()
      for (const [k, at] of this._relaySeen) if (now - at > RELAY_MAX_AGE_MS) this._relaySeen.delete(k)
      if (this._relaySeen.has(f.id)) return
      const r = await checkRelay(f, { me, now, verify: verifyData, same: samePubkey })
      if (!r.ok) { this._emit('error', { type: 'superpeer', code: `relay-${r.reason}` }); return }
      this._relaySeen.set(f.id, now)
      const me2 = this._identifyArgs
      if (me2) this._tryDirect(from, JSON.stringify(await makeAck({ id: f.id, to: f.from, from: me2.publickey, sign: (d) => normalizeSignature(me2.sign, d) })))
      this._deliver('superpeer:' + from, f.env, { via: 'superpeer', fromPubkey: f.from, relayedBy: fromPk })
      return
    }
    if (!this._isSuperpeer) return ack(false, 'not-a-superpeer')
    // Solo reenvío lo que manda quien está al otro lado del canal: no hago de cadena de nadie.
    if (!fromPk || !samePubkey(f.from, fromPk)) return ack(false, 'sender-is-not-peer')
    const wire = JSON.stringify(f)
    if (wire.length > SUPERPEER_MAX_CHARS + 4096) return ack(false, 'too-big')
    const to = this._directTokenFor(f.to, undefined)
    if (!to || !this._tryDirect(to, wire)) return ack(false, 'no-channel-to-recipient')
    // El «llegó» lo manda el destinatario, firmado: lo paso cuando vuelva (`_onRelayAck`).
  }

  /**
   * Un recibo o un «no». Si es para mí, lo espera `_sendViaSuperpeer`. Si soy superpar y es un
   * recibo firmado para otro, se lo paso: solo de quien lo firma, para no hacer de cadena de nadie.
   * @param {string} from @param {string | null} fromPk @param {any} a
   */
  _onRelayAck (from, fromPk, a) {
    const me = this._identifyArgs?.publickey
    if (this._isSuperpeer && typeof a.to === 'string' && !(me && samePubkey(a.to, me))) {
      if (!fromPk || typeof a.from !== 'string' || !samePubkey(a.from, fromPk)) return
      const to = this._directTokenFor(a.to, undefined)
      if (to) this._tryDirect(to, JSON.stringify(a))
      return
    }
    this._relayWaiting.get(a.id)?.(a)
  }

  /** @param {string} node */
  _penalizeNode (node) {
    this._nodePenalty.set(node, Date.now() + NODE_PENALTY_MS)
    if (this._findNodes) for (const sp of [...this._superpeers]) if (samePubkey(sp, node)) this._superpeers.delete(sp)
  }

  /**
   * A un candidato con canal se le pide su firma, y cada 5 min hasta que la dé.
   * @param {string} sp
   */
  _askNodeClaim (sp) {
    const t = this._directTokenFor(sp, undefined)
    const now = Date.now()
    if (!t || !this._findNodes || this._nodeVerified.has(sp) || now - (this._nodeClaimAsked.get(sp) || 0) <= 5 * 60_000) return false
    this._nodeClaimAsked.set(sp, now)
    this._tryDirect(t, JSON.stringify({ t: NODE_CLAIM_REQ_TAG }))
    return true
  }

  /**
   * Pide la firma en cuanto el canal con el nodo abre (hasta 15 s), sin esperar al siguiente
   * tic de 30 s: un aparato recién llegado empieza a usar el nodo en segundos.
   * @param {string} sp
   */
  _askNodeClaimSoon (sp) {
    let tries = 30
    const step = () => {
      if (this._askNodeClaim(sp) || this._directTokenFor(sp, undefined) || --tries <= 0) return
      const tm = /** @type {any} */ (setTimeout(step, 500)); tm.unref?.()
    }
    step()
  }

  /**
   * LOS NODOS SE BUSCAN SOLOS: se lee el canal público de nodos, se saluda a los que no se conocen
   * (el saludo dice su llave) y se eligen hasta MAX_NODES que no hayan fallado hace poco.
   */
  async _findNodesNow () {
    if (!this._findNodes || !this.myPublickey || !this._proxyOpen()) return
    /** @type {string[]} */
    let tokens = []
    try { tokens = await this.listChannel(NODES_CHANNEL) } catch (_) { return }
    const unknown = tokens.filter((t) => t !== this.token && !this._tokenPubkeys.has(t))
    if (unknown.length) { this.helloTo(unknown); await new Promise((r) => setTimeout(r, 1500)) }
    const now = Date.now()
    /** @type {string[]} */
    const found = []
    for (const t of tokens) {
      const pk = this._tokenPubkeys.get(t)
      if (!pk || samePubkey(pk, this.myPublickey) || found.some((k) => samePubkey(k, pk))) continue
      found.push(pk)
    }
    // Un nodo solo se usa cuando se comprobó que lo firmó una cuenta (`_onNodeClaim`). Aquí se
    // eligen los candidatos (los que no fallaron hace poco), y el temporizador les abre canal y
    // les pide su firma.
    this._nodeCandidates = found.filter((pk) => (this._nodePenalty.get(pk) || 0) < now).slice(0, MAX_NODES * 2)
    this._superpeers = new Set([...this._superpeers].filter((sp) => (this._nodePenalty.get(sp) || 0) < now && (this._nodeVerified.get(sp)?.exp || 0) > now))
  }

  /**
   * La firma de un nodo, que llegó por su canal directo: si una cuenta dice que es suyo, se usa.
   * @param {string} fromPk @param {any} claim
   */
  async _onNodeClaim (fromPk, claim) {
    if (!this._findNodes || !this._nodeCandidates.some((c) => samePubkey(c, fromPk))) return
    /** @type {any} */
    let lib
    try {
      // @ts-expect-error -- `@dotrino/identity/assertion` es dependencia par del pilar, como `content`.
      lib = await import('@dotrino/identity/assertion')
    } catch (e) {
      this._emit('error', { type: 'superpeer', code: 'no-identity-assertion', error: e })
      return
    }
    const ok = await checkNodeClaim(claim, fromPk, { verifySignedFor: lib.verifySignedFor, same: samePubkey })
    if (!ok) { this._emit('error', { type: 'superpeer', code: 'node-claim-invalid' }); this._penalizeNode(fromPk); return }
    this._nodeVerified.set(fromPk, ok)
    if (this._superpeers.size < MAX_NODES && ![...this._superpeers].some((sp) => samePubkey(sp, fromPk))) this._superpeers.add(fromPk)
  }

  /**
   * Quién sella las piezas de UN mensaje hacia UN destinatario. Con bytes (sealing.js): una
   * CEK para el mensaje entero, sellada una vez con el sellado de siempre, y cada pieza
   * cifrada como bytes con ella. Sin bytes, el sobre de texto de siempre por pieza.
   *
   * @param {boolean} bin
   * @param {string | undefined} peerEncPub
   * @param {string | undefined} peerPubkey
   * @param {boolean} [pilar]
   * @returns {Promise<(piece: any) => Promise<any>>}
   */
  async _sealerFor (bin, peerEncPub, peerPubkey, pilar = false) {
    if (!bin) return (piece) => this._seal(piece, peerEncPub, peerPubkey, pilar)
    const cek = await makeMessageKey()
    const k = await this._seal({ cek }, peerEncPub, peerPubkey, pilar)
    return async (/** @type {Uint8Array} */ bytes) => {
      const { iv, ct } = await encryptBytes(cek, bytes)
      return pack({ bv: BIN_SEALED, k, iv, ct })
    }
  }

  /**
   * Lo que mide un mensaje para sus topes: su paquete si lleva bytes, su JSON si no.
   * @param {any} payload
   * @returns {Measured}
   */
  _measure (payload) {
    if (hasBinary(payload)) {
      const whole = pack(payload)
      return { bin: true, whole, len: whole.byteLength }
    }
    const whole = JSON.stringify(payload)
    return { bin: false, whole, len: whole.length }
  }

  /**
   * Cómo va por el cable: los bytes tal cual, el texto tal cual, y un objeto en JSON (o empaquetado, si lleva bytes).
   * @param {any} payload
   * @returns {string | Uint8Array}
   */
  _wire (payload) {
    if (typeof payload === 'string' || payload instanceof Uint8Array) return payload
    if (hasBinary(payload)) return pack(payload)
    return JSON.stringify(payload)
  }

  /**
   * La CEK de un mensaje con bytes, abriendo su sobre una vez por mensaje.
   * @param {any} k
   * @param {MessageMeta} meta
   * @returns {Promise<string>}
   */
  _openMessageKey (k, meta) {
    const id = JSON.stringify(k)
    let p = this._msgKeys.get(id)
    if (!p) {
      p = (async () => {
        const o = await this._openEnvelope(k, meta)
        if (!o || typeof o.cek !== 'string') throw errorWithCode('the sealed key of a message has no key inside', 'bad-pack')
        return o.cek
      })()
      this._msgKeys.set(id, p)
      if (this._msgKeys.size > 64) this._msgKeys.delete(/** @type {string} */ (this._msgKeys.keys().next().value))
      p.catch(() => this._msgKeys.delete(id))
    }
    return p
  }

  // ---------- llaves de cifrado ajenas ----------

  /**
   * ANUNCIAR MI LLAVE DE CIFRADO. Una frase firmada por la misma identidad con la que me
   * identifico; el proxio la guarda y se la da a quien pregunte, y quien pregunta la
   * verifica contra mi pubkey. El proxio es el buzón, no la autoridad.
   *
   * Lo llama `identify` solo cuando el cliente tiene `myEncPub`. Se expone aparte para el
   * caso de anunciar una llave nueva sin reconectar.
   *
   * @param {{ publickey: string, encPub: string, sign: SignFn }} args
   * @returns {Promise<string>}
   */
  async announceEncPub ({ publickey, encPub, sign } = /** @type {any} */ ({})) {
    const statement = await buildEncPubStatement({ publickey, encPub, sign })
    await this._request({ type: 'encpub', ...statement }, 'encpub-announced')
    // Lo mío también va a la caché: si una app se escribe a sí misma (otro aparato del
    // mismo perfil no, ése tiene otra llave) no hace falta preguntar por ello.
    this._encPubs.set(publickey, encPub)
    return encPub
  }

  /**
   * LA LLAVE DE CIFRADO DE UNA IDENTIDAD, verificada. Devuelve la llave o LANZA:
   *
   *   · `no-encpub`          nadie ha anunciado llave para esa identidad — se arregla
   *                          cuando el otro lado actualice; esperar no sirve
   *   · `encpub-unverified`  llegó una llave que NO firmó esa identidad. Es el caso que
   *                          importa: significa que alguien intentó ponerte la suya
   *   · `no-encpub-support`  este proxio no sabe de esto (es viejo)
   *
   * Nunca devuelve `null` y nunca cae a «manda igual»: si no se puede sellar, no se manda.
   *
   * @param {string} publickey
   * @returns {Promise<string>}
   */
  async encPubOf (publickey) {
    if (typeof publickey !== 'string' || !publickey) {
      throw errorWithCode('encPubOf: missing publickey', 'encpub-shape')
    }
    const cached = this._encPubs.get(publickey)
    if (cached) return cached
    // SI ESA LLAVE ESTÁ EN ESTA MÁQUINA, su saludo local trae la llave de cifrado firmada: no hace
    // falta preguntarle al proxio (que puede no estar).
    if (this._local?.available) {
      await this._openLocal([publickey])
      const local = this._encPubs.get(publickey)
      if (local) return local
    }
    // Una pregunta en vuelo por llave: una sala de ocho manda ocho mensajes a la vez y
    // preguntaría ocho veces por lo mismo.
    const inflight = this._encPubInflight.get(publickey)
    if (inflight) return inflight
    const promise = this._lookupEncPub(publickey)
      .finally(() => this._encPubInflight.delete(publickey))
    this._encPubInflight.set(publickey, promise)
    return promise
  }

  /**
   * LAS ÚLTIMAS ACTAS DE UNA CUENTA que guarda el proxio (websocket-proxy ≥ 1.10.0), con `seq`
   * mayor que `sinceSeq`, de la más nueva a la más vieja. Sirve para saber si la tuya va atrás
   * sin despertar a la bóveda.
   *
   * EL PROXIO LAS GUARDA SELLADAS a los miembros (websocket-proxy ≥ 1.18.0, `records.js`) y se
   * abren aquí, con las llaves de este cliente (`myEncPrivateKey`, `openWith`) o con `open` donde la
   * llave vive en otro sitio (`open: (o) => identity.openSealedValue(o)`). La que no se puede abrir
   * no se devuelve y se dice por el evento `error` (`record-unsealable`).
   *
   * NO SON DE CONFIANZA por venir de aquí: el proxio no sabe qué hay dentro.
   * Quien las use las adopta SOLO si encadenan desde la que ya tiene de confianza. Lista vacía
   * es «el proxio no tiene ninguna más nueva», no «no existe»: la bóveda sigue mandando.
   *
   * Lanza `no-acta-cache` si el proxio dice que no sabe de esto (es viejo).
   *
   * @param {string} profileId
   * @param {{ sinceSeq?: number, open?: (o: { wrap: any, envelope: any }) => Promise<string> }} [opts]
   * @returns {Promise<object[]>}
   */
  async getActas (profileId, { sinceSeq, open: opener } = {}) {
    if (typeof profileId !== 'string' || !profileId) throw errorWithCode('getActas: missing profileId', 'bad-input')
    this._needActaCache()
    const res = await this._request({ type: 'acta-get', profileId, ...(Number.isInteger(sinceSeq) ? { sinceSeq } : {}) }, 'acta-get')
    /** @type {any[]} */
    const list = Array.isArray(res.actas) ? [...res.actas] : []
    for (const { box } of Array.isArray(res.sealed) ? res.sealed : []) {
      try { list.push(await openRecord(box, { encPub: this.myEncPub, open: opener || openWithKeys(this._pilarKeys()) })) } catch (e) {
        this._emit('error', { type: 'record', code: codeOf(e) || 'record-unsealable', error: e })
      }
    }
    // Lo que diga el proxio que es no cuenta: cuenta el número que trae el acta dentro.
    return list.filter((a) => Number.isInteger(a?.seq) && (!Number.isInteger(sinceSeq) || a.seq > /** @type {number} */ (sinceSeq))).sort((a, b) => b.seq - a.seq)
  }

  /**
   * Le deja al proxio un acta de la cuenta, para que otros aparatos se enteren sin preguntar
   * a la bóveda. Devuelve `{ stored }`: `false` es que ya la tenía o tiene más nuevas.
   *
   * VA SELLADA A SUS MIEMBROS, con la credencial de ruta al lado, que es lo que mira el proxio: solo
   * la acepta de una conexión identificada con la llave de un miembro. Lanza `bad-acta` si no la
   * selló su cuenta, `not-a-member` si quien la deja no lo es y `no-acta-cache` si el proxio es viejo.
   *
   * @param {object} acta
   * @returns {Promise<{ stored: boolean }>}
   */
  async putActa (acta) {
    if (!acta || typeof acta !== 'object') throw errorWithCode('putActa: missing acta', 'bad-input')
    this._needActaCache()
    const a = /** @type {any} */ (acta)
    const route = this._readsRoutes() ? routeOf(a) : null
    if (route) {
      // A la llave que dice el acta y, si no dice ninguna (la de comunicación de una bóveda, un
      // replicador), a la que anunció.
      const keys = await Promise.all((a.members || []).map((/** @type {any} */ m) => m?.encPub || this.encPubOf(m?.pub).catch(() => null)))
      const box = await sealRecord(a, keys.filter(Boolean))
      const res = await this._request({ type: 'acta-put', route, box }, 'acta-put')
      return { stored: res.stored === true }
    }
    // HASTA EL CORTE: un acta sin credencial (la selló una bóveda de antes) o un proxio de antes.
    const res = await this._request({ type: 'acta-put', acta }, 'acta-put')
    return { stored: res.stored === true }
  }

  /** ¿El proxio lee la credencial de ruta? (websocket-proxy ≥ 1.18.0) */
  _readsRoutes () { return Array.isArray(this.caps) && this.caps.includes('route') }

  /**
   * CON QUÉ SE LE PRUEBA AL PROXIO QUE ESTA LLAVE ES DE LA CUENTA: con la credencial de ruta del
   * acta, que no lleva nombres. Hasta el corte, sin credencial (o con un proxio de antes) va lo de
   * siempre: el acta y el papel enteros.
   * @param {{ cert?: any, acta?: any }} o
   */
  _membership ({ cert, acta }) {
    const route = this._readsRoutes() ? routeOf(acta) : null
    return route ? { route } : { ...(cert ? { cert } : {}), ...(acta ? { acta } : {}) }
  }

  _needActaCache () {
    // Un proxio que no manda `caps` es de antes de que existieran: se pregunta igual.
    if (Array.isArray(this.caps) && !this.caps.includes('acta-cache')) {
      throw errorWithCode(`this proxy (${this.url}) does not keep records: it needs websocket-proxy >= 1.10.0`, 'no-acta-cache')
    }
  }

  /** @param {string} publickey @returns {Promise<string>} */
  async _lookupEncPub (publickey) {
    // EL CAMINO MÁS DIRECTO PRIMERO. Si la app comparte acta con el destinatario, la llave
    // ya la tiene en la mano y firmada por el master: preguntársela a un servidor sería
    // dar la vuelta para llegar a lo que ya está aquí.
    if (this.encPubResolver) {
      const own = await this.encPubResolver(publickey)
      if (own) {
        if (!isEncPub(own)) {
          throw errorWithCode('encPubResolver returned something that is not a P-256 public JWK', 'encpub-unverified')
        }
        this._encPubs.set(publickey, own)
        return own
      }
    }
    // SI EL PROXIO DICE QUE NO SABE DE ESTO, se dice con su propio código en vez de
    // esperar diez segundos a un timeout. Un proxio que no manda `caps` es de antes de
    // que esto existiera y no se sabe: se pregunta igual, y contesta la pregunta.
    if (Array.isArray(this.caps) && !this.caps.includes('encpub')) {
      throw errorWithCode(
        `this proxy (${this.url}) does not serve encryption keys: it needs websocket-proxy >= 1.1.0`,
        'no-encpub-support')
    }
    const res = await this._request({ type: 'enc-lookup', publickeys: [publickey] }, 'enc-lookup')
    // `samePubkey`, no `===`: el proxio guarda el string exacto con el que se anunció, y
    // la app puede tener el mismo JWK escrito de otra forma.
    const statement = (res.keys || []).find((/** @type {any} */ k) => samePubkey(k?.data?.publickey, publickey))
    if (!statement) {
      throw errorWithCode('no encryption key announced for that identity — it cannot be sealed to yet', 'no-encpub')
    }
    // AQUÍ ES DONDE EL PROXIO DEJA DE IMPORTAR: la firma se comprueba contra la pubkey a
    // la que vamos a escribir. Si cambió la llave por la suya, esto lanza.
    const encPub = await readEncPubStatement(statement, { publickey })
    this._encPubs.set(publickey, encPub)
    return encPub
  }

  /**
   * Guardar una llave que ya viene firmada por su dueño (de un canal, de una invitación).
   * @param {import('./index.js').EncPubStatement} statement
   * @param {{ publickey: string }} args
   * @returns {Promise<string>}
   */
  async learnEncPub (statement, { publickey } = /** @type {any} */ ({})) {
    const encPub = await readEncPubStatement(statement, { publickey })
    this._encPubs.set(publickey, encPub)
    return encPub
  }

  /**
   * Olvidar lo aprendido de una identidad (rotó su llave, o se quiere volver a preguntar).
   * @param {string | null} [publickey]
   */
  forgetEncPub (publickey) {
    if (publickey == null) this._encPubs.clear()
    else this._encPubs.delete(publickey)
  }

  /** @param {any} msg @returns {boolean} */
  _isSealed (msg) {
    if (msg instanceof Uint8Array) {
      let env
      try { env = unpack(msg) } catch (_) { return false }
      return isBinSealed(env) && this._isSealed(env.k)
    }
    return this.sealing ? (this.sealing.isSealed(msg) || (this._pilarKeys().length > 0 && isSealed(msg))) : isSealed(msg)
  }

  /**
   * @param {string | string[]} toPubkeys
   * @param {any} payload
   * @param {{ ephemeral?: boolean, quiet?: boolean, app?: string, ring?: object }} [opts]
   */
  sendByPubkey (toPubkeys, payload, opts = {}) {
    if (this.requireSealed && !this._isSealed(payload)) {
      throw Object.assign(
        new Error('requireSealed: refusing to send a directed message in the clear — use sendSealed()'),
        { code: 'unsealed' })
    }
    this._sendByPubkeyRaw(toPubkeys, payload, opts)
  }

  /**
   * Hands a message to the app, opening it first when it is sealed.
   *
   * With `requireSealed`, anything that arrives in the clear is DROPPED and reported
   * as `{ type: 'unsealed' }`. Sealing on the way out is not enough on its own: if the
   * receiving end still accepts plaintext, sending it that way bypasses the sealing
   * entirely — and a peer that never read anything could still push a forged payload
   * into the app.
   *
   * @param {string} from
   * @param {any} payload
   * @param {MessageMeta} meta
   */
  async _deliver (from, payload, meta) {
    // BYTES (binpack.js): un paquete. Si es un sobre binario se abre aquí; si no, es un
    // objeto con bytes sin sellar, y decide `requireSealed` igual que con el texto.
    if (payload instanceof Uint8Array) {
      let env
      try { env = unpack(payload) } catch (e) {
        this._emit('error', { type: 'bad_pack', from, code: codeOf(e) || 'bad-pack', error: e })
        return
      }
      if (isBinSealed(env)) {
        if (!this.sealing && !this._pilarKeys().length) {
          this._emit('error', { type: 'unsealed', reason: 'no_encryption_key', from })
          return
        }
        let opened
        try {
          if (!this._isSealed(env.k)) throw errorWithCode('the key of a sealed message is not sealed', 'bad-pack')
          opened = unpack(await decryptBytes(await this._openMessageKey(env.k, meta), env))
        } catch (e) {
          this._emit('error', { type: 'undecipherable', from, error: e })
          return
        }
        const senderEncPub = (this._bySealing(env.k) && this.sealing?.senderOf?.(env.k)) || null
        this._handOpened(from, opened, { ...meta, sealed: true, ...(senderEncPub ? { senderEncPub } : {}) })
        return
      }
      payload = env
    }
    if (this._isSealed(payload)) {
      if (!this.sealing && !this._pilarKeys().length) {
        this._emit('error', { type: 'unsealed', reason: 'no_encryption_key', from })
        return
      }
      try {
        const opened = await this._openEnvelope(payload, meta)
        // Quién selló (la llave de cifrado), si el sobre lo dice: es lo que autentica al
        // remitente, porque solo quien tiene esa privada pudo armarlo.
        const senderEncPub = (this._bySealing(payload) && this.sealing?.senderOf?.(payload)) || null
        this._handOpened(from, opened, { ...meta, sealed: true, ...(senderEncPub ? { senderEncPub } : {}) })
      } catch (e) {
        // Sealed to somebody else, or tampered with. Staying quiet is the point.
        this._emit('error', { type: 'undecipherable', from, error: e })
      }
      return
    }

    if (this.requireSealed) {
      this._emit('error', { type: 'unsealed', reason: 'plaintext_rejected', from })
      return
    }
    // En claro también se rearma (0.49.0): lo que la app cifró por su cuenta llega en partes.
    this._handOpened(from, payload, { ...meta, sealed: false })
  }

  /**
   * Lo ya abierto a la app: entero, o a rearmar si es una parte (parts.js).
   * @param {string} from
   * @param {any} opened
   * @param {MessageMeta} fullMeta
   */
  _handOpened (from, opened, fullMeta) {
    // Lo que llega por el proxio dirigido a mi TOKEN no trae la llave de quien lo manda; la sé por
    // su saludo firmado. Sin esto, las partes de un mismo envío que llegan unas por el canal directo
    // y otras por el proxio se agrupaban como de dos remitentes y no se rearmaban nunca.
    if (!fullMeta.fromPubkey && from) {
      const pk = this._tokenPubkeys.get(from)
      if (pk) fullMeta = { ...fullMeta, fromPubkey: pk }
    }
    // «No pude bajarlo» de alguien a quien se le mandó algo por un almacén. Solo sellado (dice quién).
    if (isMailboxNack(opened)) {
      if (fullMeta.sealed && !fullMeta.viaMailbox) this._onMailboxNack(from, opened, fullMeta)
      return
    }
    if (isMailboxNotice(opened)) {
      // Solo sellado y de primer nivel: un aviso dentro de lo bajado de un buzón no se sigue.
      if (!fullMeta.sealed || fullMeta.viaMailbox) {
        this._emit('error', { type: 'mailbox_failed', from, code: 'mailbox-bad-notice' })
        return
      }
      const ack = fullMeta.queueAck
      ack?.hold()
      this._fetchMailbox(from, opened, fullMeta).then((ok) => { if (!ok) ack?.keep(); ack?.release() })
      return
    }
    // «Me faltan estas partes» de quien recibía algo mío en partes. Solo sellado (dice quién).
    if (isPartsAsk(opened)) {
      if (fullMeta.sealed) this._onPartsAsk(from, opened, fullMeta)
      return
    }
    if (isPart(opened)) {
      // Se agrupa por quien selló: solo esa llave pudo armar cada parte.
      // La llave normalizada: las partes de un mismo envío llegan unas por el canal directo y otras
      // por el proxio, y cada camino escribe el JWK con otro orden de campos.
      const sender = fullMeta.senderEncPub || pubkeyKey(fullMeta.fromPubkey || '') || from || ''
      const id = opened.__dotrino_part?.id
      const key = `${sender}|${id}`
      // Cada parte de la cola se acusa cuando el mensaje está entero (o falló): si la app muere a mitad,
      // el proxio vuelve a dar las que ya llegaron.
      const pack = /** @type {QueueAck | undefined} */ (fullMeta.queueAck)
      if (pack) { pack.hold(); const l = this._partAcks.get(key) || []; l.push(pack.release); this._partAcks.set(key, l) }
      const releaseParts = () => { const l = this._partAcks.get(key); this._partAcks.delete(key); l?.forEach((r) => r()) }
      let whole
      try { whole = this._parts.add(sender, opened) }
      catch (e) {
        releaseParts()
        if (this._incoming.delete(key)) this._emit('incoming', from, { id, got: 0, of: opened.__dotrino_part.n, failed: true, via: fullMeta.via || 'proxy', code: codeOf(e) || 'bad-part', retrying: false }, fullMeta)
        this._emit('error', { type: 'bad_part', from, code: codeOf(e) || 'bad-part', error: e })
        return
      }
      const n = opened.__dotrino_part.n
      if (whole !== null) {
        this._incoming.delete(key)
        this._emit('incoming', from, { id, got: n, of: n, done: true, via: fullMeta.via || 'proxy' }, fullMeta)
        try { if (!this._takeNodeClaim(whole, fullMeta)) this._emit('message', from, whole, { ...fullMeta, parts: n }) } finally { releaseParts() }
        return
      }
      this._incoming.set(key, { from, meta: fullMeta })
      const p = this._parts.progress(sender, id)
      if (p) this._emit('incoming', from, { id, got: p.got, of: p.of, via: fullMeta.via || 'proxy' }, fullMeta)
      return
    }
    if (this._takeNodeClaim(opened, fullMeta)) return
    this._emit('message', from, opened, fullMeta)
  }

  /**
   * La firma de un nodo que le pedí: llega sellada (dice quién la manda) y no es para la app.
   * @param {any} m @param {any} meta @returns {boolean} si era eso
   */
  _takeNodeClaim (m, meta) {
    if (!m || typeof m !== 'object' || m.t !== NODE_CLAIM_TAG) return false
    if (meta?.sealed && meta.fromPubkey) {
      this._onNodeClaim(meta.fromPubkey, m.claim).catch((e) => this._emit('error', { type: 'superpeer', code: codeOf(e) || 'node-claim-failed', error: e }))
    }
    return true
  }

  /**
   * @param {string | string[]} toPubkeys
   * @param {any} payload
   * @param {{ ephemeral?: boolean, quiet?: boolean, app?: string, keep?: boolean, ring?: object }} [opts]
   *   `keep`: es un sobre sellado y, si este aparato es CDN (`cdnStore`), se guarda (cdn.js).
   */
  _sendByPubkeyRaw (toPubkeys, payload, opts = {}) {
    const list = Array.isArray(toPubkeys) ? toPubkeys : [toPubkeys]
    /** @type {Frame} */
    const msg = {
      to_publickey: list,
      message: this._wire(payload)
    }
    if (opts.ephemeral) msg.ephemeral = true
    if (opts.quiet) msg.quiet = true
    // EL ASUNTO DEL TIMBRE, sellado al teléfono y al lado del sobre: el proxio lo pega tal cual y ya
    // no tiene que mirar el cuerpo (websocket-proxy ≥ 1.18.0; uno anterior timbra sin asunto).
    if (opts.ring) msg.ring = opts.ring
    // A QUÉ APP va (ruteo): el proxio timbra y entrega solo a esa app de ese aparato.
    const app = checkApp(opts.app)
    if (app) msg.app = app
    this._sendRaw(msg)
    if (opts.keep && !opts.ephemeral && this._cdnStore) this._cdnKeep(list, /** @type {string | Uint8Array} */ (msg.message), app || null)
  }

  // ---------- el CDN de la cuenta (cdn.js, docs/cdn-de-la-cuenta.md) ----------

  /**
   * Guarda lo que acaba de salir sellado por pubkey, una vez por destinatario. Por detrás: el
   * mensaje ya salió y guardarlo no lo puede retrasar. Si falla, se dice.
   * @param {string[]} list @param {string | Uint8Array} wire @param {string | null} app
   */
  _cdnKeep (list, wire, app) {
    const store = this._cdnStore
    if (!store) return
    const ts = Date.now()
    wireHash(wire)
      .then((h) => Promise.all(list.map((to) => store.put({ h, to: recipientKey(to), app, ts, wire }))))
      .catch((e) => this._emit('error', { type: 'cdn', code: codeOf(e) || 'cdn-keep-failed', error: e }))
    // Lo caducado (7 días) y lo que pasa del tope se borra al guardar, una vez por hora como mucho.
    if (ts - this._cdnPrunedAt >= CDN_PRUNE_MS) {
      this._cdnPrunedAt = ts
      store.prune(ts).catch((e) => this._emit('error', { type: 'cdn', code: codeOf(e) || 'cdn-prune-failed', error: e }))
    }
  }

  /** Las llaves de los demás aparatos de mi cuenta. @returns {Promise<string[]>} */
  async _cdnMembers () {
    return (await this._cdnMemberList()).map((m) => m.pub)
  }

  /** Los demás aparatos de mi cuenta, con su llave de cifrado si el acta la trae. */
  async _cdnMemberList () {
    if (!this._accountMembers) return []
    const members = await this._accountMembers()
    if (!Array.isArray(members)) throw errorWithCode('accountMembers did not return a list', 'cdn-bad-members')
    /** @type {Array<{ pub: string, encPub: string | null }>} */
    const out = []
    for (const m of members) {
      const pub = m?.pub
      if (typeof pub !== 'string' || !pub || samePubkey(pub, this.myPublickey)) continue
      out.push({ pub, encPub: typeof m.encPub === 'string' && m.encPub ? m.encPub : null })
    }
    return out
  }

  /**
   * LO RECIBIDO, para los demás aparatos de mi cuenta (cdn.js): si el sobre va también para
   * alguno, se guarda para él, con quién lo mandó. Solo para los que lo pueden abrir (su llave de
   * cifrado está en el `wrap`); el que no trae llave de cifrado en el acta no se puede comprobar
   * y no se le guarda nada. Por detrás, como al guardar lo que sale.
   * @param {unknown} wire @param {string} fromPk
   */
  _cdnKeepReceived (wire, fromPk) {
    const store = this._cdnStore
    if (!store || (typeof wire !== 'string' && !(wire instanceof Uint8Array))) return
    const len = typeof wire === 'string' ? utf8Length(wire) : wire.byteLength
    if (len > CDN_RELAY_MAX_BYTES) return
    const wrapped = sealedFor(wire)
    if (!wrapped) return
    const ts = Date.now()
    ;(async () => {
      const members = (await this._cdnMemberList()).filter((m) => m.encPub && !samePubkey(m.pub, fromPk))
      /** @type {string[]} */
      const to = []
      for (const m of members) if (wrapped.has(await wrapKeyOf(/** @type {string} */ (m.encPub)))) to.push(m.pub)
      if (!to.length) return
      const h = await wireHash(wire)
      await Promise.all(to.map((pub) => store.put({ h, to: recipientKey(pub), app: this.app || null, ts, wire, from: fromPk })))
    })().catch((e) => this._emit('error', { type: 'cdn', code: codeOf(e) || 'cdn-keep-failed', error: e }))
  }

  /**
   * Lo que llega por un CANAL DIRECTO (socket local, WebRTC, Bluetooth) pasa por lo mismo que lo
   * del proxio antes de subir a la app: lo del CDN es del transporte y no sube, y lo demás se
   * apunta como recibido (y se guarda para mis otros aparatos si va también para ellos). Quién es
   * lo dice el token: en el socket local y en la red local se autenticó; por WebRTC lo dijo su
   * saludo, y por eso lo que se da por aquí son sobres que solo abre su destinatario.
   * @param {string} from @param {any} parsed @param {MessageMeta} meta
   */
  _deliverDirect (from, parsed, meta) {
    const fromPk = this._tokenPubkeys.get(from) || null
    if (isRelay(parsed)) { this._onRelay(from, fromPk, parsed).catch((e) => this._emit('error', { type: 'superpeer', code: codeOf(e) || 'relay-failed', error: e })); return }
    if (isRelayAck(parsed)) { this._onRelayAck(from, fromPk, parsed); return }
    if (parsed && typeof parsed === 'object' && parsed.t === NODE_CLAIM_REQ_TAG) {
      // La firma lleva el acta de la cuenta (cien KB y más): no cabe en un mensaje directo. Va
      // sellada por el camino normal, que la parte y elige por dónde.
      // A la app de quien la pidió: con otra, el proxio la guarda para esa app y no le llega nunca.
      const app = this._tokenApps.get(from)
      if (this._isSuperpeer && this._nodeClaim && fromPk && app) {
        this.sendSealed([fromPk], { t: NODE_CLAIM_TAG, claim: this._nodeClaim }, { app, quiet: true })
          .catch((e) => this._emit('error', { type: 'superpeer', code: codeOf(e) || 'node-claim-send-failed', error: e }))
      }
      return
    }
    if (parsed && !(parsed instanceof Uint8Array) && typeof parsed === 'object' && parsed.t === CDN_TAG) {
      this._onCdn(from, fromPk, parsed)
      return
    }
    // Las apps nativas mandan por el canal directo solo bytes: lo del CDN llega empaquetado.
    if (parsed instanceof Uint8Array && isPacked(parsed)) {
      let env = null
      try { env = unpack(parsed) } catch (_) { env = null }
      if (env && !isBinSealed(env) && env.t === CDN_TAG) {
        this._onCdn(from, fromPk, env)
        return
      }
    }
    const raw = meta?.raw ?? (parsed instanceof Uint8Array ? parsed : null)
    if (this._accountMembers && raw != null) {
      this._cdnNoteSeen(raw, fromPk)
      if (fromPk) this._cdnKeepReceived(raw, fromPk)
    }
    this._deliver(from, parsed, { ...meta, fromPubkey: meta?.fromPubkey ?? fromPk })
  }

  /**
   * POR LA ESCALERA, también lo del CDN: si con ese aparato hay un canal directo (o se sabe su
   * token), por el mejor camino abierto, y si no, por su llave y en vivo. Nunca espera a que se
   * abra un canal: sale por donde se pueda ahora y la conexión mejora por debajo.
   * @param {string} pub @param {string | null} token @param {string | Uint8Array} wire @param {string | null} app
   */
  _cdnSend (pub, token, wire, app) {
    const t = token || this._directTokenFor(pub, app ?? this.app)
    if (t) this._sendNow([t], wire)
    else this._sendByPubkeyRaw([pub], wire, { ephemeral: true, app: app || CDN_APP })
  }

  /**
   * Un aparato de mi cuenta acaba de aparecer cerca (red local, esta máquina): se le pregunta en
   * el acto. Como su `hi` se repite, una vez por minuto como mucho.
   * @param {string} pub
   */
  _cdnAskFound (pub) {
    if (!this._accountMembers || !this.myPublickey || samePubkey(pub, this.myPublickey)) return
    const k = recipientKey(pub)
    const now = Date.now()
    if (now - (this._cdnFoundAt.get(k) || 0) < CDN_FOUND_MS) return
    this._cdnFoundAt.set(k, now)
    this._cdnMembers()
      .then((mine) => { if (mine.some((m) => samePubkey(m, pub))) return this.cdnAsk([pub]) })
      .catch((e) => this._emit('error', { type: 'cdn', code: codeOf(e) || 'cdn-ask-failed', error: e }))
  }

  /**
   * Apunta que esto ya llegó (su huella), para contestar a un `offer`. Y si vino de otro aparato
   * de la cuenta, le pregunta al rato qué tiene: es lo que le confirma lo que ya tengo, y lo que
   * trae lo que se haya perdido por el camino.
   * @param {unknown} message @param {unknown} fromPk
   */
  _cdnNoteSeen (message, fromPk) {
    if (typeof message !== 'string' && !(message instanceof Uint8Array)) return
    this._cdnSeenQ = this._cdnSeenQ.then(async () => {
      this._cdnSeen.add(await wireHash(message))
      if (this._cdnSeen.size > CDN_SEEN_MAX) this._cdnSeen.delete(/** @type {string} */ (this._cdnSeen.values().next().value))
    }).catch((e) => this._emit('error', { type: 'cdn', code: codeOf(e) || 'cdn-hash-failed', error: e }))
    if (typeof fromPk === 'string' && fromPk) this._cdnAskSoon(fromPk)
  }

  /** @param {string} pk */
  _cdnAskSoon (pk) {
    const k = recipientKey(pk)
    if (this._cdnAskTimers.has(k)) return
    const timer = setTimeout(() => {
      this._cdnAskTimers.delete(k)
      this._cdnMembers()
        .then((mine) => { if (mine.some((m) => samePubkey(m, pk))) return this.cdnAsk([pk]) })
        .catch((e) => this._emit('error', { type: 'cdn', code: codeOf(e) || 'cdn-ask-failed', error: e }))
    }, CDN_CONFIRM_MS)
    if (typeof timer === 'object') timer.unref?.()
    this._cdnAskTimers.set(k, timer)
  }

  /**
   * PEDIR a los aparatos de mi cuenta lo que guarden para mí (cdn.js). Se llama solo al
   * identificarse; una app puede llamarlo cuando quiera (p. ej. al volver al primer plano).
   * @param {string[]} [pubs] a quiénes; por defecto, a todos los aparatos de la cuenta
   * @returns {Promise<void>}
   */
  async cdnAsk (pubs) {
    if (!this.myPublickey) throw errorWithCode('cdnAsk: identify first', 'not-identified')
    const list = pubs || await this._cdnMembers()
    for (const pub of list) {
      // Del transporte y efímero: si ese aparato no está, no hay nada que esperar en la cola.
      // La app del cable es la mía; sin app, `cdn`: lo reciben las conexiones sin app (los
      // agentes Node, que son los que guardan) y no timbra a ninguna.
      this._cdnSend(pub, null, JSON.stringify({ t: CDN_TAG, op: 'ask', app: this.app || null }), this.app || null)
    }
  }

  /**
   * Lo que llega del CDN. `fromPk` lo pone el proxio (esa conexión se identificó firmando): es
   * lo único que dice a quién se le puede dar qué.
   * @param {string | null} from @param {unknown} fromPk @param {any} m
   */
  async _onCdn (from, fromPk, m) {
    const fail = (/** @type {string} */ code) => this._emit('error', { type: 'cdn', code, from })
    if (typeof fromPk !== 'string' || !fromPk) return fail('cdn-no-sender')
    // Por la escalera (`_cdnSend`): a su token por el mejor camino abierto. Entre dos proxios
    // federados llega sin token (`from: null`): por el canal directo con esa llave si lo hay, y si
    // no por la llave, efímero (si ya no está, no hay nada que esperar) y a la app que toca.
    /** @param {string | Uint8Array} wire @param {string | null} app */
    const sendBack = (wire, app) => this._cdnSend(fromPk, typeof from === 'string' && from ? from : null, wire, app)
    /** @param {any} msg @param {string | null} app */
    const reply = (msg, app) => sendBack(JSON.stringify({ t: CDN_TAG, ...msg }), app)
    try {
      if (m.op === 'ask') {
        // Quien no guarda no tiene nada que ofrecer: no es un error, es un aparato que no es CDN.
        if (!this._cdnStore) return
        const app = m.app == null ? null : checkApp(m.app)
        const items = await this._cdnStore.list(recipientKey(fromPk), app)
        for (let i = 0; i < items.length; i += CDN_MAX_HASHES) {
          reply({ op: 'offer', h: items.slice(i, i + CDN_MAX_HASHES).map((x) => x.h) }, app)
        }
        return
      }
      if (m.op === 'offer') {
        // Solo de un aparato de MI cuenta: lo que se pide luego se pide a quien se le preguntó.
        const mine = await this._cdnMembers()
        if (!mine.some((p) => samePubkey(p, fromPk))) return fail('cdn-not-my-device')
        const hashes = cdnHashes(m.h)
        if (!hashes) return fail('cdn-bad-offer')
        await this._cdnSeenQ
        const want = hashes.filter((h) => !this._cdnSeen.has(h))
        const have = hashes.filter((h) => this._cdnSeen.has(h))
        reply({ op: 'reply', want, have }, this.app)
        return
      }
      if (m.op === 'reply') {
        if (!this._cdnStore) return fail('cdn-not-keeping')
        const want = cdnHashes(m.want)
        const have = cdnHashes(m.have)
        if (!want || !have) return fail('cdn-bad-reply')
        const to = recipientKey(fromPk)
        // Lo que ya tiene se olvida. Lo que le falta se le manda TAL CUAL y se sigue guardando
        // hasta que diga que lo tiene: si este envío se pierde, el próximo `ask` lo vuelve a traer.
        if (have.length) await this._cdnStore.drop(to, have)
        for (const h of want) {
          const it = await this._cdnStore.get(to, h)
          if (!it) continue
          // Lo que mandé yo sale tal cual: el proxio ya dice que soy yo. Lo que recibí va dentro
          // de un `item` con quién lo mandó, o la app lo tomaría por mío.
          if (!it.from || samePubkey(it.from, this.myPublickey)) sendBack(it.wire, it.app)
          else reply(typeof it.wire === 'string'
            ? { op: 'item', from: it.from, app: it.app, w: it.wire }
            : { op: 'item', from: it.from, app: it.app, b: b64u(it.wire) }, it.app)
        }
        return
      }
      if (m.op === 'item') {
        // Lo que otro aparato de MI cuenta recibió para mí. El remitente lo dice él, pero no hace
        // falta creerle: el sobre lo selló la llave del remitente, y la app lo comprueba.
        const mine = await this._cdnMembers()
        if (!mine.some((p) => samePubkey(p, fromPk))) return fail('cdn-not-my-device')
        if (typeof m.from !== 'string' || !m.from) return fail('cdn-bad-item')
        /** @type {string | Uint8Array} */
        let wire
        if (typeof m.w === 'string') wire = m.w
        else if (typeof m.b === 'string') {
          try { wire = unb64u(m.b) } catch (_) { return fail('cdn-bad-item') }
        } else return fail('cdn-bad-item')
        const h = await wireHash(wire)
        await this._cdnSeenQ
        if (this._cdnSeen.has(h)) return
        this._cdnSeen.add(h)
        if (this._cdnSeen.size > CDN_SEEN_MAX) this._cdnSeen.delete(/** @type {string} */ (this._cdnSeen.values().next().value))
        let parsed = null
        if (typeof wire === 'string') {
          try { parsed = JSON.parse(wire) } catch (_) { return fail('cdn-bad-item') }
        }
        this._deliver(/** @type {any} */ (null), parsed ?? wire, {
          raw: wire, timestamp: Date.now(), via: 'cdn',
          fromPubkey: m.from, cdnFrom: fromPk,
          queued: true, queuedAt: null
        })
        return
      }
      fail('cdn-unknown-op')
    } catch (e) {
      this._emit('error', { type: 'cdn', code: codeOf(e) || 'cdn-failed', error: e, from })
    }
  }

  /** `{ app }` para lo firmado (suscribirse al timbre), o nada si esta conexión no dijo cuál. */
  _appField () { return this.app ? { app: this.app } : {} }

  /**
   * Pedir una CITA: el código corto que una persona lee, dicta o escanea para
   * emparejarse con esta conexión.
   *
   * Es un código de 6 caracteres (los 2 primeros dicen qué proxio lo emitió),
   * que **caduca en minutos y se quema al usarse**. Esa es la diferencia con el
   * token de 4 caracteres de antes: aquel era permanente mientras durara la
   * conexión Y era la dirección de ruteo, así que tenía que ser adivinable-seguro
   * y corto a la vez, dos cosas incompatibles.
   *
   * @param {{ttlMs?:number}} [opts] vida del código (30s–30min, por defecto 5min)
   * @returns {Promise<{code:string, expiresAt:number, node:string}>}
   */
  requestPairingCode (opts = {}) {
    /** @type {Frame} */
    const msg = { type: 'pair-code' }
    if (opts.ttlMs) msg.ttlMs = opts.ttlMs
    return /** @type {Promise<any>} */ (this._request(msg, 'pair-code'))
  }

  /**
   * Canjear una cita ajena: devuelve a qué conexión (y a qué identidad) apunta.
   * Acepta el código en minúsculas y con espacios o guiones.
   *
   * Si el código lo emitió otro proxio, este le pregunta a ESE proxio — no a
   * toda la malla: un pregón se lo queda el primero que conteste, y así es como
   * un nodo hostil se mete en emparejamientos ajenos.
   *
   * @param {string} code
   * @returns {Promise<{ ok: boolean, instance?: string, publickey?: string | null, code?: string, error?: string }>}
   */
  redeemPairingCode (code) {
    return /** @type {Promise<any>} */ (this._request({ type: 'pair-redeem', code }, 'pair-redeem'))
  }

  /**
   * Registrar la conexión actual bajo una publickey estable. Se requiere un
   * sobre `{data:{op,publickey,token,ts}, signature}` firmado externamente
   * (típicamente por el identity vault). Devuelve la respuesta del proxy con
   * `queued_delivered` (mensajes offline despachados al instante).
   */
  /**
   * @param {(data:any)=>Promise<any>} [opts.sign] Con qué firmar. Solo se usa para encender
   *   TURN, y por eso es opcional: quien no lo pase se queda como estaba.
   *
   *   TURN NO ES UN CANAL APARTE: es lo que WebRTC usa cuando no consigue ir directo. Pero
   *   un canal por TURN sigue siendo mejor que el proxio, y no por velocidad — **el relevo
   *   no puede leer lo que reenvía** (va cifrado extremo a extremo) y el proxio sí. Por eso
   *   el orden es: aquí mismo, directo, por TURN, y el proxio el último (dueño, 2026-09-03).
   *
   *   Se enciende SOLO y por detrás: encenderlo pide credenciales al proxio, y hacer
   *   esperar a `identify` por eso retrasaría todo lo que viene después para ganar algo que
   *   solo hace falta cuando se negocie el primer canal.
   */
  /**
   * PARA QUIÉN firmamos cuando le hablamos a ESTE proxio. Sale de la URL a la que estamos
   * conectados: quien levanta su propio proxio tiene otro destinatario, y con un valor fijo
   * un sobre firmado para el nuestro valdría ante el suyo.
   */
  get audience () { return String(this.url || '').replace(/\/+$/, '') }

  /**
   * IDENTIFICARSE, ARMANDO EL SOBRE AQUÍ. Doce repos lo escribían a mano
   * (`{op:'identify', publickey, token, ts}` + firma), o sea el protocolo copiado doce
   * veces: al añadirle el destinatario habría que acertar en los doce, y quien escribiera
   * el trece lo haría sin él.
   *
   * `sign` es lo que firma (normalmente `(d) => identity.signData(d)`); acepta tanto la
   * firma en texto como el paquete del vault.
   *
   * @param {{ publickey: string, sign: (data: any) => Promise<any>, cert?: any, acta?: any }} args
   * @returns {Promise<{ publickey: string, queued_delivered: number }>}
   */
  async identifyAs ({ publickey, sign, cert, acta } = /** @type {any} */ ({})) {
    if (typeof sign !== 'function') throw new Error('identifyAs requires sign(data)')
    if (!publickey) throw new Error('identifyAs requires publickey')
    if (!this.token) throw new Error('identifyAs: not connected yet (no token)')
    // SE RECUERDA CÓMO IDENTIFICARSE, para hacerlo solo en cada reconexión (ver `_reidentify`).
    // Sin esto cada app tenía que acordarse de escuchar `token` y volver a firmar; la que no se
    // acordaba quedaba conectada SIN identidad tras un reinicio del proxio, y lo que mandaba
    // llegaba sin remitente: la bóveda lo descartaba y del otro lado se veía «no respondió»
    // (extensión de contraseñas, 2026-12-09).
    this._identifyArgs = { publickey, sign, cert, acta }
    // UNA identificación por conexión: si ya hay una para este token con la misma llave (la
    // que el pilar lanzó al reconectar), la app que también la pide recibe esa misma.
    const cur = this._identifying
    if (cur && cur.token === this.token && cur.publickey === publickey && cur.cert === cert && cur.acta === acta) return cur.promise
    const token = this.token
    const promise = this._identifyAsNow({ publickey, sign, cert, acta })
    const entry = { token, publickey, cert, acta, promise }
    this._identifying = entry
    // Un fallo no se reutiliza: el siguiente intento firma otra vez.
    promise.catch(() => { if (this._identifying === entry) this._identifying = null })
    // Los nodos (buscarlos, o apuntarse siendo uno) empiezan cuando hay identidad: antes no hay
    // con qué firmar ni a quién saludar.
    promise.then(() => this._keepSuperpeersSoon(), () => {})
    return promise
  }

  /**
   * Vuelve a identificarse con lo último que se pasó a `identifyAs`. Lo llama el pilar al
   * recibir un token nuevo (reconexión), ANTES de avisar a la app con `token`.
   */
  _reidentify () {
    const args = this._identifyArgs
    if (!args || !this.token) return
    this.identifyAs(args).then(
      () => this._emit('reidentified', this.token),
      (e) => this._emit('error', { type: 'reidentify_failed', error: e, code: codeOf(e) || 'reidentify-failed' })
    )
  }

  /** @param {{ publickey: string, sign: (data: any) => Promise<any>, cert?: any, acta?: any }} args */
  async _identifyAsNow ({ publickey, sign, cert, acta }) {
    // El `token` lo da el proxio al conectar y va firmado aquí dentro: es el reto de esta
    // conexión, y por eso este sobre no necesita otro. Lo que le faltaba era decir a quién
    // se lo estamos dando.
    // La llave de las señales, lista antes del primer saludo: la dice el saludo (signalbox.js).
    await this._signals.ready
    if (!this.token) throw new Error('identifyAs: not connected yet (no token)')
    const data = { op: 'identify', aud: this.audience, publickey, token: this.token, ts: Date.now() }
    const signed = await sign(data)
    const signature = typeof signed === 'string' ? signed : signed?.signature
    // «No pude firmar» y «se cayó la red» son cosas distintas, y se distinguen por el
    // `code`: la bóveda usa esto para saber si su llave de comunicación firma todavía, y
    // tragarse un fallo de red como si fuera lo primero la mandaría al camino equivocado.
    if (typeof signature !== 'string') {
      throw errorWithCode('identifyAs: sign() returned no signature', 'no-signature')
    }
    return this.identify({ data, signature, cert, acta, sign })
  }

  /**
   * @param {{ data: any, signature: string, cert?: any, acta?: any, sign?: (data: any) => Promise<any> }} envelope
   * @returns {Promise<{ publickey: string, queued_delivered: number }>}
   */
  identify ({ data, signature, cert, acta, sign }) {
    if (!data || !signature) throw new Error('identify requires {data, signature}')
    /** @type {Frame} */
    const msg = { type: 'identify', data, signature }
    if (this.app) msg.app = this.app
    if (!this.inbox) msg.inbox = false
    // Lo de la cola se acusa cuando ya está en la app (proxio ≥ 1.16.0; uno anterior lo ignora).
    msg.queueAck = true
    // "Una identidad": el proxio ata este token también al `profileId`, así escribirle a la PERSONA
    // llega a cualquiera de sus dispositivos. Ver acta-de-perfil.md.
    Object.assign(msg, this._membership({ cert, acta }))
    const done = /** @type {Promise<{ publickey: string, queued_delivered: number }>} */ (this._request(msg, 'identified'))
    // Mi identidad en el cable, para poder decirla en el saludo sin que la app la
    // repita. Se apunta al pedirlo y no al confirmarlo: si la identificación falla,
    // el saludo tampoco sale (el proxio no reparte a una conexión sin identidad).
    this.myPublickey = data.publickey
    // El socket local no necesita al proxio: arranca ya, sin esperar a que confirme.
    if (this._local && typeof sign === 'function' && data.publickey) this.startLocal({ publickey: data.publickey, sign }).catch(() => {})
    if (this._rtc && data.publickey) done.then(() => this._profileIce()).catch(() => {})
    if (this._accountMembers && data.publickey) done.then(() => this._startLanSignals()).catch(() => {})
    // Al identificarse se vacía la cola del proxio; DESPUÉS se pregunta a los demás aparatos de la
    // cuenta qué tienen para mí (cdn.js). Así lo de la cola ya cuenta como «lo tengo».
    if (this._accountMembers && data.publickey) done.then(() => this.cdnAsk()).catch((e) => this._emit('error', { type: 'cdn', code: codeOf(e) || 'cdn-ask-failed', error: e }))
    // ANUNCIAR LA LLAVE DE CIFRADO, y por detrás. Identificarse es lo que da dirección a
    // esta identidad; anunciar su llave es lo que hace que alguien pueda sellarle sin
    // haberla emparejado antes. Va después y sin bloquear, como TURN: esperar a esto
    // retrasaría el primer mensaje para ganar algo que solo hace falta cuando el OTRO
    // quiera escribirnos.
    if (typeof sign === 'function' && data.publickey && this.myEncPub) {
      done
        .then(() => this.announceEncPub({ publickey: data.publickey, encPub: /** @type {string} */ (this.myEncPub), sign: /** @type {SignFn} */ (sign) }))
        .catch((e) => {
          // Se dice en voz alta: sin anuncio nadie podrá sellarnos, y el síntoma llega
          // días después y del otro lado («no puedo escribirte»). Callarlo es justo el
          // fallo mudo que el ecosistema paga caro.
          this._emit('error', { type: 'encpub_announce_failed', error: e, code: codeOf(e) })
        })
    }
    return done
  }

  /**
   * El transporte del perfil, cuando llega después de crear el cliente (la identidad suele
   * estar lista más tarde que la conexión). Si ya hay identidad, pide el TURN enseguida.
   * @param {import('./index.js').ProfileTransport | null} transport
   */
  setTransport (transport) {
    this._transport = transport || null
    if (this.myPublickey) this._profileIce().catch(() => {})
  }

  /**
   * EL TURN DEL PERFIL (dueño, 2026-12-06: no hay TURN público). Pide credenciales cortas al
   * transporte del perfil, las pone como servidores ICE junto a los STUN y las renueva antes de
   * que caduquen. Afecta a las conexiones nuevas.
   *
   * Si no hay (sin TURN en el perfil, sin el permiso `transport`, sin emparejar) se sigue sin
   * relevo y se dice por `turn_unavailable` y en `stats()`. Eso no se arregla solo, así que no se
   * reintenta; lo demás (bóveda apagada, red) se reintenta a los 5 min.
   * @returns {Promise<boolean>} true si el relevo quedó activo
   */
  async _profileIce () {
    const ice = this._transport?.ice
    if (!this._rtc || typeof ice !== 'function') return false
    if (this._turnTimer) {
      clearTimeout(this._turnTimer)
      this._turnTimer = null
    }
    /** @param {() => void} fn @param {number} ms */
    const later = (fn, ms) => {
      this._turnTimer = setTimeout(() => { this._turnTimer = null; fn() }, ms)
      this._turnTimer.unref?.()
    }
    let res
    try {
      res = await ice()
      if (!res || !Array.isArray(res.iceServers) || !res.iceServers.length) {
        throw errorWithCode('transport: ice() gave no servers', 'no-turn')
      }
    } catch (err) {
      const code = codeOf(err) || null
      this._rtc.setIceServers(DEFAULT_ICE_SERVERS)
      const permanent = ['no-turn', 'no-transport-permission', 'not-paired', 'transport-incomplete', 'transport-unknown-provider'].includes(/** @type {string} */ (code))
      const retryAfterMs = permanent ? null : 5 * 60 * 1000
      this._turn = { active: false, code, retryAt: retryAfterMs ? Date.now() + retryAfterMs : null }
      this._emit('turn_unavailable', { code, retryAfterMs })
      if (retryAfterMs) later(() => { this._profileIce().catch(() => {}) }, retryAfterMs)
      return false
    }
    this._turn = { active: true, code: null, expiresAt: res.expires || null }
    // En Node el relevo va con su dirección IPv4 ya escrita (ver `pinTurnToIPv4`).
    const turnServers = await pinTurnToIPv4(res.iceServers)
    this._rtc.setIceServers([...turnServers, ...DEFAULT_ICE_SERVERS])
    // El primer intento de canal directo suele salir antes que estas credenciales (smoke
    // messenger-ladder, 2026-12-09: el mensaje llegaba a los 25 s, el TURN a los 30 s). Lo que ya
    // falló sin relevo se vuelve a negociar con él.
    this._retryStale()
    // Renovar con margen antes de que caduquen (mínimo 30 s entre renovaciones).
    later(() => { this._profileIce().catch(() => {}) }, Math.max(30000, (res.expires || 0) - Date.now() - 60000))
    return true
  }

  /** Vuelve a negociar los pares que fallaron con una lista de servidores ICE anterior. */
  _retryStale () {
    const stale = this._rtc?.takeStaleFailed() || []
    if (!stale.length) return
    for (const t of stale) this._rtcTried?.delete(t)
    this._upgradeDirect(stale)
  }

  /**
   * Los tokens de esta llave que el proxio le entregaría a `app` (los que dijeron en su saludo de
   * qué app son; ver `_tokenApps`).
   * @param {string} pubkey @param {string | null | undefined} app
   * @returns {string[]}
   */
  _tokensFor (pubkey, app) {
    const want = checkApp(app)
    /** @type {string[]} */
    const out = []
    for (const [t, pk] of this._tokenPubkeys) {
      if (!samePubkey(pk, pubkey) || !this._tokenApps.has(t)) continue
      const has = this._tokenApps.get(t)
      if (!want || !has || has === want) out.push(t)
    }
    return out
  }

  /**
   * Todos los tokens que se conocen de esta llave, de la app que sean: hacia ellos se sube de
   * escalón. Al que no dijo de qué app es se le pregunta, una vez, con un saludo que pide
   * respuesta (lo que llega del proxio trae la llave, `from_publickey`, pero no la app).
   * @param {string} pubkey
   * @returns {string[]}
   */
  _knownTokensOf (pubkey) {
    /** @type {string[]} */
    const out = []
    for (const [t, pk] of this._tokenPubkeys) {
      if (!samePubkey(pk, pubkey)) continue
      out.push(t)
      if (!this._tokenApps.has(t) && !this._appAsked.has(t) && this.myPublickey) {
        this._appAsked.add(t)
        this._helloSent.add(t)
        this._askHello(t)
      }
    }
    return out
  }

  /**
   * El token por el que mandar EN LUGAR de la pubkey: el único de esa llave para esa app, y con
   * canal directo abierto. Con dos (dos pestañas del messenger) no se elige: el proxio se lo da a
   * las dos.
   * @param {string} pubkey @param {string | null | undefined} app
   * @returns {string | null}
   */
  _directTokenFor (pubkey, app) {
    // El canal local primero: es el escalón 1, y su token puede no ser el del proxio.
    const lt = this._local?.tokenOf(pubkey)
    if (lt && this._tokensFor(pubkey, app).includes(lt)) return lt
    const tokens = this._tokensFor(pubkey, app)
    return tokens.length === 1 && this._directFor(tokens[0]) ? tokens[0] : null
  }

  /**
   * ESPERAR AL CANAL DIRECTO, solo para lo que no cabe por el proxio. Lo pequeño nunca espera
   * (sale por donde se pueda ahora); lo grande no tiene otro camino en vivo, así que se intenta
   * abrir y se espera un rato: WebRTC (directo o por el TURN del perfil) y Bluetooth.
   * @param {string} token
   * @param {number} [ms]
   * @returns {Promise<boolean>}
   */
  async _waitDirect (token, ms = DIRECT_WAIT_MS) {
    if (this._directFor(token)) return true
    // SIN `RTCPeerConnection` NO HAY A QUÉ ESPERAR (un service worker, un Node sin
    // `@dotrino/webrtc`): WebRTC sigue encendido (regla dura 2026-12-08) pero aquí no puede
    // negociar, y esperar 10 s a un canal que no va a abrirse solo retrasaba el siguiente escalón.
    const rtc = this._rtc && (await this._prepareWebRTC().then(() => resolvePeerConnection()).catch(() => null)) ? this._rtc : null
    if (!rtc && !this._ble?.available) return false
    if (this._ble?.available && !this._ble.isOpen(token)) this._ble.upgrade(token)
    if (rtc && !rtc.isOpen(token)) rtc.connect(token).catch(() => {})
    const end = Date.now() + ms
    while (Date.now() < end) {
      if (this._directFor(token)) return true
      await new Promise((resolve) => setTimeout(resolve, 100))
    }
    return !!this._directFor(token)
  }

  /**
   * LOS ALMACENES, EN ORDEN, Y SI NO EL PROXIO (dueño, 2026-12-15). Lo grande sin canal directo:
   *
   *   1. el TÚNEL del agente (`transport.tunnel()`, remote-agent: un servidor de esta máquina detrás
   *      de Cloudflare o ngrok), que es gratis;
   *   2. el BUZÓN del perfil (`transport.mailbox()`, su bucket S3);
   *   3. el PROXIO en partes, si cabe (25 MB en vivo, 8 MB en la cola);
   *   4. si nada sirve, `needs-direct-or-config` con lo que dijo cada escalón (`causes`).
   *
   * El mensaje se cifra con una llave nueva y se sube UNA vez; a cada destinatario le va por el
   * proxio un aviso sellado para él (URL, llave y hash). UN ESCALÓN QUE FALLA NO PARA EL ENVÍO: se
   * dice (`error` con `type: 'transport_step_failed'`) y se prueba el siguiente. Y si después quien
   * recibe no puede bajarlo, contesta (`mailbox-nack`) y se reenvía desde el escalón siguiente
   * (`_onMailboxNack`): el túnel se quitó una vez por fallar en silencio, y vuelve con esto.
   * Un escalón que no está configurado (`no-tunnel`, `no-mailbox`, `no-transport-permission`) se
   * salta sin avisar: no es un fallo.
   * @param {string[]} pks @param {any} payload @param {Measured} m
   * @param {{ peerEncPub?: string, pilar?: boolean, ephemeral?: boolean, quiet?: boolean, app?: string, id?: string }} [opts]
   * @param {number} [from]  el primer escalón que se prueba (índice en `STORE_STEPS`)
   * @param {Record<string, string | null>} [known]  el token de cada destinatario, si ya se sabe
   */
  async _sendViaMailbox (pks, payload, m, { peerEncPub, pilar = false, id, ...opts } = {}, from = 0, known = {}) {
    const transport = /** @type {any} */ (this._transport)
    // Sin id no se podría contestar «no pude bajarlo»: se le pone uno.
    const mid = id || randomId()
    // EL MISMO MENSAJE OTRA VEZ SUBE DE ESCALÓN (dueño, 2026-12-16: «que se garantice el salto en
    // falla»). Si la app lo reenvía porque no le acusaron (el aparato está conectado y no lo bajó),
    // a quien ya se le mandó por un almacén se le manda desde el siguiente: así salta aunque quien
    // recibe no conteste el «no pude bajarlo» (una versión vieja, o que se cayó a mitad).
    const prev = from === 0 && id ? this._bigSent.get(id) : undefined
    if (prev) {
      const again = pks.filter((pk) => [...prev.pks].some((p) => samePubkey(p, pk)))
      if (again.length) {
        const rest = pks.filter((pk) => !again.includes(pk))
        await this._sendViaMailbox(again, payload, m, { peerEncPub, pilar, id, ...opts }, prev.step + 1, known)
        if (rest.length) await this._sendViaMailbox(rest, payload, m, { peerEncPub, pilar, id, ...opts }, 0, known)
        return
      }
    }
    /** @type {any[]} lo que dijo cada escalón que no sirvió */
    const causes = []
    let rest = [...pks]
    for (let i = from; i < STORE_STEPS.length && rest.length; i++) {
      const step = STORE_STEPS[i]
      const fn = transport?.[step]
      if (typeof fn !== 'function') continue
      const use = rest.filter((pk) => !this._skips(pk, step))
      if (!use.length) continue
      let notice
      try {
        notice = await postToMailbox({ mailbox: () => fn.call(transport) }, m.whole, { fetchImpl: this._fetch, id: mid, idleMs: this._mailboxIdleMs })
      } catch (e) {
        const code = codeOf(e) || `${step}-failed`
        causes.push(Object.assign(e instanceof Error ? e : new Error(String(e)), { step, code }))
        if (!NOT_CONFIGURED.has(code)) this._emit('error', { type: 'transport_step_failed', step, code, to: use, id: mid, error: e })
        continue
      }
      await this.sendSealed(use, { ...notice, via: step, rid: this._instanceId }, { ...(peerEncPub ? { peerEncPub } : {}), pilar, ...opts, about: payload })
      this._keepBig(mid, { payload, m, opts: { ...(peerEncPub ? { peerEncPub } : {}), pilar, ...opts }, step: i, pks: use })
      rest = rest.filter((pk) => !use.includes(pk))
    }
    if (rest.length) await this._sendByProxyLast(rest, payload, m, { ...(peerEncPub ? { peerEncPub } : {}), pilar, id: mid, ...opts }, causes, known)
  }

  /**
   * El último escalón: el proxio en partes, por su token si está conectado (hasta 25 MB) o a la
   * cola por su llave (hasta 8 MB). Se mira que quepa para TODOS antes de mandar nada.
   * @param {string[]} pks @param {any} payload @param {Measured} m
   * @param {{ peerEncPub?: string, pilar?: boolean, ephemeral?: boolean, quiet?: boolean, app?: string, id?: string }} opts
   * @param {any[]} causes  lo que dijeron los escalones de antes
   * @param {Record<string, string | null>} known  el token de cada destinatario, si ya se sabe
   */
  async _sendByProxyLast (pks, payload, m, opts, causes, known) {
    const relayMax = m.bin ? RELAY_MAX_BYTES : RELAY_MAX_CHARS
    const queueMax = m.bin ? QUEUE_MAX_BYTES : QUEUE_MAX_CHARS
    const where = await Promise.all(pks.map(async (pk) => ({ pk, token: known[pk] || this._directTokenFor(pk, opts.app) || await this.locate(pk, { app: opts.app }) })))
    if (where.some(({ token }) => m.len > (token ? relayMax : queueMax))) {
      const e = needsDirectOrConfig(m.len, m.bin)
      const said = causes.filter((c) => !NOT_CONFIGURED.has(c.code)).map((c) => `${c.step}: ${c.message}`)
      if (said.length) e.message += ` (${said.join('; ')})`
      throw Object.assign(e, { causes, ...(causes.length ? { cause: causes[causes.length - 1] } : {}) })
    }
    const { peerEncPub, pilar, id, ...rest } = opts
    for (const { pk, token } of where) {
      if (token) await this.sendSealedTo(token, payload, { ...rest, peerPubkey: pk, peerEncPub, pilar, id, waited: true, noStores: true })
    }
    const queued = where.filter(({ token }) => !token).map(({ pk }) => pk)
    if (queued.length) await this._sendSealedByPubkey(queued, payload, m, { peerEncPub, pilar, ...rest })
  }

  /** ¿Se salta este escalón con este destinatario? (falló hace poco) @param {string} pk @param {string} step */
  _skips (pk, step) {
    const until = this._stepSkip.get(`${pk}|${step}`)
    if (!until) return false
    if (until > Date.now()) return true
    this._stepSkip.delete(`${pk}|${step}`)
    return false
  }

  /**
   * Guarda lo enviado por un almacén para poder reenviarlo si quien recibe no lo baja: una hora, y
   * como mucho `BIG_KEEP_BYTES` entre todos (sale lo más viejo).
   * @param {string} id @param {{ payload: any, m: Measured, opts: any, step: number, pks: string[] }} e
   */
  _keepBig (id, { payload, m, opts, step, pks }) {
    const now = Date.now()
    for (const [k, v] of this._bigSent) if (now - v.at > BIG_KEEP_MS) this._bigSent.delete(k)
    const prev = this._bigSent.get(id)
    const all = new Set([...(prev && prev.step === step ? prev.pks : []), ...pks])
    this._bigSent.delete(id)
    this._bigSent.set(id, { payload, m, opts, step, pks: all, at: now })
    let total = 0
    for (const v of this._bigSent.values()) total += v.m.len
    for (const [k, v] of this._bigSent) {
      if (total <= BIG_KEEP_BYTES || k === id) break
      this._bigSent.delete(k)
      total -= v.m.len
    }
  }

  /**
   * Quien recibió el aviso no pudo bajarlo (`mailbox-nack`): ese escalón se salta con él un rato
   * y el mensaje se le reenvía desde el siguiente. Si ya no se tiene (pasó la hora, o esta
   * instancia no lo mandó con este id), se dice: `error` con `type: 'send_failed'`.
   * @param {string} token  la conexión de quien contesta @param {any} nack @param {MessageMeta} meta
   */
  _onMailboxNack (token, nack, meta) {
    // De otra instancia con la misma llave (otra app del mismo navegador): no es nuestro.
    if (nack.rid !== this._instanceId) return
    const from = meta.fromPubkey
    const big = typeof nack.id === 'string' ? this._bigSent.get(nack.id) : undefined
    const pk = big ? [...big.pks].find((p) => samePubkey(p, from)) : undefined
    const step = big ? STORE_STEPS[big.step] : (STORE_STEPS.includes(nack.via) ? nack.via : null)
    if (step) this._stepSkip.set(`${pk || from}|${step}`, Date.now() + STEP_SKIP_MS)
    if (!big || !pk) {
      this._emit('error', { type: 'send_failed', id: nack.id, to: from, step, code: 'mailbox-nack-gone', remoteCode: nack.code })
      return
    }
    big.pks.delete(pk)
    if (!big.pks.size) this._bigSent.delete(nack.id)
    this._emit('error', { type: 'transport_step_failed', step, code: nack.code || 'mailbox-failed', to: [pk], id: nack.id, remote: true })
    this._sendViaMailbox([pk], big.payload, big.m, { ...big.opts, id: nack.id }, big.step + 1, { [pk]: token || null })
      .catch((e) => this._emit('error', { type: 'send_failed', id: nack.id, to: pk, code: codeOf(e) || 'send-failed', error: e }))
  }

  /**
   * DEJARON DE LLEGAR PARTES (Reassembler `onAsk`): se piden las que faltan a quien las selló, por su
   * conexión si se sabe y si no por su llave (la cola se lo da al volver). La app lo ve en `incoming`
   * (`asking`: el pedido que va). Sin saber quién selló no hay a quién pedir: se dice.
   * @param {{ id: string, sender: string, miss: number[], parts: number, got: number, asks: number }} info
   */
  _askParts (info) {
    const seen = this._incoming.get(`${info.sender}|${info.id}`)
    const pk = seen?.meta?.sealed ? seen.meta.fromPubkey : undefined
    if (seen) this._emit('incoming', seen.from, { id: info.id, got: info.got, of: info.parts, via: seen.meta.via || 'proxy', asking: info.asks }, seen.meta)
    if (!seen || !pk) {
      this._emit('error', { type: 'parts_ask_failed', id: info.id, code: 'no-sender' })
      return
    }
    const ask = { [PARTS_ASK_TAG]: { id: info.id, miss: info.miss } }
    const sent = seen.from ? this.sendSealedTo(seen.from, ask, { peerPubkey: pk, quiet: true }) :this.sendSealed([pk], ask, { quiet: true })
    sent.catch((e) => this._emit('error', { type: 'parts_ask_failed', id: info.id, code: codeOf(e) || 'send-failed', error: e }))
  }

  /**
   * Me piden partes de algo que mandé: se sellan otra vez para quien las pide y salen, solo si era
   * su destinatario. Si ya no las tengo (pasó la hora) o no era para él, se dice (`parts_ask_unknown`).
   * @param {string | null} from @param {any} opened @param {MessageMeta} meta
   */
  async _onPartsAsk (from, opened, meta) {
    const ask = readPartsAsk(opened)
    const sent = ask ? this._sentParts.get(ask.id) : undefined
    const pk = meta.fromPubkey
    const to = sent && pk ? sent.to.find((p) => samePubkey(p, pk)) : undefined
    if (!ask || !sent || !to) {
      this._emit('error', { type: 'parts_ask_unknown', from, id: ask?.id, code: !ask ? 'bad-parts-ask' : 'parts-gone' })
      return
    }
    try {
      const sealPiece = await this._sealerFor(sent.bin, await this.encPubOf(to), to, sent.pilar)
      for (const i of ask.miss) {
        if (i >= sent.pieces.length) continue
        const envelope = await sealPiece(sent.pieces[i])
        // Callado: quien pide partes está despierto, y el mensaje ya timbró.
        if (from) await this._sendPiece(from, envelope, to, true, true, { ringing: () => ({ quiet: true }) })
        else this._sendByPubkeyRaw([to], envelope, { quiet: true, keep: true })
      }
    } catch (e) {
      this._emit('error', { type: 'send_failed', id: ask.id, to, code: codeOf(e) || 'send-failed', error: e })
    }
  }

  /**
   * No se pudo bajar un aviso: se le dice a quien lo mandó, para que lo reenvíe por otro escalón.
   * @param {string} from @param {any} notice @param {MessageMeta} meta @param {unknown} e
   * @returns {Promise<boolean>} si salió el aviso
   */
  async _nackMailbox (from, notice, meta, e) {
    const pk = meta.fromPubkey
    if (!pk || !mailboxMessageId(notice) || typeof notice.rid !== 'string') return false
    const status = /** @type {any} */ (e)?.status
    try {
      await this.sendSealedTo(from, { t: MAILBOX_NACK_TAG, id: notice.id, rid: notice.rid, via: notice.via, code: codeOf(e) || 'mailbox-failed', ...(typeof status === 'number' ? { status } : {}) }, { peerPubkey: pk, quiet: true })
      return true
    } catch (_) { return false }
  }

  /**
   * Llegó un aviso del buzón: se baja, se comprueba y se entrega como si hubiera llegado por el
   * canal. El aviso llegó sellado: dice quién envía, y trae el hash y la llave de lo bajado.
   *
   * LO QUE YA SE TIENE NO SE BAJA OTRA VEZ (dueño, 2026-12-13: «se puso a cargar un archivo
   * fantasma que creería era uno que ya descargó»). Quien manda reintenta hasta que le acusan, y
   * cada reintento es otro aviso a otra subida: al abrir la app se bajaba el mismo video una vez
   * por reintento, con su «recibiendo…», para tirarlo al final por repetido. El aviso trae el id
   * del mensaje (`id`): si ya se está bajando, se deja; si la app dice que lo tiene (`hasMessage`,
   * que además lo acusa), también. Un aviso sin id (de antes de la 0.71.0) se baja como siempre.
   * @param {string} from @param {any} notice @param {MessageMeta} meta
   */
  async _fetchMailbox (from, notice, meta) {
    const mid = mailboxMessageId(notice)
    if (!mid) return this._downloadMailbox(from, notice, meta)
    const key = `${meta.senderEncPub || pubkeyKey(meta.fromPubkey || '') || from || ''}|${mid}`
    // Ya se está bajando (otra copia del mismo aviso): esta se acusa, la otra lleva el archivo.
    if (this._fetching.has(key)) return true
    this._fetching.add(key)
    try {
      if (await this._hasMessage?.(mid, from, meta)) return true
      return await this._downloadMailbox(from, notice, meta)
    } catch (e) {
      this._emit('error', { type: 'mailbox_failed', from, code: codeOf(e) || 'has-message-failed', error: e })
      return false
    } finally { this._fetching.delete(key) }
  }

  /**
   * @param {string} from @param {any} notice @param {MessageMeta} meta
   * @returns {Promise<boolean>} true si terminó (entregado, o un aviso que nunca va a bajar); false si
   *   falló por algo pasajero (la red), y el aviso de la cola no se acusa: vuelve en la próxima conexión.
   */
  async _downloadMailbox (from, notice, meta) {
    // LO QUE BAJA TAMBIÉN SE CUENTA (`incoming`), igual que las partes: sin esto, un archivo que
    // venía por el buzón no enseñaba ningún «recibiendo…» hasta llegar entero. En bloques de
    // 64 KiB (MAILBOX_PROGRESS_BLOCK) y no en bytes; el id sale del hash del aviso.
    const id = `mb-${String(notice.sha256 || notice.parts?.[0]?.sha256 || '').slice(0, 16)}`
    const blocks = (/** @type {number} */ n) => Math.ceil(n / MAILBOX_PROGRESS_BLOCK)
    const of = blocks(Number(notice.size) || 0) || 1
    let last = -1
    // POR DÓNDE VIENE, para que el chat lo diga (dueño, 2026-12-16: «que explique qué pasa con el
    // archivo, por qué no llega o cómo va llegando»): 'tunnel' o 'mailbox'.
    const via = notice.via === 'tunnel' ? 'tunnel' : 'mailbox'
    const progress = (/** @type {number} */ got) => {
      const b = Math.min(blocks(got), of)
      if (b === last || b === of) return
      last = b
      this._emit('incoming', from, { id, got: b, of, via }, meta)
    }
    progress(0)
    let payload
    try { payload = await fetchFromMailbox(notice, { fetchImpl: this._fetch, unpack, onProgress: progress, idleMs: this._mailboxIdleMs }) } catch (e) {
      const code = codeOf(e) || 'mailbox-failed'
      const status = /** @type {any} */ (e)?.status
      this._emit('error', { type: 'mailbox_failed', from, code, error: e })
      // SE LE DICE A QUIEN LO MANDÓ (dueño, 2026-12-15): lo reenvía por el siguiente escalón. Con
      // eso dicho, este aviso está terminado aunque el fallo fuera pasajero: ya no hace falta que
      // la cola lo vuelva a dar. Si no se pudo decir, como antes. `retrying` le dice al chat cuál
      // de los dos: «te lo vuelve a mandar por otro camino» o «no llegó».
      const told = await this._nackMailbox(from, notice, meta, e)
      this._emit('incoming', from, { id, got: Math.max(last, 0), of, failed: true, via, code, ...(typeof status === 'number' ? { status } : {}), retrying: told }, meta)
      if (told) return true
      return !mailboxTransient(e)
    }
    this._emit('incoming', from, { id, got: of, of, done: true, via }, meta)
    // Lo autentica el aviso, que llegó sellado: el hash y la llave venían dentro.
    this._handOpened(from, payload, { ...meta, viaMailbox: true })
    return true
  }



  /**
   * Consultar la config de Web Push del proxy.
   * @returns {Promise<import('./index.js').PushConfig>}
   */
  async getPushConfig () {
    const res = await this._request({ type: 'push-config' }, 'push-config')
    return { enabled: !!res.enabled, vapidPublicKey: res.vapidPublicKey || null }
  }

  /**
   * Activar Web Push ("timbre" para mensajes offline). Registra el Service
   * Worker, crea la PushSubscription (VAPID) y la registra en el proxy bajo la
   * MISMA publickey usada en `identify` (la del vault), con un sobre firmado por
   * el vault — igual patrón que identify.
   *
   * No usa el SDK de Firebase: solo Web Push estándar. El push no transporta
   * contenido de usuario; despierta al SW para que reconecte y baje la cola.
   *
   * Resolución del Service Worker (en orden):
   *   - `registration`: usa esa ServiceWorkerRegistration directamente.
   *   - `swPath`: registra ese archivo (apps sin SW propio).
   *   - ninguno: usa el SW ya registrado por la app (`navigator.serviceWorker.ready`).
   * Esto último es lo correcto para PWAs que ya tienen su propio SW (p.ej. con
   * vite-plugin-pwa/Workbox): inyectá los handlers de push en ese SW con
   * `importScripts` y llamá enablePush() sin swPath para no clobbear el scope.
   *
   * @param {import('./index.js').EnablePushOptions} opts
   * @returns {Promise<PushSubscription>}
   */
  async enablePush ({ publicKey, sign, account, vapidPublicKey, registration, swPath, swScope } = /** @type {any} */ ({})) {
    if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) {
      throw new Error('Service Worker is not supported in this environment')
    }
    if (typeof PushManager === 'undefined') {
      throw new Error('the Push API is not supported in this browser')
    }
    if (!publicKey || typeof sign !== 'function') {
      throw new Error('enablePush requires { publicKey, sign }')
    }
    if (!vapidPublicKey) {
      const cfg = await this.getPushConfig()
      if (!cfg.enabled || !cfg.vapidPublicKey) throw new Error('the proxy does not have Web Push enabled')
      vapidPublicKey = cfg.vapidPublicKey
    }
    let reg
    if (registration) {
      reg = registration
    } else if (swPath) {
      await navigator.serviceWorker.register(swPath, swScope ? { scope: swScope } : undefined)
      reg = await navigator.serviceWorker.ready
    } else {
      // PWA con SW propio: reutilizar el registrado por la app.
      reg = await navigator.serviceWorker.ready
    }
    let sub = await reg.pushManager.getSubscription()
    if (!sub) {
      sub = await reg.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: urlBase64ToUint8Array(vapidPublicKey)
      })
    }
    const subJson = typeof sub.toJSON === 'function' ? sub.toJSON() : sub
    // Con varias cuentas en el navegador, la suscripción es la misma para todas: `account` (el id
    // local del perfil) vuelve en el timbre, y el aviso abre la que recibió el mensaje.
    const data = { op: 'push-subscribe', publickey: publicKey, subscription: JSON.stringify(account ? { ...subJson, account } : subJson), ts: Date.now(), ...this._appField() }
    const signature = await normalizeSignature(sign, data)
    await this._request({ type: 'push-subscribe', data, signature }, 'push-subscribed')
    return sub
  }

  /**
   * Registrar el TOKEN DE PUSH de una app nativa (FCM en Android; APNs más adelante) bajo
   * esta pubkey, en vez de una PushSubscription del navegador. El proxy lo usa para el
   * mismo timbre sin contenido. Firma del vault, igual que enablePush.
   * @param {{ publicKey:string, sign:SignFn, token:string, kind?:'fcm' }} opts
   * @returns {Promise<{ kind: 'fcm', token: string }>}
   */
  async registerPushToken ({ publicKey, sign, token, kind = 'fcm' } = /** @type {any} */ ({})) {
    if (!publicKey || typeof sign !== 'function' || !token) throw new Error('registerPushToken requires { publicKey, sign, token }')
    const data = { op: 'push-subscribe', publickey: publicKey, subscription: JSON.stringify({ kind, token }), ts: Date.now(), ...this._appField() }
    const signature = await normalizeSignature(sign, data)
    await this._request({ type: 'push-subscribe', data, signature }, 'push-subscribed')
    return { kind, token }
  }

  /**
   * DESPIÉRTAME AQUÍ: el timbre de una bóveda que no vive conectada (la de una Lambda). Si
   * llega algo para la PERSONA de este acta y no hay nadie suyo conectado, el proxio guarda el
   * mensaje en la cola de siempre y hace un POST a `url`; la bóveda arranca, se identifica y
   * recibe lo encolado.
   *
   * Lo firma la llave que habla por la bóveda (su llave de comunicación), no la maestra, y el
   * `acta` es lo que prueba que esa llave es de la cuenta: el timbre se guarda para la cuenta
   * (`profileId`), que es a quien le escriben los servicios.
   *
   * `channel` (opcional): el canal donde la buscan quienes no saben su llave —quien entra con
   * usuario y contraseña—. Listarlo vacío también la despierta (`list()` devuelve `waking`).
   *
   * `self` (websocket-proxy ≥ 1.8.0): el timbre es de ESTA llave y no de la cuenta. Lo usa una
   * réplica que vive en una función: se identifica con su llave, y es a ella a la que le
   * escribe un servicio cuando la bóveda no contesta. Un proxio que no anuncia `wake-self` lo
   * guardaría para la cuenta y le quitaría el timbre a la bóveda, así que ahí no se manda.
   *
   * @param {{ publicKey:string, sign:SignFn, url:string, acta:object, channel?:string, self?:boolean }} opts
   * @returns {Promise<{ kind: 'wake', url: string, profile: string | null }>}
   */
  async registerWake ({ publicKey, sign, url, acta, channel, self = false } = /** @type {any} */ ({})) {
    if (!publicKey || typeof sign !== 'function' || !url || !acta) throw errorWithCode('registerWake requires { publicKey, sign, url, acta }', 'bad-args')
    if (self && channel) throw errorWithCode('registerWake: a self wake has no channel', 'bad-args')
    if (self && !(Array.isArray(this.caps) && this.caps.includes('wake-self'))) throw errorWithCode('registerWake: this proxy does not support a wake for the device key (needs websocket-proxy >= 1.8.0)', 'no-wake-self-support')
    const data = { op: 'push-subscribe', publickey: publicKey, subscription: JSON.stringify({ kind: 'wake', url, ...(channel ? { channel } : {}), ...(self ? { self: true } : {}) }), ts: Date.now() }
    const signature = await normalizeSignature(sign, data)
    const r = await this._request({ type: 'push-subscribe', data, signature, ...this._membership({ acta }) }, 'push-subscribed')
    return { kind: 'wake', url, profile: r?.publickey || null }
  }

  /**
   * Desactivar Web Push: cancela la PushSubscription local y la borra del proxy.
   * @param {import('./index.js').DisablePushOptions} opts
   */
  async disablePush ({ publicKey, sign, registration, swPath } = /** @type {any} */ ({})) {
    if (typeof navigator !== 'undefined' && 'serviceWorker' in navigator) {
      try {
        const reg = registration ||
          (swPath ? await navigator.serviceWorker.getRegistration(swPath)
                  : await navigator.serviceWorker.ready)
        const sub = reg && await reg.pushManager.getSubscription()
        if (sub) await sub.unsubscribe()
      } catch (_) { /* best-effort local */ }
    }
    if (publicKey && typeof sign === 'function') {
      const data = { op: 'push-unsubscribe', publickey: publicKey, ts: Date.now(), ...this._appField() }
      const signature = await normalizeSignature(sign, data)
      await this._request({ type: 'push-unsubscribe', data, signature }, 'push-unsubscribed')
    }
  }

  /**
   * Programar un push a la PROPIA pubkey (auto-recordatorio). El proxy lo
   * dispara a la hora indicada, aunque la app esté cerrada (vía el SW). Es
   * self-only: el target es siempre la pubkey que firma (no se puede programar
   * a terceros). One-shot (`when`) o recurrente (`cron` + `tz`).
   *
   * `payload` (título, texto, a dónde lleva) NO SE LE MANDA AL PROXIO: se queda en este navegador y
   * al proxio va una referencia al azar (`reminders.js`). Lanza `no-local-store` donde no hay Cache API.
   *
   * @param {import('./index.js').SchedulePushOptions} opts
   * @returns {Promise<{ jobId:number, nextFire:number }>}
   */
  async schedulePush ({ publicKey, sign, when, cron, tz, payload } = /** @type {any} */ ({})) {
    if (!publicKey || typeof sign !== 'function') throw new Error('schedulePush requires { publicKey, sign }')
    /** @type {{ cron?: string, tz?: string, fireAt?: number, payload?: object }} */
    const spec = {}
    if (cron) {
      spec.cron = cron
      if (tz) spec.tz = tz
    } else {
      const fireAt = when instanceof Date ? when.getTime() : Number(when)
      if (!Number.isFinite(fireAt)) throw new Error('schedulePush requires { when } (Date|ms) or { cron }')
      spec.fireAt = fireAt
    }
    const ref = payload ? globalThis.crypto.randomUUID() : null
    if (ref && payload) {
      await keepReminder(ref, { jobId: null, once: !cron, payload })
      spec.payload = { ref }
    }
    // La app va firmada, como en enablePush: el recordatorio suena solo en ella (proxio ≥ 1.9.0;
    // uno más viejo la ignora y suena en todas, como antes).
    const data = { op: 'schedule-push', publickey: publicKey, spec: JSON.stringify(spec), ts: Date.now(), ...this._appField() }
    const signature = await normalizeSignature(sign, data)
    let res
    try { res = await this._request({ type: 'schedule-push', data, signature }, 'push-scheduled') } catch (e) {
      if (ref) await dropReminder(ref)
      throw e
    }
    if (ref && payload) await keepReminder(ref, { jobId: res.jobId, once: !cron, payload })
    return { jobId: res.jobId, nextFire: res.nextFire }
  }

  /**
   * Cancelar un push programado propio.
   * @param {{ publicKey: string, sign: SignFn, jobId: number }} opts
   */
  async cancelScheduledPush ({ publicKey, sign, jobId } = /** @type {any} */ ({})) {
    if (!publicKey || typeof sign !== 'function') throw new Error('cancelScheduledPush requires { publicKey, sign }')
    const data = { op: 'cancel-push', publickey: publicKey, jobId, ts: Date.now() }
    const signature = await normalizeSignature(sign, data)
    const res = await this._request({ type: 'cancel-push', data, signature }, 'push-canceled')
    await forgetReminder(jobId)
    return res.jobId
  }

  /**
   * Listar los push programados propios.
   * @param {{ publicKey: string, sign: SignFn }} opts
   * @returns {Promise<import('./index.js').ScheduledPush[]>}
   */
  async listScheduledPushes ({ publicKey, sign } = /** @type {any} */ ({})) {
    if (!publicKey || typeof sign !== 'function') throw new Error('listScheduledPushes requires { publicKey, sign }')
    const data = { op: 'list-pushes', publickey: publicKey, ts: Date.now() }
    const signature = await normalizeSignature(sign, data)
    const res = await this._request({ type: 'list-pushes', data, signature }, 'push-list')
    // Lo que dice cada uno está aquí; el proxio solo tiene la referencia.
    return Promise.all((res.jobs || []).map(async (/** @type {any} */ j) => {
      const mine = typeof j.payload?.ref === 'string' ? await readReminder(j.payload.ref) : null
      return mine ? { ...j, payload: mine.payload } : j
    }))
  }

  /**
   * Tear down the logical pair with a peer (both sides get notified).
   * @param {string} targetToken
   * @returns {Promise<Frame>}
   */
  async disconnectFrom (targetToken) {
    return this._request(
      { type: 'disconnect', target: targetToken },
      'disconnect_confirmation', 'target'
    )
  }

  /**
   * Public key in JWK string form, useful as a stable identity.
   * @returns {Promise<string>}
   */
  getPublicKey () {
    return getPublicKeyJwk()
  }

  /**
   * Sign arbitrary data with the local private key (base64 signature).
   * @param {any} data
   * @returns {Promise<string>}
   */
  sign (data) {
    return signData(data)
  }

  // ---------- internals ----------

  _open () {
    registerTransport(this)
    // El intento anterior, si sigue a medio abrir, se suelta: sus eventos tardíos ya se
    // ignoran (`ws !== this.ws`), pero el socket quedaría abierto sin dueño.
    const prev = this.ws
    if (prev && prev.readyState === 0 /* CONNECTING */) {
      this.ws = null   // antes de cerrarlo: su `close` ya no es de este cliente
      try { prev.close() } catch (_) {}
    }
    const ws = new WebSocket(this.url)
    // Las tramas binarias (binpack.js) llegan como ArrayBuffer: un Blob obligaría a leerlas
    // de forma asíncrona y desordenaría lo que llega detrás.
    try { ws.binaryType = 'arraybuffer' } catch (_) {}
    this.ws = ws
    const openTimer = this.connectTimeout > 0 ? setTimeout(() => this._onConnectTimeout(ws), this.connectTimeout) : null
    openTimer?.unref?.()
    // `ws !== this.ws` ⇒ es un socket que ya abandonamos (p.ej. por heartbeat
    // muerto). Ignoramos sus eventos tardíos para no disparar reconexiones dobles.
    ws.addEventListener('open', () => {
      if (openTimer) clearTimeout(openTimer)
      if (ws !== this.ws) return
      this._connected = true
      this._reconnectAttempts = 0
      this._emit('connect')
      this._startHeartbeat()
    })
    ws.addEventListener('message', (ev) => {
      if (ws !== this.ws) return
      this._noteActivity()           // cualquier frame entrante prueba que está vivo
      this._traffic.frame('in', utf8Length(ev.data))
      this._handleFrame(ev.data)
    })
    ws.addEventListener('error', (err) => {
      if (ws !== this.ws) return
      this._emit('error', { type: 'transport', error: err })
      if (this._connectReject) {
        this._connectReject(err)
        this._connectResolve = null
        this._connectReject = null
      }
    })
    ws.addEventListener('close', (ev) => {
      if (openTimer) clearTimeout(openTimer)
      if (ws !== this.ws) return
      this._stopHeartbeat()
      const wasConnected = this._connected
      this._connected = false
      this._emit('disconnect', { code: ev.code, reason: ev.reason })
      // Reconectar ante cualquier cierre del servidor (incluido code 1000 de un
      // restart limpio del proxy): los cierres INTENCIONALES del cliente ya
      // tienen autoReconnect=false (puesto por close()), así que este guard no
      // filtra desconexiones pedidas por la app. Sin esto, un restart del proxy
      // deja a clientes de larga duración (bots, apps abiertas) zombis para siempre.
      //
      // Y TAMBIÉN CUANDO EL INTENTO NI LLEGÓ A ABRIRSE (`reintentando`). Ese era el
      // agujero, y costó 36 horas de bóveda muda el 2026-09-16: un socket que falla al
      // conectar cierra con `_connected` en false, así que con solo `wasConnected` no se
      // programaba el siguiente intento. O sea que el cliente hacía UN reintento —el de
      // la caída— y si ese caía en un momento en que la red seguía mal, se rendía para
      // siempre, en silencio y con `maxReconnectAttempts` en 100000. Justo el caso normal:
      // cuando se cae la red, el primer reintento a los pocos segundos tampoco encuentra a
      // nadie.
      //
      // Los eventos que se veían: `disconnect reconnecting#1 disconnect` y nada más.
      //
      // `_reconnectAttempts` vuelve a 0 al abrir, así que esto NO convierte un `connect()`
      // inicial fallido en un bucle de fondo: ahí vale 0 y la promesa se rechaza como
      // siempre.
      const retrying = this._reconnectAttempts > 0
      if ((wasConnected || retrying) && this.autoReconnect) {
        this._scheduleReconnect()
      }
    })
  }

  // El intento no abrió ni falló a tiempo: se suelta y se trata como un cierre fallido.
  /** @param {WebSocket} ws */
  _onConnectTimeout (ws) {
    if (ws !== this.ws || this._connected) return
    this.ws = null   // a partir de acá, los eventos tardíos de `ws` se ignoran
    try { ws.close() } catch (_) {}
    const err = errorWithCode(`could not open the connection to ${this.url} in ${Math.round(this.connectTimeout / 1000)}s`, 'CONNECT_TIMEOUT')
    this._emit('error', { type: 'connect_timeout', error: err })
    if (this._connectReject) {
      this._connectReject(err)
      this._connectResolve = null
      this._connectReject = null
    }
    // Lo mismo que en `close`: se sigue reintentando solo si esto ya era un reintento. Un
    // `connect()` inicial que no abre se rechaza y ya.
    if (this._reconnectAttempts > 0 && this.autoReconnect) this._scheduleReconnect()
  }

  // ---------- heartbeat ----------

  _startHeartbeat () {
    if (!this.enableHeartbeat) return
    this._stopHeartbeat()
    this._hbTimer = setInterval(() => this._heartbeatTick(), this.heartbeatInterval)
  }

  _stopHeartbeat () {
    if (this._hbTimer) { clearInterval(this._hbTimer); this._hbTimer = null }
    if (this._hbDeadTimer) { clearTimeout(this._hbDeadTimer); this._hbDeadTimer = null }
  }

  // Llamado en cada frame entrante: si estábamos esperando un pong, llegó algo ⇒ vivo.
  _noteActivity () {
    if (this._hbDeadTimer) { clearTimeout(this._hbDeadTimer); this._hbDeadTimer = null }
  }

  _heartbeatTick () {
    if (!this._connected || !this.ws) return
    if (this._hbDeadTimer) return // ya hay un ping en vuelo esperando respuesta
    try { const ping = JSON.stringify({ type: 'ping' }); this.ws.send(ping); this._traffic.frame('out', ping.length) }
    catch (_) { this._onHeartbeatDead(); return }
    this._hbDeadTimer = setTimeout(() => this._onHeartbeatDead(), this.heartbeatTimeout)
  }

  // No llegó respuesta al ping ⇒ conexión half-open. Abandonamos el socket y
  // forzamos la reconexión sin esperar el `close` (que en half-open puede no llegar).
  _onHeartbeatDead () {
    this._stopHeartbeat()
    const dead = this.ws
    this.ws = null  // a partir de acá, los eventos tardíos de `dead` se ignoran
    const wasConnected = this._connected
    this._connected = false
    this._emit('error', { type: 'heartbeat_timeout' })
    this._emit('disconnect', { code: 4000, reason: 'heartbeat timeout' })
    try { if (dead) dead.close() } catch (_) {}
    if (wasConnected && this.autoReconnect) this._scheduleReconnect()
  }

  _scheduleReconnect () {
    if (this._reconnectAttempts >= this.maxReconnectAttempts) {
      this._emit('reconnect_failed', this._reconnectAttempts)
      return
    }
    this._reconnectAttempts++
    this._emit('reconnecting', this._reconnectAttempts, this.maxReconnectAttempts)
    this._reconnectTimer = setTimeout(() => this._open(), this._reconnectWait(this._reconnectAttempts))
    // UN REINTENTO PENDIENTE NO MANTIENE VIVO EL PROCESO. Desde que se reintenta de verdad
    // —antes la cadena se cortaba sola al primer fallo—, este temporizador basta para que un
    // programa de Node que se olvidó de cerrar el cliente no termine nunca. Lo de siempre:
    // esto es mantenimiento de fondo, y quién se va es decisión de la app. En el navegador
    // `unref` no existe y no hace falta.
    this._reconnectTimer.unref?.()
  }

  // Cuánto esperar antes del intento `attempt` (1, 2, 3…): `reconnectDelay` como mínimo, más
  // un azar dentro de una ventana que se dobla en cada intento hasta `reconnectMaxDelay`.
  // Con los valores por defecto: 3–6 s, 3–9 s, 3–15 s, 3–27 s y de ahí 3–33 s. El mínimo
  // fijo es para el caso normal (una caída corta de la red), que vuelve enseguida; el azar
  // reparte a los que se cayeron juntos.
  /** @param {number} attempt @returns {number} */
  _reconnectWait (attempt) {
    const base = Math.max(0, this.reconnectDelay)
    const window = Math.min(Math.max(0, this.reconnectMaxDelay), base * 2 ** Math.max(0, attempt - 1))
    return base + Math.random() * window
  }

  /** @param {string | ArrayBuffer | Uint8Array} raw */
  _handleFrame (raw) {
    /** @type {Frame} */
    let data
    if (typeof raw === 'string') {
      try { data = JSON.parse(raw) } catch (e) {
        this._emit('error', { type: 'parse_error', error: e })
        return
      }
    } else {
      // Trama binaria: la cabecera de siempre y el `message` en crudo.
      try {
        const { header, body } = decodeFrame(raw)
        data = { ...header, message: body }
      } catch (e) {
        this._emit('error', { type: 'parse_error', code: codeOf(e) || 'bad-frame', error: e })
        return
      }
    }
    const { type } = data
    switch (type) {
      case 'connected':
        // `instance` es el identificador de esta conexión, ya cualificado por
        // nodo: se le puede escribir desde cualquier proxio de la malla. Es el
        // mismo valor que `token` (el nombre histórico), pero ya NO es un código
        // de 4 caracteres para dictar — para eso está `requestPairingCode()`.
        this.instance = data.instance || data.token
        this.node = data.node || null
        // Los nodos que conoce este proxio. Sirve para los descubrimientos que
        // son de TODO el ecosistema y no tienen dueño natural (la lista pública
        // de salas): se pregunta en cada nodo y se mezcla, en vez de designar a
        // uno como árbitro. Son públicos: van en cada instancia y en /peers.
        const peers = Array.isArray(data.peers) ? data.peers : []
        this.peers = peers
        // QUÉ SABE HACER ESTE PROXIO, dicho por él al conectar (§14: una incompatibilidad
        // que no se anuncia se vive como silencio). `caps` ausente = proxio anterior a que
        // esto existiera: no se da por hecho nada, se pregunta igual y contesta la
        // pregunta.
        this.protocol = Number.isInteger(data.protocol) ? data.protocol : null
        this.caps = Array.isArray(data.caps) ? data.caps : null
        /** Este nodo + los que conoce, sin repetidos. */
        this.knownNodes = /** @type {string[]} */ ([this.node, ...peers].filter((n, i, a) => n && a.indexOf(n) === i))
        this.token = /** @type {string} */ (this.instance)
        // Antes de avisar a la app: si ella también llama `identifyAs` al oír `token`, se
        // encuentra la identificación ya en marcha y no firma dos veces.
        this._reidentify()
        this._emit('token', this.token)
        if (this._connectResolve) {
          this._connectResolve(/** @type {string} */ (this.token))
          this._connectResolve = null
          this._connectReject = null
        }
        break
      case 'message': {
        const { from, message, timestamp, from_publickey, queued, queued_at, qid } = data
        const ack = this._queueAckFor(qid)
        try { this._onProxyMessage(from, message, timestamp, from_publickey, queued, queued_at, ack) }
        finally { ack?.release() }
        break
      }
      case 'disconnected':
        // El token muere con la conexión y no se recicla: lo aprendido de él deja de
        // valer en el acto. Guardarlo «por si vuelve» sería sellarle a quien ya no está.
        this.forgetToken(data.token)
        this._emit('peer_disconnected', data.token, data.channel || null)
        if (this._rtc && data.token) this._rtc.closePeer(data.token)
        if (this._ble && data.token) this._ble.closePeer(data.token)
        this._resolvePending(data, 'token')
        break
      case 'joined':
        this._emit('channel_joined', data.channel, data.token)
        break
      case 'left':
        this._emit('channel_left', data.channel, data.token)
        break
      case 'published':
      case 'unpublished':
      case 'watched':
      case 'unwatched':
      case 'channel_list':
      case 'channels_list':
      case 'channel_count':
      case 'disconnect_confirmation':
      case 'message_sent':
        this._tokenFailed(data)
        this._resolvePending(data, type)
        break
      case 'identified':
      case 'push-config':
      case 'push-subscribed':
      case 'push-unsubscribed':
      case 'push-scheduled':
      case 'push-canceled':
      case 'push-list':
      case 'pair-code':
      case 'pair-redeem':
      case 'encpub-announced':
      case 'enc-lookup':
      case 'acta-get':
      case 'acta-put':
      case 'node-claim':
        this._resolvePending(data, type)
        break
      case 'error':
        this._emit('error', {
          type: 'server',
          error: data.error,
          // El código es el contrato; la frase es para las personas (CONVENCIONES §8.1).
          code: data.code || null,
          id: data.id,
          messageId: data.messageId,
          limit_level: data.limit_level,
          limit_type: data.limit_type,
          retry_after_ms: data.retry_after_ms,
          operation: data.operation
        })
        this._rejectPending(data)
        break
      case 'warning':
        // EL PROXIO AVISA DE ALGO MAL EN LO QUE MANDÓ ESTA PIEZA, sin cortarlo (p. ej. `app-required`:
        // un mensaje por pubkey que no dice a qué app va). Se dice en la consola para que se arregle.
        console.warn(`[proxy-client] proxy warning ${data.code || ''}: ${data.message || ''}`)
        this._emit('warning', { code: data.code || null, message: data.message || '', to: data.to || null, type: data.msgType || null })
        break
      case 'abuse_notice':
        this._emit('abuse_notice', {
          from: data.from,
          operation: data.operation,
          severity: data.severity,
          timestamp: data.timestamp
        })
        break
      case 'pong':
        // keepalive: la actividad ya se registró en _noteActivity; nada más que hacer.
        break
      default:
        this._emit('unknown', data)
    }
  }

  /**
   * Un mensaje que trae el proxio. `ack`: el acuse de la cola, si vino de ella con `qid`; quien
   * termina después (abrir el sobre, el buzón, las partes) lo retiene (`hold`) y lo suelta al terminar.
   * @param {string} from @param {any} message @param {any} timestamp @param {any} from_publickey
   * @param {any} queued @param {any} queued_at @param {QueueAck | null} ack
   */
  _onProxyMessage (from, message, timestamp, from_publickey, queued, queued_at, ack) {
    let parsed = null
    if (typeof message === 'string') {
      try { parsed = JSON.parse(message) } catch (_) { parsed = null }
    }
    this._traffic.peer('in', 'proxy', { token: from || null, pubkey: from_publickey || this._tokenPubkeys.get(from) || null }, utf8Length(message))
    // DE QUIÉN ES ESTE TOKEN, dicho por el proxio: `from_publickey` es la llave con la que esa
    // conexión se identificó (firmado), más fiable que un saludo, que no autentica. Sin esto un
    // token solo se conocía por el saludo, y si el saludo no llegaba (dos proxios federados) la
    // política de canal directo (`acceptDirectFrom`) no lo reconocía: la otra punta se quedaba
    // «negociando WebRTC» para siempre (dueño, 2026-12-06, la tablet con la terminal).
    if (typeof from === 'string' && from && typeof from_publickey === 'string' && from_publickey && !this._tokenPubkeys.has(from)) {
      this._tokenPubkeys.set(from, from_publickey)
    }
    // Las señales del canal directo no suben a la app: cerradas, o en claro de un cliente de antes.
    if (parsed && parsed.t === SIGNAL_TAG) {
      this._signals.receive(from, parsed, (f, body) => { this._onSignal(f, body) })
      return
    }
    if (this._onSignal(from, parsed)) return
    // El saludo se atiende AQUÍ, antes de `_deliver`: es del transporte y no sube a
    // la app, así que `requireSealed` no lo ve pasar ni tiene que hacerle una
    // excepción.
    if (parsed && parsed.t === HELLO_TAG) {
      this._onHello(from, parsed)
      return
    }
    // El CDN de la cuenta (cdn.js): también del transporte.
    if (parsed && parsed.t === CDN_TAG) {
      this._onCdn(from, from_publickey, parsed)
      return
    }
    if (this._accountMembers) {
      this._cdnNoteSeen(message, from_publickey)
      if (typeof from_publickey === 'string' && from_publickey) this._cdnKeepReceived(message, from_publickey)
    }
    ack?.hold()
    this._deliver(from, parsed ?? message, {
      raw: message, timestamp, via: 'proxy',
      fromPubkey: from_publickey || null,
      queued: !!queued,
      queuedAt: queued_at || null,
      ...(ack ? { queueAck: ack } : {})
    }).finally(() => ack?.release())
  }

  /**
   * El acuse de un mensaje de la cola, una sola vez. Sin `qid` (proxio anterior a 1.16.0, o no vino
   * de la cola), nada que acusar.
   * @param {unknown} qid @returns {QueueAck | null}
   */
  _queueAckFor (qid) {
    if (typeof qid !== 'number') return null
    let holds = 1
    let over = false
    return {
      hold: () => { holds++ },
      release: () => { if (--holds > 0 || over) return; over = true; this._ackQueued(qid) },
      keep: () => { over = true }
    }
  }

  /** Los acuses salen juntos, en un frame. Si la conexión ya cayó, no salen: el proxio lo vuelve a dar. @param {number} qid */
  _ackQueued (qid) {
    this._ackIds.push(qid)
    if (this._ackTimer) return
    this._ackTimer = setTimeout(() => {
      const ids = this._ackIds
      this._ackIds = []
      this._ackTimer = null
      try { this._sendRaw({ type: 'queue-ack', ids }) } catch (_) { /* sin conexión: el proxio lo entrega otra vez */ }
    }, 50)
  }

  /** Una señal de WebRTC o de Bluetooth. @param {string} from @param {any} parsed @returns {boolean} si lo era */
  _onSignal (from, parsed) {
    if (this._rtc && parsed && parsed.t === RTC_TAG) {
      // En Node la implementación se carga perezosa: una oferta que llega antes la necesita.
      const rtc = this._rtc
      if (resolvePeerConnection()) rtc.handleIncoming(from, parsed)
      else this._prepareWebRTC().then(() => rtc.handleIncoming(from, parsed)).catch(() => {})
      return true
    }
    // La señalización del Bluetooth tampoco sube a la app, haya Bluetooth o no.
    if (parsed && parsed.t === BLE_TAG) {
      this._ble?.handleIncoming(from, parsed)
      return true
    }
    return false
  }

  /** ¿Conectado al proxio? Una sola fuente: la lee `_sendRaw` y la escalera (route.decision.js). */
  _proxyOpen () { return !!this.ws && this.ws.readyState === WebSocket.OPEN }

  /** @param {Frame} frame */
  _sendRaw (frame) {
    const ws = this.ws
    if (!ws || !this._proxyOpen()) {
      throw errorWithCode('WebSocket not connected', 'NOT_CONNECTED')
    }
    if (frame.message instanceof Uint8Array) {
      const { message, ...header } = frame
      const bytes = encodeFrame(header, message)
      ws.send(bytes)
      this._countOut(frame, bytes)
      return
    }
    const text = JSON.stringify(frame)
    ws.send(text)
    this._countOut(frame, text)
  }

  /**
   * Cuenta un frame que sale por el proxio, y a quién iba.
   * @param {Frame} frame
   * @param {string | Uint8Array} text
   */
  _countOut (frame, text) {
    this._traffic.frame('out', utf8Length(text))
    if (typeof frame.message !== 'string' && !(frame.message instanceof Uint8Array)) return
    const bytes = utf8Length(frame.message)
    for (const token of Array.isArray(frame.to) ? frame.to : []) {
      this._traffic.peer('out', 'proxy', { token, pubkey: this._tokenPubkeys.get(token) || null }, bytes)
    }
    for (const pubkey of Array.isArray(frame.to_publickey) ? frame.to_publickey : []) {
      this._traffic.peer('out', 'proxy', { pubkey }, bytes)
    }
  }

  /**
   * ESTADÍSTICAS DE RED: cuánto entró y salió, por conexión, y por qué camino.
   *
   * `route` es por dónde va AHORA cada conexión: `proxy`, `connecting` (por el proxio
   * mientras se negocia WebRTC), `direct` o `turn` (WebRTC, sin o con relevo), `webrtc`
   * (canal abierto sin poder saber cuál) o `failed` (WebRTC no salió: sigue por el proxio).
   * Los bytes van separados por el camino por el que pasaron de verdad.
   *
   * Los bytes son de payload (UTF-8), no del cable: las cabeceras de TLS/DTLS no se ven
   * desde aquí.
   *
   * @returns {Promise<TransportStats>}
   */
  async stats () {
    const t = this._traffic
    const routes = this._rtc ? await this._rtc.describe() : new Map()
    // Un canal de Bluetooth abierto manda sobre un WebRTC que no salió o va por TURN (§1).
    if (this._ble) {
      for (const [tok, r] of this._ble.describe()) {
        const cur = routes.get(tok)
        if (r === 'bluetooth' ? cur !== 'direct' : !cur) routes.set(tok, r)
      }
    }
    const peers = [...t.peers.values()].map((p) => {
      const pubkey = p.pubkey || (p.token && this._tokenPubkeys.get(p.token)) || null
      const rtc = p.token ? routes.get(p.token) : null
      return {
        token: p.token,
        pubkey,
        route: rtc && rtc !== 'failed' && rtc !== 'connecting' ? rtc : (rtc || 'proxy'),
        bytesIn: { ...p.bytesIn },
        bytesOut: { ...p.bytesOut },
        msgsIn: p.msgsIn,
        msgsOut: p.msgsOut,
        firstAt: p.firstAt,
        lastAt: p.lastAt
      }
    }).sort((a, b) => b.lastAt - a.lastAt)
    return {
      url: this.url,
      app: this.app,
      node: this.node || null,
      token: this.token,
      publickey: this.myPublickey,
      connected: this._connected,
      webrtc: !!this._rtc,
      bluetooth: !!this._ble?.available,
      // El relevo: null si nunca se pidió; si no, activo o por qué no (`code`, `retryAt`).
      turn: this._turn ? { ...this._turn } : null,
      lanSignals: this._lanSig ? { ...this._lanSig.stats, peers: this._lanSig.peers.size } : null,
      since: t.since,
      proxy: { ...t.proxy },
      peers
    }
  }

  /**
   * @param {Frame} frame
   * @param {string} expectedType
   * @param {string} [channelKey]
   * @returns {Promise<Frame>}
   */
  _request (frame, expectedType, channelKey) {
    return new Promise(/** @param {(data: Frame) => void} resolve @param {(e: unknown) => void} reject */ (resolve, reject) => {
      const id = `req_${this._nextId++}`
      const out = { ...frame, id }
      const timer = setTimeout(() => {
        this._pending.delete(id)
        reject(errorWithCode(`Timeout waiting for ${expectedType}`, 'REQUEST_TIMEOUT'))
      }, 10000)
      this._pending.set(id, { resolve, reject, timer, expectedType, channelKey })
      try {
        this._sendRaw(out)
      } catch (e) {
        clearTimeout(timer)
        this._pending.delete(id)
        reject(e)
      }
    })
  }

  /** @param {Frame} data @param {string} actualType */
  _resolvePending (data, actualType) {
    const id = data.id
    const entry = id ? this._pending.get(id) : undefined
    if (!id || !entry) return
    if (entry.expectedType && entry.expectedType !== actualType) return
    clearTimeout(entry.timer)
    this._pending.delete(id)
    entry.resolve(data)
  }

  /** @param {Frame} data */
  _rejectPending (data) {
    const id = data.id
    const entry = id ? this._pending.get(id) : undefined
    if (!id || !entry) return
    clearTimeout(entry.timer)
    this._pending.delete(id)
    // Con su `code`: quien llama distingue los casos por él, no por la frase (que el proxio
    // puede cambiar o traducir). Antes se perdía aquí y solo quedaba comparar el texto.
    const e = /** @type {Error & { code: string, status?: number, retryAfterMs?: number }} */ (errorWithCode(data.error || 'Server error', data.code || null))
    // «Ahora no» (429) y cuánto esperar, cuando el proxio lo dice.
    if (data.status) e.status = data.status
    if (data.retry_after_ms) e.retryAfterMs = data.retry_after_ms
    entry.reject(e)
  }

  /** @param {string} event @param {...any} args */
  _emit (event, ...args) {
    const set = this._handlers.get(event)
    if (!set) return
    for (const h of set) {
      try { h(...args) } catch (e) { console.error('handler error', e) }
    }
  }
}

// El callback de firma del vault devuelve `string` o `{ signature }` (id.signData
// devuelve un objeto). Normalizamos a string base64.
/**
 * @param {SignFn} sign
 * @param {any} data
 * @returns {Promise<string>}
 */
async function normalizeSignature (sign, data) {
  const out = await sign(data)
  const sig = typeof out === 'string' ? out : (out && out.signature)
  if (!sig) throw new Error('sign() must return a base64 signature (a string or {signature})')
  return sig
}

// Convierte la VAPID pública (base64url) al Uint8Array que espera
// pushManager.subscribe({ applicationServerKey }).
/** @param {string} base64String @returns {Uint8Array<ArrayBuffer>} */
function urlBase64ToUint8Array (base64String) {
  const padding = '='.repeat((4 - (base64String.length % 4)) % 4)
  const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/')
  const raw = atob(base64)
  const output = new Uint8Array(raw.length)
  for (let i = 0; i < raw.length; i++) output[i] = raw.charCodeAt(i)
  return output
}

/** Un id al azar, en hexadecimal. */
function randomId () {
  return Array.from(globalThis.crypto.getRandomValues(new Uint8Array(12)), (x) => x.toString(16).padStart(2, '0')).join('')
}

/**
 * El `code` de un error, si lo trae (es el contrato, no la frase). `null` si no.
 * @param {unknown} e
 * @returns {string | null}
 */
function codeOf (e) {
  return /** @type {{ code?: string } | null | undefined} */ (e)?.code || null
}
