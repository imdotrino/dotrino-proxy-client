export interface WebSocketProxyClientOptions {
  url?: string
  autoReconnect?: boolean
  maxReconnectAttempts?: number
  /** Minimum wait before a reconnect attempt, in ms. Default 3000. */
  reconnectDelay?: number
  /** Cap of the random window added to `reconnectDelay`; the window doubles on each failed attempt. Default 30000. */
  reconnectMaxDelay?: number
  /** Give up on a socket that has not opened after this many ms (counts as a failed attempt). Default 15000; 0 disables. */
  connectTimeout?: number
  /** Enable WebRTC DataChannel transport with proxy fallback. Default true. */
  enableWebRTC?: boolean
  /** Override ICE servers (STUN-only by default). */
  iceServers?: RTCIceServer[]
  /**
   * The profile's transport: where the TURN and the mailbox come from (there is no public TURN).
   * In the browser, `{ ice: () => identity.vaultTransport('ice'), mailbox: () => identity.vaultTransport('mailbox') }`.
   */
  transport?: ProfileTransport | null
  /** For tests: the `fetch` the mailbox uses. */
  fetch?: typeof fetch
  /** Refuse to send OR accept directed messages in the clear (`send` and `sendByPubkey`). */
  requireSealed?: boolean
  /** My encryption private key, to open what is sealed to me (headless devices). */
  myEncPrivateKey?: CryptoKey | ExternalEncKey
  /** Other private keys that also open pilar envelopes; never announced (0.85.0). */
  openWith?: Array<CryptoKey | ExternalEncKey>
  /**
   * My PUBLIC encryption key. With it set, `identify` announces it (signed) so anyone who
   * knows my pubkey can seal to me without ever having paired.
   */
  myEncPub?: string
  /** Delegate sealing to the vault (browser apps, where the private key is not here). */
  sealing?: SealingBridge
  /** What each content deserves in the ring. `@dotrino/profile/friends` sets it; without it, every ring is as before. */
  ringMark?: RingMarkFn
  /**
   * Answer "what is this identity's encryption key?" locally when it is already known —
   * an app holding the profile's acta plugs `memberEncPub(acta, pub)` in here. Returning
   * null means "I do not know": the proxy directory is asked next, and if nobody knows,
   * nothing is sent.
   */
  encPubResolver?: (publickey: string) => Promise<string | null> | string | null
  acceptDirectFrom?: (token: string) => boolean
  /** Este aparato hace de superpar: reenvía lo sellado entre aparatos con los que tiene canal directo (docs/nodo-dotrino.md). */
  superpeer?: boolean
  /** Llaves de los superpares en los que me apoyo: lo pequeño a quien no alcanzo directo va por ellos antes que por el proxio. */
  superpeers?: string[]
  /** Buscar los nodos solos en el canal público de nodos. Por defecto sí, salvo con `superpeers` a mano o siendo nodo. */
  findNodes?: boolean
  /** Siendo nodo: el «este nodo es mío» firmado por la cuenta del dueño (`signedFor`, aud `dotrino-node`). Sin él, las apps no usan el nodo. */
  nodeClaim?: any
  /**
   * The Bluetooth step (docs/bluetooth.md), between direct WebRTC and TURN. `true` looks for
   * BlueZ (Node on Linux); an object is an adapter of your own. Off by default: turning it on
   * makes the device advertise that it is there.
   */
  bluetooth?: boolean | BluetoothAdapter
  /**
   * The local socket (docs/socket-local.md), step 1 of the ladder: the other end is on THIS
   * machine. `true` = Unix sockets / Windows named pipes (Node only); an object is an adapter of
   * your own. It starts when the client identifies (it signs with that key), or with `startLocal`.
   */
  local?: boolean | LocalAdapter
  /**
   * Announce and discover on the local network by mDNS (docs/lan.md), Node only. Off by default,
   * like Bluetooth: announcing tells the network something is there.
   */
  lan?: boolean
  /**
   * Which app this connection is (websocket-proxy >= 1.4.0): `messenger`, `vault`…
   * Several apps on a phone share one key; with this the proxy rings only this app and hands
   * it only its own queued messages. a-z, 0-9 and `-`, up to 32. Without it: everything.
   */
  app?: string
  /**
   * `false` on a short QUERY connection (websocket-proxy >= 1.13.0): it identifies so the proxy
   * knows who speaks, but nothing addressed by pubkey is delivered to it and it does not drain the
   * offline queue. What is sent to its token still arrives. Default true.
   */
  inbox?: boolean
  /**
   * Los miembros del acta de la cuenta (`pub` y `encPub` de cada uno). Con `lan: true` y la llave
   * de cifrado, las señales de WebRTC y Bluetooth con ellos van por la red local, cifradas con una
   * llave por pareja (docs/senales-locales.md). Con cualquier otro, por el proxio.
   */
  accountMembers?: () => Array<{ pub: string, encPub: string }> | Promise<Array<{ pub: string, encPub: string }>>
  /**
   * EL CDN DE LA CUENTA (docs/cdn-de-la-cuenta.md). Con un almacén, este aparato GUARDA 7 días lo
   * que manda sellado por pubkey y se lo vuelve a dar al destinatario que no lo tenga. Todo aparato
   * Node lo pone (`fileCdnStore` de `@dotrino/proxy-client/cdn-file`). Con `accountMembers`, este
   * aparato además PIDE a los demás de su cuenta lo que guarden para él, al identificarse, y GUARDA
   * lo que recibe sellado también para otro aparato de su cuenta (0.67.0): dos apps abiertas son
   * CDN la una de la otra. En el navegador, `memoryCdnStore()` guarda mientras la página vive.
   */
  cdnStore?: CdnStore
  /**
   * ¿Ya tienes este mensaje? (0.71.0). Se pregunta ANTES de bajar un archivo del buzón cuyo aviso trae
   * el id del mensaje: quien manda reintenta hasta que le acusan, y sin esto cada reintento se
   * bajaba entero. Con `true` no se baja ni llega ningún `incoming` ni `message`: el acuse lo manda la app.
   * `meta` es el de un mensaje (`fromPubkey`, `senderEncPub`): comprueba quién es como siempre.
   */
  hasMessage?: (id: string, from: string, meta: any) => boolean | Promise<boolean>
  /** Application-level ping to detect half-open sockets. Default true. */
  enableHeartbeat?: boolean
  /** Ms between pings. Default 20000. */
  heartbeatInterval?: number
  /** Ms to wait for any traffic after a ping before reconnecting. Default 8000. */
  heartbeatTimeout?: number
}

/** A Bluetooth adapter: the contract of `src/ble/manager.js`. */
export interface BluetoothAdapter {
  start (server: {
    hello (): Uint8Array
    beacon (): Uint8Array
    onWrite (centralId: string, bytes: Uint8Array): void
    onDisconnect (centralId: string): void
  }): Promise<void>
  notify (centralId: string, bytes: Uint8Array): Promise<void>
  chunkFor (centralId: string): number
  drop (centralId: string): Promise<void>
  scan (onFound: (device: { id: string }) => void): Promise<() => Promise<void>>
  connect (device: { id: string }): Promise<{
    chunk: number
    read (uuid: string): Promise<Uint8Array>
    write (bytes: Uint8Array): Promise<void>
    subscribe (onValue: (bytes: Uint8Array) => void): Promise<void>
    close (): Promise<void>
    onClose (cb: () => void): void
  }>
  stop (): Promise<void>
}

/** What a device announces over Bluetooth on purpose (`announceBluetooth`). */
export interface BluetoothBeacon { kind: string; data: string }

/** What an app plugs in when the encryption private key lives in the vault, not here. */
export interface SealingBridge {
  /** `publickey` lets the vault expand the envelope to every device on that person's profile card. */
  seal (message: any, peerEncPub: string, opts?: { publickey?: string }): Promise<any>
  open (envelope: any, meta?: any): Promise<any>
  isSealed (message: any): boolean
  /** The encryption key of whoever sealed it; delivered as `meta.senderEncPub`. */
  senderOf? (envelope: any): string | null
  /** Seal a text for ONE encryption key with mine, and say which is mine (the ring's mark, inner layer). */
  sealText? (text: string, encPub: string): Promise<{ from: string, sealed: any }>
  /** Open what `sealText` of `from` made for me. */
  openText? (from: string, sealed: any): Promise<string>
  /** Open what was sealed to my key with an ephemeral one (`{ wrap, envelope }`). */
  openValue? (o: { wrap: any, envelope: any }): Promise<string>
  /** The profile transport of the identity (identity ≥ 0.143.0); the client uses it when none is given. */
  transport?: ProfileTransport
}

/**
 * What a ring is about, sealed to the device that receives it. `msg`: message `m` (of chat `c`, when one
 * of my devices speaks for several people); `req`: a contact request; `none`: nothing to announce, so it
 * is sent `quiet`; `seen`: read already on another device of mine. `c` and `m`: 1 to 64 visible ASCII.
 */
export interface RingMark { k: 'msg' | 'req' | 'none' | 'seen'; c?: string; m?: string; /** when, in ms */ t?: number }
/** `null`: ring as always, without a mark. `app`: the app the message goes to. */
export type RingMarkFn = (payload: any, ctx: { app: string | null }) => RingMark | null
/** Bytes of a mark in the clear, always. */
export const RING_MARK_PAD: number
/** The most the proxy copies into a ring. */
export const RING_SEALED_MAX: number
/** Can this id travel in a mark? */
export function isMarkId (id: unknown): boolean

/** The signed statement that binds an encryption key to an identity. */
export interface EncPubStatement {
  data: {
    v: 1
    op: 'encpub'
    aud: string
    publickey: string
    encpub: string
    ts: number
  }
  signature: string
}

export interface ChannelEntry {
  name: string
  count: number
}

export interface ListChannelsOptions {
  prefix?: string
}

export type ProxyEvent =
  | 'connect'
  | 'token'
  | 'disconnect'
  | 'error'
  | 'message'
  /**
   * Un mensaje grande que llega en partes: `(from, { id, got, of, done?, failed? }, meta)` en cada
   * parte. `done` justo antes de su `message`; `failed` si se quedó a medias o una parte no valía.
   * Lo que llega por el buzón del perfil también (0.57.0): `got`/`of` en bloques de 64 KiB bajados.
   * Desde 0.77.0 el segundo argumento es un `IncomingProgress`: por dónde viene (`via`) y, si
   * falló, por qué (`code`, `status`) y si quien lo mandó lo reenvía por otro camino (`retrying`).
   */
  | 'incoming'
  | 'channel_joined'
  | 'channel_left'
  | 'peer_disconnected'
  | 'peer_identity'
  /** Ese token ya no es de esa identidad (se reconectó con otro): deja de usarlo. `(token, peerPubkey)`. */
  | 'token_gone'
  | 'reidentified'
  | 'reconnecting'
  | 'reconnect_failed'
  | 'abuse_notice'
  | 'webrtc_open'
  /** El proxio no da relevo ahora (429): se sigue por el proxio. `{ code, retryAfterMs }`. */
  | 'turn_unavailable'
  | 'webrtc_close'
  | 'unknown'

/** Cómo va un mensaje grande que está llegando (evento `incoming`). */
export interface IncomingProgress {
  id: string
  got: number
  of: number
  /**
   * Por dónde viene: 'socket' (esta máquina), 'webrtc' (directo o por el TURN del perfil),
   * 'bluetooth', 'tunnel' (el túnel de quien lo manda), 'mailbox' (el buzón S3 del perfil),
   * 'proxy' (el proxio, en partes) o 'cdn' (copia de otro aparato de la cuenta).
   */
  via: 'socket' | 'webrtc' | 'bluetooth' | 'lan' | 'tunnel' | 'mailbox' | 'proxy' | 'cdn'
  done?: boolean
  failed?: boolean
  /**
   * Por qué falló: 'mailbox-stalled' (30 s sin un byte), 'mailbox-fetch-failed' (con `status`),
   * 'mailbox-bad-content', 'mailbox-bad-notice', 'parts-incomplete', 'bad-part'…
   */
  code?: string
  status?: number
  /** Se le dijo a quien lo mandó y lo reenvía por el escalón siguiente: que el chat siga esperando. */
  retrying?: boolean
  /**
   * Dejaron de llegar partes y se le piden las que faltan a quien las mandó (0.82.0): el número del
   * pedido (1 a 3). Tras el tercero sin ninguna nueva, `failed` con `parts-incomplete`.
   */
  asking?: number
}

export interface AbuseNotice {
  from: string
  operation: string
  severity: 'soft'
  timestamp: string
}

/** Callback de firma del vault (id.signData): devuelve la firma base64. */
export type SignFn = (data: any) => Promise<string | { signature: string }>

export interface PushConfig {
  enabled: boolean
  vapidPublicKey: string | null
}

export interface EnablePushOptions {
  /** Pubkey JWK string del vault (la misma usada en identify). */
  publicKey: string
  /** Firma del vault (id.signData). */
  sign: SignFn
  /** El id LOCAL del perfil (`currentProfile().id`): vuelve en el timbre para abrir esa cuenta (proxio ≥ 1.15.0). */
  account?: string
  /** VAPID pública; si falta se pide al proxy con getPushConfig(). */
  vapidPublicKey?: string
  /** SW ya registrado a reutilizar (PWAs con SW propio). */
  registration?: ServiceWorkerRegistration
  /** Ruta de un SW a registrar (apps sin SW propio). Si se omite, usa el SW activo. */
  swPath?: string
  /** Scope del Service Worker (solo con swPath). */
  swScope?: string
}

/** The profile's transport (docs/transporte-del-perfil.md). Each may throw with `code`. */
export interface ProfileTransport {
  /** Short TURN credentials (`expires`: epoch ms). */
  ice?: () => Promise<{ iceServers: RTCIceServer[]; expires: number }>
  /** Two signed URLs for one new object in the profile's bucket. */
  mailbox?: () => Promise<{ put: string; get: string; key?: string; expires: number }>
  /**
   * The same two URLs from a server of this machine behind a tunnel (Cloudflare/ngrok; remote-agent
   * gives it when the profile sets `TUNNEL_PROVIDER`). Tried before `mailbox`; if it fails, the
   * mailbox, then the proxy in parts. Throws `no-tunnel` when the profile has none.
   */
  tunnel?: () => Promise<{ put: string; get: string; expires: number }>
}

/** "Could not download it": the receiver of a notice tells the sender, who sends it again by the next step. */
export interface MailboxNack { t: '__dotrino_mailbox_nack'; id: string; rid: string; via?: 'tunnel' | 'mailbox'; code: string; status?: number }
export const MAILBOX_NACK_TAG: '__dotrino_mailbox_nack'

/** What goes through the proxy when a message rides the mailbox. */
export interface MailboxNotice { t: '__dotrino_mailbox'; get: string; sha256: string; size: number; k: 'bin' | 'json'; expires: number; id?: string; via?: 'tunnel' | 'mailbox'; rid?: string }
export const MAILBOX_TAG: '__dotrino_mailbox'

export interface DisablePushOptions {
  publicKey: string
  sign: SignFn
  registration?: ServiceWorkerRegistration
  swPath?: string
}

export interface SchedulePushOptions {
  publicKey: string
  sign: SignFn
  /** One-shot: instante futuro (Date o epoch ms). Usar esto o `cron`. */
  when?: Date | number
  /** Recurrente: expresión cron de 5 campos. */
  cron?: string
  /** Timezone IANA para el cron (ej. 'America/Argentina/Buenos_Aires'). */
  tz?: string
  /** Lo que dice la notificación (`title`, `body`, `url`, `tag`). Se queda en este navegador: al proxio solo va una referencia. */
  payload?: Record<string, unknown>
}

export interface ScheduledPush {
  jobId: number
  /** La app en la que suena (proxio ≥ 1.9.0); null si se programó sin app. */
  app: string | null
  nextFire: number
  cron: string | null
  tz: string | null
  payload: Record<string, unknown> | null
}

/** Por dónde va una conexión. `connecting`: por el proxio mientras se negocia WebRTC; `failed`: WebRTC no salió. */
export type TrafficRoute = 'proxy' | 'connecting' | 'failed' | 'socket' | 'direct' | 'turn' | 'webrtc' | 'bluetooth'

/** Bytes de payload (UTF-8) por el camino por el que pasaron. */
export interface TrafficByPath { proxy: number; socket: number; direct: number; turn: number; webrtc: number; bluetooth: number }

export interface PeerTraffic {
  token: string | null
  pubkey: string | null
  route: TrafficRoute
  bytesIn: TrafficByPath
  bytesOut: TrafficByPath
  msgsIn: number
  msgsOut: number
  firstAt: number
  lastAt: number
}

export interface TransportStats {
  url: string
  app: string | null
  node: string | null
  token: string | null
  publickey: string | null
  connected: boolean
  webrtc: boolean
  /** Bluetooth on and its adapter running. */
  bluetooth: boolean
  /** El relevo TURN: null si nunca se pidió; si no, activo o por qué no (the `code` of the profile transport: `no-turn`, `no-transport-permission`, `not-paired`…). */
  turn: { active: boolean; code: string | null; retryAt?: number | null; expiresAt?: number | null } | null
  /** Señales por la red local entre miembros del acta (docs/senales-locales.md), o null si no están encendidas. */
  lanSignals: { sent: number; received: number; dropped: number; peers: number } | null
  since: number
  /** El WebSocket del proxio entero: frames y bytes, incluido lo que no va a ninguna conexión. */
  proxy: { bytesIn: number; bytesOut: number; framesIn: number; framesOut: number }
  peers: PeerTraffic[]
}

/** Los clientes conectados en esta página (o proceso), de cualquier copia del paquete. */
export function listTransports (): WebSocketProxyClient[]
/** `direct` o `turn` según el par de candidatos ICE elegido; `null` si no se puede saber. */
export function routeOf (pc: any): Promise<'direct' | 'turn' | null>

/** Las líneas de log de UN cliente: el resumen y una por conexión (solo el token, nunca la pubkey). */
export function formatStats (s: TransportStats, opts?: { label?: string }): string[]
/** Los peers que contestaron, y resumidos los que no (`silent`) y los remitentes sin identificar (`unknown`). */
export function splitPeers (peers: TransportStats['peers']): {
  talking: TransportStats['peers']
  silent: { count: number; bytesOut: number; msgsOut: number }
  unknown: { count: number; bytesIn: number; msgsIn: number }
}
/** El informe de red como texto para una persona: las mismas líneas que el topbar y las apps nativas. */
export function netReport (
  list: Array<TransportStats | { url: string; error: string }>,
  opts?: { label?: (pubkey: string) => string | Promise<string>; now?: Date }
): Promise<string>
/**
 * Escribe al log las estadísticas de todos los clientes del proceso cada `everyMs`
 * (5 min por defecto), solo si cambiaron. Para servicios de Node, que no tienen topbar.
 */
export function logStats (opts?: { log?: (line: string) => void; everyMs?: number; label?: string }): {
  flush: () => Promise<void>
  stop: () => Promise<void>
}

export type ChannelTokens = string[] & { waking?: true }

export class WebSocketProxyClient {
  constructor (options?: WebSocketProxyClientOptions)
  /** URL of the proxy this client talks to. */
  url: string
  readonly isConnected: boolean
  token: string | null
  /** The proxy node this connection landed on (set on `connected`; undefined before). */
  node?: string | null
  /** The nodes of the federation known through this connection: this one first, then its peers (set on `connected`). */
  knownNodes?: string[]
  /** The other nodes this node said it federates with (set on `connected`). */
  peers?: string[]
  /** Refuse to send or accept directed messages in the clear (see `requireSealed` in the options). */
  requireSealed: boolean
  connect (): Promise<string>
  close (): void
  on (event: ProxyEvent, handler: (...args: any[]) => void): () => void
  off (event: ProxyEvent, handler: (...args: any[]) => void): void
  send (to: string | string[], payload: any): void
  disconnect (): void
  updateConfig (options: WebSocketProxyClientOptions): void
  publish (channel: string, extraData?: Record<string, any>): Promise<any>
  unpublish (channel: string): Promise<any>
  /** `waking` (websocket-proxy ≥ 1.7.0): el canal está vacío, pero hay una bóveda despertándose para él. */
  list (channel: string): Promise<ChannelTokens>
  listChannel (channel: string): Promise<ChannelTokens>
  /** Observar un canal read-only: recibir joined/left/peer_disconnected en vivo sin figurar como miembro. Devuelve los tokens actuales. */
  watch (channel: string): Promise<string[]>
  /** Dejar de observar un canal. */
  unwatch (channel: string): Promise<any>
  listChannels (options?: ListChannelsOptions): Promise<ChannelEntry[]>
  channelCount (channel: string): Promise<number>
  disconnectFrom (targetToken: string): Promise<any>
  sendByPubkey (
    toPubkeys: string | string[],
    payload: any,
    /** `ephemeral`: dropped if the recipient is offline. `quiet`: queued, but no push ring. */
    opts?: { ephemeral?: boolean; quiet?: boolean; app?: string; /** The ring's subject, already sealed to the phone (`{ wrap, envelope }`): it travels next to the envelope (0.85.0). */ ring?: object }
  ): void
  /**
   * Seal towards each recipient's encryption key and send by pubkey.
   *
   * With no `peerEncPub` the key is resolved (local resolver, then the proxy directory)
   * and VERIFIED against the pubkey being written to. If any recipient's key cannot be
   * resolved, nothing is sent at all — it throws with `code`: 'no-encpub' (nobody has
   * announced one), 'encpub-unverified' (a key arrived that that identity did not sign),
   * or 'no-encpub-support' (this proxy is older than websocket-proxy 1.1.0).
   */
  sendSealed (
    toPubkeys: string | string[],
    payload: any,
    opts?: { peerEncPub?: string; ephemeral?: boolean; quiet?: boolean; app?: string; /** The ring's subject, already sealed to the phone: it travels next to the envelope (0.85.0). */ ring?: object; /** The MESSAGE's id, the same on every resend: who already has it does not download it again (0.71.0). */ id?: string; /** Seal with the pilar's own envelope even when an app `sealing` is plugged in (0.47.0). */ pilar?: boolean }
  ): Promise<void>
  /**
   * Seal and send BY TOKEN (which is what peers in a room use, and the only route that
   * can upgrade to WebRTC). A token does not say whose it is, so the app states it with
   * `peerPubkey` — from the channel, the room roster or the invite.
   */
  /** Por dónde le llega ahora un mensaje a este token (0.34.0). */
  routeTo (token: string | null): Promise<'socket' | 'direct' | 'turn' | 'webrtc' | 'bluetooth' | 'proxy' | 'offline'>
  /** El mejor camino hacia los tokens conocidos de esta llave; `proxy` si no se conoce ninguno. */
  routeToPubkey (pubkey: string): Promise<'socket' | 'direct' | 'turn' | 'webrtc' | 'bluetooth' | 'proxy' | 'offline'>
  sendSealedTo (
    toTokens: string | string[],
    payload: any,
    /** `quiet`, `app` and `ring` count when the token turns out dead and the message goes to the queue by pubkey. */
    opts?: { peerPubkey?: string; peerEncPub?: string; quiet?: boolean; app?: string; ring?: object; /** As in `sendSealed` (0.71.0). */ id?: string;/** Seal with the pilar's own envelope even when an app `sealing` is plugged in (0.47.0). */ pilar?: boolean }
  ): Promise<void>
  /**
   * Send BY TOKEN something the app already encrypted itself (its own session channel).
   * Prefers the direct channel; if the token is dead the same message goes out by
   * `peerPubkey` and `token_gone` fires. `sendByPubkey` never upgrades to WebRTC.
   */
  sendToOrQueue (token: string, payload: any, opts: { peerPubkey: string, app?: string }): void
  /** Ask the proxy for a short pairing code that points at this connection. It expires in minutes and burns on use. */
  requestPairingCode (opts?: { ttlMs?: number }): Promise<{ code: string; expiresAt: number; node: string }>
  /**
   * Redeem someone else's pairing code: which connection (and which identity) it points at.
   * Resolves with `ok: false` and a `code` when the code is unknown or expired.
   */
  redeemPairingCode (code: string): Promise<{ ok: boolean; instance?: string; publickey?: string | null; code?: string; error?: string }>
  /** Announce my encryption key, signed. `identify` does it on its own when `myEncPub` is set. */
  announceEncPub (args: { publickey: string; encPub: string; sign: SignFn }): Promise<string>
  /** An identity's encryption key, verified. Never returns null: it resolves or throws. */
  encPubOf (publickey: string): Promise<string>
  /** Las actas de esa cuenta que guarda el proxio con `seq` > `sinceSeq` (websocket-proxy ≥ 1.10.0). No son de confianza por venir de aquí: se adoptan solo si encadenan. */
  getActas (profileId: string, opts?: { sinceSeq?: number; open?: (o: { wrap: any; envelope: any }) => Promise<string> }): Promise<object[]>
  /** Le deja al proxio un acta de la cuenta; `stored:false` = ya la tenía o tiene más nuevas. */
  putActa (acta: object): Promise<{ stored: boolean }>
  /** Take in a key that already comes signed by its owner (from an invite, a channel). */
  learnEncPub (statement: EncPubStatement, args: { publickey: string }): Promise<string>
  /** Forget what was learnt about an identity (it rotated its key), or about everyone. */
  forgetEncPub (publickey?: string | null): void
  /**
   * Greet one or more tokens: tell them whose this connection is. Carries only the
   * public key the proxy already binds to it, so it needs no envelope; the other side
   * answers once, and `peer_identity` fires on both.
   */
  helloTo (to: string | string[]): void
  /** What each content deserves in the ring (see the option). */
  ringMark: RingMarkFn | null
  /** Open the `sealed` of a ring, with no network. Throws when it is not for me. `from`: the encryption key that made it; who that is, the address book says. */
  openRing (sealed: string): Promise<{ mark: Required<RingMark>, from: string }>
  /** Also opens what is sealed to `key`, which is never announced (0.85.0). Returns how to stop using it. */
  openWith (key: CryptoKey): () => void
  /** Whose this token is, if anybody has said so. Null means «not yet». */
  pubkeyOfToken (token: string): string | null
  /** Whose this token is, asking it (helloTo) when nobody said yet. null if it did not answer in time. */
  whoIs (token: string, timeoutMs?: number): Promise<string | null>
  /** Asks someone known only by token, sealed; the answer comes back sealed to the `rek` inside (0.85.0). */
  askSealed (token: string, question: object, opts: { isReply: (payload: any) => boolean, timeoutMs?: number }): Promise<any>
  /**
   * Whether the other side said in its greeting that it understands `feature` (0.36.0;
   * `binary` and `parts`). Null means it has not greeted yet. Takes a token or a pubkey.
   * It does not stop any send: the whole network speaks binary.
   */
  speaks (who: string, feature?: string): boolean | null
  /** Forget a token (it left), or all of them. */
  forgetToken (token?: string | null): void
  /** My own identity on the wire, as `identify` bound it. */
  readonly myPublickey: string | null
  /** What this proxy says it can do, from the `connected` frame. Null on older proxies; undefined before connecting. */
  readonly caps?: string[] | null
  /** The proxy's wire protocol number. Null on proxies from before it was announced; undefined before connecting. */
  readonly protocol?: number | null
  /** Pide a los aparatos de la cuenta (o a `pubs`) lo que guarden para mí (docs/cdn-de-la-cuenta.md). */
  cdnAsk (pubs?: string[]): Promise<void>
  identify (envelope: { data: any; signature: string; cert?: any; acta?: any; sign?: (data: any) => Promise<any> }): Promise<{ publickey: string; queued_delivered: number }>
  /** PARA QUIÉN firmamos cuando le hablamos a este proxio: la URL a la que estamos conectados. */
  readonly audience: string
  /**
   * Identificarse armando el sobre aquí: `{op:'identify', aud, publickey, token, ts}` firmado
   * con `sign`. Es la forma normal — el sobre a mano estaba copiado en doce repos.
   */
  identifyAs (args: { publickey: string; sign: (data: any) => Promise<any>; cert?: any; acta?: any }): Promise<{ publickey: string; queued_delivered: number }>
  /** The profile's transport, when it arrives after the client (asks for TURN right away if identified). */
  setTransport (transport: ProfileTransport | null): void
  /** Las llaves de los superpares en los que me apoyo. */
  setSuperpeers (list: string[]): void
  /** Siendo nodo: el «es mío» firmado por la cuenta del dueño. */
  setNodeClaim (claim: any): void
  /** Consultar la config de Web Push del proxy. */
  getPushConfig (): Promise<PushConfig>
  /** Activar Web Push: registra el SW, crea la subscription y la registra (firmada) en el proxy. */
  enablePush (opts: EnablePushOptions): Promise<PushSubscription>
  /**
   * Timbre de una bóveda que no vive conectada: si llega algo para la cuenta de `acta` y no hay
   * nadie suyo conectado, el proxio encola y hace un POST a `url` (websocket-proxy ≥ 1.7.0).
   * Firma la llave de comunicación de la bóveda; el acta prueba que es de la cuenta.
   */
  registerWake (opts: { publicKey: string; sign: SignFn; url: string; acta: object; channel?: string; self?: boolean }): Promise<{ kind: 'wake'; url: string; profile: string | null }>
  /**
   * Registrar el token de push de una app nativa (FCM en Android) bajo esta pubkey, en vez de
   * una PushSubscription del navegador. El proxio lo usa para el mismo timbre sin contenido.
   */
  registerPushToken (opts: { publicKey: string; sign: SignFn; token: string; kind?: 'fcm' }): Promise<{ kind: 'fcm'; token: string }>
  /** Desactivar Web Push: cancela la subscription local y la borra del proxy. */
  disablePush (opts: DisablePushOptions): Promise<void>
  /** Programar un push a la propia pubkey (one-shot o cron). Self-only. */
  schedulePush (opts: SchedulePushOptions): Promise<{ jobId: number; nextFire: number }>
  /** Cancelar un push programado propio. */
  cancelScheduledPush (opts: { publicKey: string; sign: SignFn; jobId: number }): Promise<number>
  /** Listar los push programados propios. */
  listScheduledPushes (opts: { publicKey: string; sign: SignFn }): Promise<ScheduledPush[]>;
  connectWebRTC (token: string): Promise<void>
  isWebRTCOpen (token: string): boolean
  /** Bluetooth is on in this client (option `bluetooth`, and an adapter that started). */
  readonly bluetoothAvailable: boolean
  /** Start the local socket now (docs/socket-local.md); `identify` does it on its own. Needs `local`. */
  startLocal (me: { publickey: string, sign: SignFn }): Promise<void>
  /** Whether that key is on THIS machine, with a local channel open (or opened now). */
  isLocal (pubkey: string): Promise<boolean>
  /** Announces `{kind, data}` until the returned function is called. Throws `no-bluetooth`. */
  announceBluetooth (kind: string, data: string): () => void
  /** What devices around announce with that `kind`. Works without the proxy. Throws `no-bluetooth`. */
  discoverBluetooth (opts: { kind: string; timeoutMs?: number; onFound?: (b: BluetoothBeacon) => void }): Promise<BluetoothBeacon[]>
  /** Announces `{kind, data}` on every medium this client has (Bluetooth, local network). Throws `no-nearby`. */
  announceNearby (kind: string, data: string): Promise<() => void>
  /** Emparejar en la red local sin el proxio (Node): el canal de una invitación. Lo que llega sale por `message` desde `lan:<id>`; `send('lan:<id>', …)` contesta. */
  openLocalPairing (secret: string, role: 'host' | 'guest', opts?: { dgram?: any, os?: any, port?: number }): Promise<{ waitHost (ms: number): Promise<string | null>, stop (): void }>
  /** What is announced nearby with that `kind`, by every medium at once. Throws `no-nearby`. */
  discoverNearby (opts: { kind: string; timeoutMs?: number; onFound?: (b: NearbyBeacon) => void }): Promise<NearbyBeacon[]>
  /** Cuánto entró y salió, por conexión, y por qué camino (proxio, WebRTC directo o por TURN). */
  stats (): Promise<TransportStats>
  getPublicKey (): Promise<string>
  sign (data: any): Promise<string>
}

export function canonicalStringify (value: any): string
/** El par de firma de este cliente. */
export interface Keypair { privateKey: CryptoKey; publicKey: CryptoKey; publicJwk: JsonWebKey }
/** Dónde se guarda el par: `get()` devuelve lo guardado (o nada) y `set()` lo guarda. */
export interface KeypairStore {
  get (): Promise<Partial<Keypair> | null | undefined> | Partial<Keypair> | null | undefined
  set (pair: Keypair): Promise<void> | void
}
/**
 * Cambiar dónde se guarda el par de firma (por defecto: localStorage en una página,
 * IndexedDB en un worker). Un store en memoria hace que el par muera con la pestaña.
 * `extractable` hace falta si el store serializa el par a texto.
 */
export function setKeypairStore (store: KeypairStore | null, opts?: { extractable?: boolean }): void
export function getPublicKeyJwk (): Promise<string>
export function signData (data: any): Promise<string>
/** Verify someone else's signature over the canonical JSON of `data`. */
export function verifyData (publickeyJwkStr: string, data: any, signatureB64: string): Promise<boolean>
/** Are these the same key? Never compare serialized JWKs with `===`. */
export function samePubkey (a: string, b: string): boolean
export const ENCPUB_V: 1
export const ENCPUB_AUD: string
export function isEncPub (v: string): boolean
export function encPubBody (args: { publickey: string; encPub: string; ts?: number }): EncPubStatement['data']
export function buildEncPubStatement (
  args: { publickey: string; encPub: string; sign: SignFn }
): Promise<EncPubStatement>
/** Read someone's announcement and return the key, or throw with `code`. Never null. */
export function readEncPubStatement (
  statement: EncPubStatement,
  args: { publickey: string }
): Promise<string>
export function buildSignedChannel (
  channelName: string,
  extraData?: Record<string, any>
): Promise<{ data: { name: string; publickey: string; [k: string]: any }; signature: string }>

export function getWebSocketProxyClient (
  options?: WebSocketProxyClientOptions
): WebSocketProxyClient

/** Seal a message towards a peer's encryption public key (headless devices). */
export function seal (message: any, peerEncPub: string): Promise<any>
/** The handle of an encryption key kept by another program (the phone's chip, Dotrino Identity). */
export interface ExternalEncKey { external: true, deriveBits (peerPubJwk: string): Promise<ArrayBuffer> }
/** Open a message sealed to me with my own encryption private key. */
export function open (envelope: any, myEncPrivateKey: CryptoKey | ExternalEncKey): Promise<any>

/** Keys derived from a pairing invitation's `sn`, one per direction (0.85.0). */
export function inviteKeys (secret: string): Promise<{ host: { aes: CryptoKey, mac: CryptoKey }, guest: { aes: CryptoKey, mac: CryptoKey } }>
/** Seals a pairing greeting with the invitation; `role` is who speaks. */
export function sealInvite (secret: string, role: 'host' | 'guest', payload: unknown): Promise<{ v: number, invite: { iv: string, ct: string } }>
/** Opens what `role` sealed with that invitation; `null` when it is not from it. */
export function openInvite (secret: string, role: 'host' | 'guest', envelope: any): Promise<any>
export function isInviteSealed (m: any): boolean
/** Is this the pillar's sealed envelope? */
export function isSealed (message: any): boolean
/** A durable encryption keypair for a headless device. */
export function makeEncKeypair (): Promise<{ privateKey: CryptoKey; publicKey: CryptoKey; encPub: string }>
export function importEncPrivate (jwk: any): Promise<CryptoKey>
export function exportEncPrivate (privateKey: CryptoKey): Promise<any>
/** Inject the crypto primitives instead of resolving `@dotrino/identity` (bundlers, tests). */
export function setSealingPrimitives (mod: any): void
/**
 * The bridge for a BROWSER app: the encryption private key lives in the vault, so
 * sealing and opening are delegated to `@dotrino/identity` (`encrypt`/`decrypt`).
 * `app` marks the envelope so a peer discards what is not its own.
 */
export function identitySealing (identity: any, opts?: { app?: string }): SealingBridge

/** Mensajes grandes en partes (0.33.1). Ver README «Mensajes grandes, en partes». */
export const PART_TAG: '__dotrino_part'
/** Tamaño de parte por el canal directo, en caracteres de JSON. */
export const DIRECT_PART_CHARS: number
/** Tamaño de parte por el proxio, en caracteres de JSON. */
export const PROXY_PART_CHARS: number
/** Lo más que puede esperar en el proxio (por pubkey), en caracteres de JSON (~8 MB de archivo). */
export const QUEUE_MAX_CHARS: number
/** Lo más que pasa por el proxio en vivo, en caracteres de JSON (~25 MB de archivo). */
export const RELAY_MAX_CHARS: number
/** Los mismos topes para un mensaje que lleva bytes (`Uint8Array`), en bytes de su paquete (0.35.0). */
export const QUEUE_MAX_BYTES: number
export const RELAY_MAX_BYTES: number
export const DIRECT_PART_BYTES: number
export const PROXY_PART_BYTES: number
/**
 * Bytes que viajan como bytes (0.35.0): un mensaje con `Uint8Array` dentro se empaqueta, se
 * cifra como bytes y sale en una trama binaria. Llega con sus `Uint8Array` en su sitio.
 */
export function pack (obj: any): Uint8Array
export function unpack (bytes: Uint8Array | ArrayBuffer): any
export function hasBinary (v: any): boolean
export function encodeFrame (header: Record<string, any>, body: Uint8Array): Uint8Array
export function decodeFrame (data: Uint8Array | ArrayBuffer): { header: Record<string, any>, body: Uint8Array }

/** The contact card announced over Bluetooth (`kind: 'contact'`): `to=<publickey b64url>&nick=<alias>`, the messenger's `#to=` fragment. */
export function encodeContact(card: { publickey: string; nickname?: string }): string
/** The card of an announced `contact`, or null when it is not understood. */
export function decodeContact(data: string): { publickey: string; nickname: string } | null
export const KIND_PAIR: 'pair'
export const KIND_CONTACT: 'contact'

/** Something announced nearby, and by which medium it was seen. */
export interface NearbyBeacon { kind: string; data: string; via: 'bluetooth' | 'lan' }

// ── Transporte del perfil (cajón `transport`, docs/transporte-del-perfil.md) ──

export type TransportVars = Record<string, string>
export interface ProfileIceServer { urls: string | string[]; username?: string; credential?: string }
export const TRANSPORT_DRAWER: 'transport'
export const TURN_TTL_S: number
export function transportStatus(vars: TransportVars | null | undefined): { turn: boolean; mailbox: boolean }
export function turnProvider(vars: TransportVars | null | undefined): 'cloudflare' | 'coturn' | null
export function iceServersFrom(vars: TransportVars, opts?: { who?: string; ttl?: number; now?: number; fetchImpl?: typeof fetch }): Promise<{ iceServers: ProfileIceServer[]; expires: number }>
export function mailboxConfig(vars: TransportVars | null | undefined): { bucket: string; keyId: string; secret: string; region: string; endpoint: string; ttlH: number } | null
export function mailboxUrlsFrom(vars: TransportVars, opts?: { now?: number; key?: string }): Promise<{ put: string; get: string; key: string; expires: number }>

/** The local socket adapter (src/local/manager.js). */
export interface LocalConn {
  write(bytes: Uint8Array): void
  onData(cb: (bytes: Uint8Array) => void): void
  onClose(cb: () => void): void
  close(): void
  /** The channel is open: from now on it does not keep the process alive. */
  idle?(): void
  pending?(): number
}
export interface LocalAdapter {
  listen(id: string, onConn: (conn: LocalConn) => void): Promise<{ close(): void }>
  exists(id: string): boolean
  connect(id: string): Promise<LocalConn>
}

// ── El CDN de la cuenta (src/cdn.js, docs/cdn-de-la-cuenta.md) ──

export interface CdnItem {
  h: string; to: string; app: string | null; ts: number; wire: string | Uint8Array
  /** Quién lo mandó, cuando este aparato lo guarda porque lo RECIBIÓ (no lo mandó él). */
  from?: string | null
}
export interface CdnStore {
  put(item: CdnItem): Promise<void>
  /** `app` null: de todas las apps. */
  list(to: string, app: string | null, now?: number): Promise<Array<{ h: string; ts: number }>>
  get(to: string, h: string): Promise<CdnItem | null>
  drop(to: string, hashes: string[]): Promise<void>
  prune(now?: number): Promise<void>
}
export const CDN_TAG: '__dotrino_cdn__'
export const CDN_KEEP_MS: number
export const CDN_MAX_HASHES: number
export const CDN_MAX_BYTES: number
export const CDN_RELAY_MAX_BYTES: number
export function wrapKeyOf(encPub: string): Promise<string>
export function sealedFor(wire: string | Uint8Array): Set<string> | null
export function memoryCdnStore(opts?: { keepMs?: number; maxBytes?: number }): CdnStore
export function wireHash(wire: string | Uint8Array): Promise<string>
export function recipientKey(pubkey: string): string

/** La caché donde el service worker del timbre apunta las cuentas con algo esperando (0.70.0). */
export const WAITING_CACHE: string
/** Los ids locales (el `account` de `enablePush`) de las cuentas de este navegador con algo esperando. */
export function waitingAccounts (): Promise<string[]>
/** Apunta o quita una cuenta: la app que la tiene abierta sabe si le queda algo sin leer. */
export function setAccountWaiting (account: string, waiting: boolean): Promise<void>

/** ¿Este «es mío» vale para este nodo? Devuelve la cuenta que lo firmó, o null. */
export function checkNodeClaim (claim: any, node: string, o: { verifySignedFor: (a: any) => Promise<{ ok: boolean, profileId?: string }>, same: (a: string, b: string) => boolean, now?: number }): Promise<{ profileId: string, exp: number } | null>
export const NODES_CHANNEL: string
/** La app con la que se conecta un nodo Dotrino (`dotrino-node`). */
export const NODE_APP: string
export const NODE_CLAIM_AUD: string
