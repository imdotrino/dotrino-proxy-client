# @dotrino/proxy-client

> **Parte del ecosistema [Dotrino](https://dotrino.com).** Dotrino es un ecosistema de aplicaciones centradas en la privacidad de los datos: tu información es tuya, y las decisiones sobre ella también — qué compartes, con quién, cuándo y por qué. Sin anuncios, sin cookies, sin rastreo de datos, sin vender tu identidad a nadie.

Cliente WebSocket para el proxy de Dotrino. Maneja la conexión, el token efímero, mensajes peer-to-peer y canales públicos firmados con ECDSA P-256.

## Instalación

Los paquetes `@dotrino/*` no están en npmjs: salen del registro de Dotrino. Díselo a npm una vez por máquina:

```bash
npm config set @dotrino:registry https://dotrino-deps.s3.amazonaws.com/npm/
```

```bash
npm install @dotrino/proxy-client
```

## Uso

**Conexión de consulta: `inbox: false`** (0.59.0+, proxio ≥ 1.13.0). Un cliente corto que se
identifica con la llave del aparato solo para preguntar algo (a la bóveda, por ejemplo) no es el
buzón de ese aparato. Con `inbox: false` el proxio no le entrega lo que va por pubkey ni le vacía la
cola offline; lo que va a su token le llega igual. Sin eso, un mensaje dirigido al aparato podía
caer en la consulta, que lo descartaba, y el proxio lo daba por entregado.

```js
import { WebSocketProxyClient } from '@dotrino/proxy-client'

const client = new WebSocketProxyClient({ url: 'wss://proxy.dotrino.com' })

client.on('token', (token) => console.log('mi token:', token))
client.on('message', (from, payload) => console.log('de', from, ':', payload))
client.on('channel_joined', (channel, token) => console.log(token, 'entró a', channel))
client.on('channel_left', (channel, token) => console.log(token, 'salió de', channel))

await client.connect()

// Publicar en un canal público (firmado con tu clave local)
await client.publish('chat_room_general')

// Listar miembros y canales
const tokens = await client.list('chat_room_general')
const channels = await client.listChannels({ prefix: 'chat_room_' })
const count = await client.channelCount('chat_room_general')

// Mensaje directo
client.send(['ABCD'], { type: 'hello', text: 'hi' })

// Cerrar pair lógico
await client.disconnectFrom('ABCD')
```

## Transporte WebRTC (P2P) con fallback al proxy

Por defecto el cliente intenta abrir un `RTCDataChannel` con cada peer al que le envías mensajes. Si la negociación tiene éxito, los `send()` posteriores viajan directamente entre navegadores; si falla (NAT simétrico, etc.) se sigue usando el proxy de forma transparente.

```js
const client = new WebSocketProxyClient({
  url: 'wss://proxy.dotrino.com',
  enableWebRTC: true,           // default
  // iceServers: [{ urls: 'stun:stun.l.google.com:19302' }]  // override opcional
})

client.on('webrtc_open',  (token) => console.log('P2P abierto con', token))
client.on('webrtc_close', (token) => console.log('P2P cerrado con', token))

// Forzar handshake antes de enviar
await client.connectWebRTC('ABCD')
client.send('ABCD', { type: 'hello' })  // viaja P2P si está abierto
```

Notas:
- Por defecto solo se usan servidores STUN públicos. Sin TURN, los pares en NAT simétrico se quedan en proxy; para atravesarlos activa TURN (sección siguiente).
- La señalización (offer / answer / ICE) se transporta por el propio proxy como mensajes `__cc_rtc__`, así que no necesitas un canal extra.
- Los handlers de `'message'` reciben un tercer argumento con `via: 'webrtc' | 'proxy'` para distinguir el transporte si lo necesitas.
- Pasa `enableWebRTC: false` para volver al comportamiento previo (todo por proxy).

### Por token, con lo que la app ya cifró (0.29.0+)

`sendByPubkey` **nunca** sube a WebRTC: la cola es del proxio. Una app con su propio canal
de sesión (cifra ella, como `@dotrino/remote-agent`) que quiera ir directo manda por token:

```js
client.sendToOrQueue(tokenDelOtro, sobreYaCifrado, { peerPubkey })
```

Sube al canal directo si lo hay; si el token murió, el mismo mensaje sale por `peerPubkey`
y salta `token_gone`. Con `requireSealed` se niega igual que `send`.

## Mensajes grandes, en partes (0.33.1+; tope en vivo y `routeTo`, 0.34.0+)

`sendSealed` y `sendSealedTo` aceptan un mensaje de cualquier tamaño: lo que no cabe en un
mensaje del camino que toca **sale en partes selladas** y la otra punta lo rearma antes de
emitir `message` (con `meta.parts`). La app no trocea nada ni sabe por dónde fue.

**`send` y `sendToOrQueue` también trocean (0.49.0)**, para lo que la app ya cifró por su cuenta
(el canal de `@dotrino/remote-agent`), pero **solo hacia quien dijo `parts` en su saludo**
(`helloTo`; `client.speaks(token, 'parts')`). A quien no lo dijo —no ha saludado, o es de antes:
las apps nativas todavía no rearman— le llega entero, como siempre. Mientras salen las partes de
uno grande, lo que se manda detrás al mismo token espera su turno: llega en el orden en que se
mandó. Un fallo (`needs-direct-or-config`, `direct-lost`) sale por el evento `error` con su `code`,
porque `send` no devuelve nada que esperar. Y lo que llega **en claro** en partes se rearma igual
que lo sellado.

| Camino | Parte | Tope del mensaje entero |
|---|---|---|
| por token, canal directo (WebRTC directo, por el TURN del perfil, o Bluetooth) | 40 KB de JSON (libwebrtc rechaza > 64 KiB), esperando a que el búfer del canal baje | **sin tope** |
| por el **túnel** del agente (asíncrono; Cloudflare/ngrok, solo Node con remote-agent) | 64 MB por objeto | 2 GB |
| por el **buzón del perfil** (asíncrono) | — | el mensaje entero, sellado, en el bucket del que envía |
| por el proxio, en vivo (los dos conectados) | 768 KB de bytes (`PROXY_PART_BYTES`), 512 K caracteres de JSON (`PROXY_PART_CHARS`) | **25 MB** (`RELAY_MAX_BYTES`, `RELAY_MAX_CHARS`) |
| por el proxio, esperando en la cola (el otro desconectado) | lo mismo | **8 MB** (`QUEUE_MAX_BYTES`, `QUEUE_MAX_CHARS`) |

La regla (dueño, 2026-12-15, [`docs/transporte-del-perfil.md`](./docs/transporte-del-perfil.md)):
hasta una parte (768 KB) sale ya por el mejor camino que haya. Lo que pasa de ahí:

1. Si el otro está conectado, se abre el canal directo y se espera hasta 10 s (WebRTC, también por
   el TURN del perfil, y Bluetooth). Lo pequeño nunca espera: solo lo que no tiene otro camino.
2. Si no hay canal directo y el perfil tiene **buzón**, el mensaje se cifra una vez con una llave
   nueva y sube una vez al bucket con una URL firmada; por el proxio, a cada aparato, solo un aviso
   pequeño y sellado (`__dotrino_mailbox`, que puede esperar en la cola) con la URL, el sha256 y la
   llave. El destinatario lo baja, comprueba tamaño y hash, y lo descifra. Más de 64 MB va en
   partes de 64 MB (0.73.0): una URL firmada y un cifrado por parte, con el número de parte
   autenticado; se baja y descifra parte a parte. Tope: 2 GB (`mailbox-too-big`). Llega con
   `meta.viaMailbox: true`. Mientras baja emite `incoming` (0.57.0), como las partes, con
   `got`/`of` en bloques de 64 KiB: la app enseña el mismo «recibiendo… %».
   **Antes del buzón va el túnel** (0.75.0, dueño 2026-12-15), si el transporte lo da
   (`transport.tunnel()`: remote-agent con `TUNNEL_PROVIDER` en el cajón): las mismas URLs, servidas
   por un servidor de esa máquina detrás de Cloudflare o ngrok. Volvió con una condición del dueño:
   *«solamente si al fallar subiera de escalón y no fallara silenciosamente»*. Por eso:
   - **Si un almacén falla al subir** (el túnel no abre, el bucket da error), se emite `error` con
     `type: 'transport_step_failed'` (`step`, `code`, `to`, `id`) y se prueba el siguiente en el mismo
     envío. No tenerlo configurado (`no-tunnel`, `no-mailbox`) no se avisa: no es un fallo.
   - **Si quien recibe no puede bajarlo** (túnel caído, URL caducada, contenido malo), emite su
     `mailbox_failed` y además se lo dice a quien lo mandó: un sobre sellado `__dotrino_mailbox_nack`
     con el id del mensaje y la instancia (`rid`) que venían en el aviso. Quien lo mandó emite
     `transport_step_failed` con `remote: true`, salta ese escalón con ese destinatario 10 min y se
     lo reenvía desde el siguiente. Para eso guarda lo enviado una hora (1 GB entre todo, sale lo más
     viejo); si ya no lo tiene, `error` con `type: 'send_failed'` y `code: 'mailbox-nack-gone'`.
   - **Nada se queda colgado** (0.76.0, dueño 2026-12-16: *«que se garantice el salto en
     falla»*): una bajada que pasa 30 s sin recibir un byte se corta (`mailbox-stalled`, y se avisa
     como cualquier fallo), y una subida tiene 30 s más 1 s por cada 128 KB.
   - **El chat sabe qué pasa** (0.77.0, dueño 2026-12-16: *«una burbuja que explique qué pasa con
     el archivo»*): cada `incoming` dice por dónde viene (`via`: socket, webrtc, bluetooth, tunnel,
     mailbox, proxy, cdn) y, si falla, por qué (`code`, `status`) y si quien lo mandó lo reenvía
     por otro camino (`retrying`). Tipo `IncomingProgress`.
   - **El mismo mensaje otra vez sube de escalón**: si la app lo reenvía con el mismo `id` porque
     no le acusaron, a quien ya se le mandó por un almacén se le manda desde el siguiente. Así salta
     aunque quien recibe no conteste el «no pude bajarlo».
3. Si no hay buzón (o fallaron), va **por el proxio en partes**: hasta 25 MB en vivo, o hasta 8 MB
   esperando en la cola si el otro está desconectado.
4. Si no cabe, falla con `needs-direct-or-config`, y el mensaje dice que en la misma red
   (WebRTC directo) sí funciona, más lo que dijo cada almacén que falló (`causes`). Las apps lo
   traducen.

Por pubkey (`sendSealed`) se resuelve el camino de **todos** los destinatarios antes de mandar
nada (`locate(pubkey, { app })` busca al aparato conectado): si a uno no se le puede hacer llegar,
no sale a ninguno. Si el canal directo se cae a mitad de uno grande, el resto sigue por el
proxio si el mensaje entero cabe en vivo (25 MB); si no, se para con `direct-lost`.

El TURN y el buzón salen del **transporte del perfil** (opción `transport`, o `setTransport()`
cuando la identidad llega después):

```js
const client = new WebSocketProxyClient({
  url,
  transport: {
    ice: () => identity.vaultTransport('ice'),          // credenciales TURN de 10 min
    mailbox: () => identity.vaultTransport('mailbox')   // dos URLs firmadas del bucket
  }
})
```

Con `@dotrino/identity` ≥ 0.143.0 basta `transport: identity.transport`. Y si la app ya sella con
la identidad (`sealing: identitySealing(identity)`, proxy-client ≥ 0.54.0), no hace falta nada: el
transporte viaja con el sellado. Lo que se pasa a mano gana.

`routeTo(token)` dice el camino de ahora (`direct`, `turn`, `webrtc`, `proxy` u `offline`;
`socket` queda reservado para la otra punta en la misma máquina) para que la app enseñe el tope
antes de que el usuario intente algo que no cabe. Los eventos `webrtc_open` y `webrtc_close`
avisan cuando cambia.

- Cada parte va sellada por su cuenta: el proxio no ve que es una parte ni de qué mensaje.
- Se rearman agrupando por la llave que selló, en cualquier orden.
- La integridad la da el sello: cada parte va cifrada con autenticación y su número va dentro. Una
  parte cambiada no abre, y una de otro mensaje no encaja.
- Una parte con forma mala emite `error` `bad-part`.
- **Si dejan de llegar partes, se piden (0.82.0).** A los 30 s sin una parte nueva, quien rearma le
  pide a quien las selló las que faltan (`__dotrino_parts_ask`, sellado), y `incoming` lo dice con
  `asking` (1 a 3). Quien mandó guarda una hora lo enviado en partes (hasta 256 MB) y reenvía esas,
  solo a quien era el destinatario. Tras tres pedidos sin ninguna nueva, `error` `parts-incomplete`
  e `incoming` con `failed`: con ella se pierde el mensaje entero, y eso se dice.
- Una versión anterior del pilar no entiende las partes: un mensaje que antes cabía en una sola
  trama sigue saliendo igual, así que solo lo grande necesita la versión nueva al otro lado.

## Mientras llega un mensaje grande: `incoming` (0.51.0+)

Lo que no cabe en una trama llega en partes y la app solo recibe `message` con la última. Para
enseñar «recibiendo…» mientras tanto, cada parte avisa:

```js
client.on('incoming', (from, { id, got, of, done, failed }, meta) => {
  // got de of partes; done: entero (su `message` llega justo después); failed: se quedó a medias
})
```

`meta` es el mismo que el de `message` (`fromPubkey`, `sealed`, …), así que la app sabe de quién
es antes de que llegue entero.

## Bytes que viajan como bytes (0.35.0+)

Un mensaje puede llevar `Uint8Array` dentro (un archivo, una foto). El pilar lo manda **tal
cual**, sin base64:

```js
await client.sendSealedTo(token, { type: 'DM', file: { name: 'foto.jpg', mime: 'image/jpeg', data: bytes } })
client.on('message', (from, msg) => msg.file.data instanceof Uint8Array) // true
```

Antes el archivo iba dos veces en base64 (en el JSON de la app y al sellar) y ocupaba **1,78
veces** su tamaño en el cable. Ahora ocupa lo que pesa más unos cientos de bytes.

Cómo:

- **El paquete** (`pack`/`unpack`, `src/binpack.js`): el objeto se escribe en JSON y cada
  `Uint8Array` se sustituye por una referencia a los bytes, que van detrás.
- **El sellado** (`sealing.js`): el paquete se cifra como bytes con una CEK nueva
  (`encryptBytesWithCek` de `@dotrino/identity` **≥ 0.117.0**), y lo que pasa por el sellado
  de siempre (el propio o la bóveda del navegador) es **solo la CEK**. Una CEK por mensaje y
  destinatario: la bóveda sella una vez aunque el mensaje vaya en cien partes.
- **La trama** (`encodeFrame`/`decodeFrame`): por el proxio, una trama binaria con la cabecera
  JSON de siempre y el cuerpo en crudo; por el canal directo, los bytes del sobre.
- Las partes y los topes son los de arriba, medidos en **bytes del paquete**:
  partes de `DIRECT_PART_BYTES` (48 KB) y `PROXY_PART_BYTES` (768 KB), que es también lo más
  que pasa por el proxio (`QUEUE_MAX_BYTES` = `RELAY_MAX_BYTES` = `PROXY_PART_BYTES`).

Lo que **no** lleva bytes sale en texto. **Toda la red habla ya binario** (2026-12-10): un
mensaje con bytes sale sin preguntar antes al proxio ni a la otra punta. El saludo (`helloTo`)
sigue llevando `speaks: ['binary', 'parts']`, y `client.speaks(tokenOrPubkey)` devuelve `true`,
`false` o `null` (no ha saludado), pero ya no frena ningún envío.

## TURN del perfil (0.53.0+)

**No hay TURN público** (dueño, 2026-12-06). El TURN es del perfil: va en el cajón `transport` de
su bóveda (Cloudflare o coturn) y lo usan todos los aparatos de la cuenta. El cliente lo
pide al transporte del perfil al identificarse (o al recibir `setTransport()`), lo pone junto a los
STUN y lo renueva un minuto antes de que caduque. Afecta a las conexiones P2P **nuevas**, y
(0.59.0+) **vuelve a negociar enseguida las que ya fallaron sin él**: el primer intento suele salir
antes de que lleguen las credenciales, y antes se quedaba en el proxio 2 minutos.

Cada intento de canal directo lleva su `sid` (0.59.0+). Si la otra punta abandona su conexión y
empieza otra, su oferta nueva no cae sobre la conexión vieja de este lado (ICE conectaba, pero el
DTLS esperaba la huella de antes y el canal no abría nunca).

Sin TURN (el perfil no lo tiene, el aparato no tiene el permiso, no está emparejado) se sigue sin
relevo: se emite `turn_unavailable` con el `code` y `stats().turn` dice por qué. Eso no se arregla
solo y no se reintenta; un fallo de otro tipo (la bóveda apagada, la red) se reintenta a los 5 min.

`enableTurn()` y `getTurnCredentials()` (el TURN que daba el proxio) **ya no existen**.

## Superpar (0.78.0+)

Fase 1 del nodo Dotrino ([`docs/nodo-dotrino.md`](docs/nodo-dotrino.md)). Un aparato con
`superpeer: true` reenvía entre los aparatos con los que tiene canal directo lo que se sellan
entre sí. Quien se apoya en él lo dice con `superpeers: [llave]` (o `setSuperpeers([...])`).

```js
const node = new WebSocketProxyClient({ url, superpeer: true })      // el nodo
const app = new WebSocketProxyClient({ url, superpeers: [nodePub] }) // quien se apoya en él
```

- Lo pequeño (una parte de canal directo, ≤ 48 KB) por llave, a quien no alcanzo directo, va
  por el superpar si tengo canal con él (`decideRoute` → `superpeer`). Si el superpar no tiene
  canal con el destinatario, contesta al momento y sale por el proxio (`transport_step_failed`
  con `step: 'superpeer'`).
- El sobre va sellado para el destinatario: el superpar no lo abre. El marco lo **firma quien
  manda** y el destinatario lo comprueba; llega con `meta.via === 'superpeer'` y
  `meta.fromPubkey` = quien lo firmó.
- Hace falta estar identificado (`identifyAs`): con esa llave se firma el marco.
- **Los nodos se encuentran solos (0.80.1+).** Cada superpar se apunta en el canal público
  `dotrino-nodes` (`NODES_CHANNEL`); cada aparato lo lee al arrancar y cada 5 min y se apoya en
  hasta dos. `findNodes: false` lo apaga; `superpeers: [...]` a mano también.
- **Solo nodos firmados por una cuenta (0.81.0+).** Un nodo del canal se usa cuando prueba,
  por su canal directo, que una cuenta firmó «este nodo es mío» (`signedFor`, `aud:
  'dotrino-node'`, `node` = su llave). Cualquier cuenta vale: lo que se quita son los nodos
  anónimos. El nodo lo lleva en `nodeClaim` / `setNodeClaim`. Lo comprueba
  `@dotrino/identity/assertion` (dependencia par, cargada al usarse). Una lista `superpeers` a
  mano no pide firma.
- **El «llegó» lo firma el destinatario (0.80.1+)**, no el nodo. Un nodo que dice «pasado» y lo
  tira no engaña a nadie: sin recibo en 2,5 s el mensaje sale por el proxio y ese nodo no se usa
  durante 10 min.
- El canal con cada superpar se abre solo (0.79.0+): cada 30 s, al que no tiene canal directo
  se le busca por el proxio (`locate`) y se le abre por debajo, sin bloquear.

## Socket local (0.62.0+)

Escalón 1 del transporte: la otra punta está en ESTA máquina. Cada cliente con `local: true` (solo
Node) escucha en un socket con el nombre de su llave, en una carpeta que solo abre su usuario, y al
conectar las dos puntas se identifican firmando. Antes de mandar algo sellado a una llave que tiene
socket aquí, el canal se abre y el mensaje va por él, **sin proxio**. Detalle:
[`docs/socket-local.md`](./docs/socket-local.md).

```js
const client = new WebSocketProxyClient({ url, local: true })
await client.identifyAs({ publickey, sign })      // empieza a escuchar
// sin proxio: await client.startLocal({ publickey, sign })
await client.routeTo(token)                       // 'socket' cuando va por ahí
```

## Bluetooth (0.41.0+)

Escalón del transporte entre WebRTC directo y TURN: dos aparatos cerca hablan sin nadie en
medio aunque no compartan red. El contrato del cable está en
[`docs/bluetooth.md`](./docs/bluetooth.md), y lo cumplen igual los puertos de `dotrino-native`.

```js
// Encenderlo es a propósito: hace que el aparato anuncie que está ahí.
const client = new WebSocketProxyClient({ url, bluetooth: true })   // Node en Linux: BlueZ por D-Bus

// Desde aquí, send / sendSealedTo eligen solos: WebRTC directo > Bluetooth > TURN > proxio.
await client.routeTo(token)   // 'bluetooth' cuando va por ahí

// Anunciar y descubrir, sin proxio (la invitación de emparejar, una tarjeta de contacto):
const stop = client.announceBluetooth('pair', invitacion)
const vistos = await client.discoverBluetooth({ kind: 'pair', timeoutMs: 8000, onFound: (b) => {} })
stop()

// La tarjeta de contacto (0.42.0+): el fragmento `#to=` del messenger.
import { encodeContact, decodeContact } from '@dotrino/proxy-client'
const fin = client.announceBluetooth('contact', encodeContact({ publickey, nickname: 'Ana' }))
const cerca = (await client.discoverBluetooth({ kind: 'contact' })).map((b) => decodeContact(b.data)).filter(Boolean)
```

- **Dónde existe:** Node en Linux (BlueZ, con un cliente D-Bus propio y sin dependencias, porque
  la bóveda va en un ejecutable único y un módulo nativo no entra), Android e iOS (`dotrino-native`).
  En el navegador no: no puede anunciar.
- Donde no hay Bluetooth, `bluetoothAvailable` es `false` y todo sigue por los demás escalones.
  `announceBluetooth` y `discoverBluetooth` lanzan `no-bluetooth`. Si lo hay y no arranca, se
  emite `error` con `type: 'bluetooth_unavailable'`.
- Un adaptador propio (otra plataforma, pruebas) se pasa como `bluetooth: adaptador`; el contrato
  está en la cabecera de `src/ble/manager.js`.

## Cerca: Bluetooth y red local a la vez (0.43.0+)

Lo mismo que anuncia el Bluetooth, también por mDNS en la red local (Node en Linux, macOS y
Windows; Android e iOS en `dotrino-native`). Contrato en [`docs/lan.md`](./docs/lan.md).

```js
const client = new WebSocketProxyClient({ url, bluetooth: true, lan: true })
const stop = await client.announceNearby('pair', invitacion)            // por cada medio que haya
const vistos = await client.discoverNearby({ kind: 'contact', timeoutMs: 6000 })
// → [{ kind, data, via: 'bluetooth' | 'lan' }]; sin ningún medio, lanza `no-nearby`

import { discoverLan } from '@dotrino/proxy-client/lan'                  // solo la red local, sin cliente
```

## Señales por la red local, sin el proxio (0.59.0+, Node)

Para abrir WebRTC entre dos aparatos de la **misma cuenta** en la misma red, las señales (oferta,
respuesta, candidatos) no pasan por el proxio: van por un grupo UDP multicast (`239.255.77.68:47768`,
TTL 1). Se enciende pasando `accountMembers` (los miembros del acta, `{ pub, encPub }`) y
`myEncPrivateKey`; lo hace `@dotrino/remote-agent` con el acta de confianza del enlace.

- **Solo miembros del acta.** Cada pareja deriva su llave (ECDH entre sus llaves de cifrado, una
  por sentido). El paquete lleva una etiqueta que cambia cada 10 minutos: para quien no es de la
  cuenta es basura, y dos paquetes no se pueden asociar.
- **Solo la negociación.** El canal que sale es el de siempre (directo, o por el TURN del perfil).
- Si la red bloquea el UDP y la negociación no termina, las señales a ese aparato vuelven al
  proxio durante 2 minutos. El primer mensaje nunca espera.
- `stats().transports[].lanSignals`: paquetes enviados, recibidos, descartados y aparatos vistos.

**Emparejar en la red local, sin el proxio** (0.60.0+, Node). El aparato que se empareja todavía
no está en el acta, así que no le sirven las señales de arriba. Lo que comparte con la bóveda es la
invitación: `openLocalPairing(sn, 'host' | 'guest')` abre el canal de esa invitación, con la llave
sacada de su `sn` (una por sentido). Lo que llega sale por `message` desde `lan:<id>`, y
`send('lan:<id>', …)` contesta por el mismo canal, sin conexión al proxio. Lo usan la bóveda al
abrir una invitación y `enrollWithVault` de `@dotrino/vault` al enrolar. El alta sigue protegida
igual: el código que se teclea en la bóveda, la firma de la maestra en cada respuesta y «dos
aparatos responden, se cancela».

Diseño completo: [`docs/senales-locales.md`](./docs/senales-locales.md). El navegador no tiene
UDP; el socket local de la máquina y la huella en el buzón del perfil están diseñados ahí y no
están hechos.

## El cliente D-Bus (0.48.0+)

El cliente D-Bus mínimo y sin dependencias que habla con BlueZ se exporta para quien necesite otro
bus del escritorio (la accesibilidad de `@dotrino/remote-desktop-agent`). Solo Node y `unix:path`.

```js
import { openBus, openSessionBus } from '@dotrino/proxy-client/dbus'
const session = await openSessionBus()                                    // null sin bus de sesión
const [addr] = await session.call({ destination: 'org.a11y.Bus', path: '/org/a11y/bus', iface: 'org.a11y.Bus', member: 'GetAddress' })
const a11y = await openBus(addr)
```

## Estadísticas de red (0.28.0+)

`await client.stats()` dice cuánto entró y salió, **por conexión**, y **por qué camino**:

```js
const s = await client.stats()
// s.proxy  → { bytesIn, bytesOut, framesIn, framesOut }   el WebSocket del proxio entero
// s.peers  → [{ token, pubkey, route, bytesIn, bytesOut, msgsIn, msgsOut, lastAt }]
//   route:  'proxy' | 'connecting' | 'failed' | 'direct' | 'turn' | 'webrtc'
//   bytesIn / bytesOut: { proxy, direct, turn, webrtc }  — separados por el camino real
```

- `direct` / `turn` sale del par de candidatos que eligió ICE (`getStats`): si una de las
  dos puntas es `relay`, hay TURN en medio. Si la implementación no lo dice, `webrtc` — no
  se adivina.
- Son bytes de **payload** (UTF-8). Las cabeceras de TLS/DTLS/SCTP no se ven desde aquí.
- La señalización de WebRTC y el saludo cuentan como `proxy`: es por donde van.

**Lo enseña el topbar sin cablear nada** (`@dotrino/topbar` ≥ 0.14.0): todo cliente que
conecta se apunta en un registro de la página (`globalThis[Symbol.for('dotrino.transports')]`,
evento `dotrino-transports`) y sale al hacer `close()`. `listTransports()` lo lee. Va en
`globalThis` y no en el módulo porque una app puede llevar dos copias del paquete.

### En un servicio de Node: al log (0.30.0+)

Un daemon no tiene topbar. `logStats()` escribe lo mismo, una línea cada tanto, con el
`log` que el servicio ya usa. Lee el mismo registro de clientes, así que no hay que pasarle
ninguno:

```js
import { logStats } from '@dotrino/proxy-client'

const net = logStats({ label: 'terminal-agent', log: console.log, everyMs: 5 * 60 * 1000 })
// al apagar: await net.stop()   (escribe una última vez)
```

```
[net] terminal-agent url=wss://proxy.dotrino.com connected=yes webrtc=on ws.in=5120 ws.out=4310 in.proxy=310 in.direct=48211 in.turn=0 in.webrtc=0 out.proxy=295 out.direct=910332 out.turn=0 out.webrtc=0 peers=1 routes=direct=1
[net] terminal-agent   peer=AB12 route=direct in.proxy=310 in.direct=48211 ... msgs.in=412 msgs.out=977
```

- **Solo escribe si algo cambió**: un servicio quieto no llena el log.
- Los contadores son **acumulados** desde que arrancó el cliente; para un tramo, se restan
  dos líneas. Que `in.direct`/`out.direct` suban es la confirmación de que el tráfico va
  por WebRTC; si solo sube `*.proxy`, sigue dando la vuelta.
- De la otra punta sale **solo el token** (efímero), nunca la pubkey.

Para enseñárselo a una persona que lo pidió (una orden, una pantalla), `netReport` da el
informe de texto que usan el modal del topbar y las apps nativas. Nombra cada aparato con lo que
devuelva `label` (su id, su nombre); sin él sale `?`, nunca un trozo de la llave:

```js
import { listTransports, netReport } from '@dotrino/proxy-client'

const list = await Promise.all(listTransports().map((c) => c.stats()))
console.log(await netReport(list, { label: (pubkey) => nameOf(pubkey) }))
```

## Cifrado extremo a extremo de mensajes dirigidos (0.13.0+)

**El proxy no cifra el contenido.** `sendByPubkey` enruta por pubkey y manda el
payload tal cual, así que cualquier cosa sensible que viaje así la puede leer quien
opere el proxy. Los canales públicos son públicos por diseño y esto no les aplica;
los mensajes **dirigidos** sí deberían ir sellados.

```js
import { makeEncKeypair } from '@dotrino/proxy-client'

// Un par de CIFRADO, aparte del de firma. Su pública se intercambia al emparejar.
const mio = await makeEncKeypair()          // { privateKey, encPub }

const client = new WebSocketProxyClient({
  url: 'wss://proxy.dotrino.com',
  requireSealed: true,                       // nada en claro, ni al enviar ni al recibir
  myEncPrivateKey: mio.privateKey,           // para abrir lo que me sellen
})

await client.sendSealed(['<pubkey-del-peer>'], { op: 'hola' }, { peerEncPub })
```

Con `requireSealed: true`:

- `sendByPubkey()` con un payload sin sellar **lanza** (`code: 'unsealed'`) en vez de
  enviarlo. Se usa `sendSealed()`.
- Lo que **llega** en claro se descarta y se emite `error` con `{ type: 'unsealed' }`.
  Sellar solo de salida no basta: si la otra punta acepta texto plano, mandarlo así
  se salta el sellado entero, y alguien que nunca leyó nada podría colar un payload
  falso en la app.
- Lo sellado a otro emite `{ type: 'undecipherable' }` y no llega a la app.
- Los `message` que sí llegan traen `meta.sealed`.

**Está apagado por defecto** para no romper las apps existentes, pero es lo que debería
tener cualquier app que mande algo del usuario. La criptografía es la de
`@dotrino/identity/content` (la misma de los secretos sellados del vault), declarada
como **peer dependency**: empaquetarla aquí colaría una copia vieja del pilar en cada
consumidor.

## La llave del otro lado SE AVERIGUA (0.20.0+)

Hasta 0.19 `sendSealed` exigía `peerEncPub` y el pilar no daba **ninguna** forma de
conseguirla. O sea que solo podían sellar dos puntas que se hubieran emparejado antes y
se la hubieran intercambiado a mano — el gestor de contraseñas, y poco más. Una sala de
desconocidos no puede hacer eso, así que seguía mandando en claro.

Desde 0.20.0 cada identidad **anuncia** su llave de cifrado con una frase firmada por la
misma llave con la que se identifica en el cable:

```
{ v:1, op:'encpub', aud:'dotrino:encpub', publickey, encpub, ts }  + signature
```

El proxio se la queda y se la da a quien pregunte. **Es un buzón, no una autoridad**:
devuelve el sobre entero y quien pregunta verifica la firma contra la pubkey a la que va
a escribir. Si el proxio cambiara la llave por la suya para poder leer, la firma no
cuadra y no sale nada — ni sellado ni en claro.

### La receta, para migrar una app

**1. Anunciar la propia llave.** Una línea al construir el cliente; `identify` hace el
resto solo, por detrás y sin bloquear.

```js
// Navegador (la privada vive en la bóveda; la pública no es secreto).
import { getWebSocketProxyClient, identitySealing } from '@dotrino/proxy-client'

const client = getWebSocketProxyClient({
  url: 'wss://proxy.dotrino.com',
  requireSealed: true,
  myEncPub: await identity.getEncryptionPubkey(),
  sealing: identitySealing(identity, { app: 'mundial' }),   // 0.21.0+
})
await client.connect()
await client.identifyAs({ publickey: me.publickey, sign: (d) => identity.signData(d) })
```

**Al reconectar se vuelve a identificar solo** (0.61.0): cada reconexión trae un token nuevo, y
el pilar repite el último `identifyAs` antes de emitir `token` (evento `reidentified`, o
`error` con `type: 'reidentify_failed'`). La app no tiene que escuchar `token` para eso; si lo
hace igual, recibe la misma identificación y no se firma dos veces. Con `identify()` a mano
(sobre ya firmado) no puede: no tiene con qué firmar el token nuevo.

`identitySealing` es **el puente de la bóveda**, y viene en el pilar desde 0.21.0: en el
navegador la privada de cifrado no está en la app —vive dentro del iframe y no sale—, así
que sellar y abrir se delegan en `identity.encrypt` / `identity.decrypt`, que es la misma
cripto. Habla los dos dialectos de `@dotrino/identity` (la clase que habla con el iframe y
el núcleo de dentro de un service worker) y comprueba algo que se cuela solo: si la bóveda
envuelve el mensaje **para nadie** —la llave del otro no se pudo importar y el llavero sale
vacío—, lanza con `code: 'unsealed'` en vez de mandar un sobre cifrado que no abre nadie.

**Desde 0.25.0 el sobre llega a TODOS los aparatos del otro, y dice quién lo selló.**
`sendSealed`/`sendSealedTo` le pasan a la bóveda la `publickey` del destinatario, y
`encrypt` expande el sobre a cada aparato de su tarjeta de perfil (antes solo lo abría el
aparato que anunció la llave). Y lo que llega trae `meta.senderEncPub`: la llave de cifrado
de quien selló. Solo quien tiene esa privada pudo armar el sobre, así que es lo que dice de
quién viene — el token no lo dice, y el saludo no autentica. La app la compara con la que
conoce de su contacto.

`app` es la marca del sobre: quien recibe lo que no es suyo lo descarta por ahí. Es estable
por app y cambiarla es dejar de abrir lo de la versión anterior.

```js
// Aparato headless (la privada es suya).
const mio = await makeEncKeypair()      // { privateKey, encPub }
const client = new WebSocketProxyClient({
  url, requireSealed: true,
  myEncPub: mio.encPub,
  myEncPrivateKey: mio.privateKey,
})
```

**2. Mandar.** Se quita el `peerEncPub` y ya está: el pilar lo averigua, lo verifica y
lo cachea.

```js
// Por pubkey (cola offline 24 h). UNA envoltura por destinatario.
await client.sendSealed([pubkeyDelOtro], { type: 'ROOM_INVITE', url })

// Por token, que es como hablan los de una sala y lo único que sube a WebRTC.
// El token NO dice de quién es: lo dice la app, con lo que ya sabe del canal,
// del saludo de la sala o de la invitación.
await client.sendSealedTo(token, { type: 'hit', enemyId }, { peerPubkey: pubkeyDelOtro })
```

**3. Y si algo falla, mirar el `code`** — nunca la frase (ver más abajo). Los tres
significan cosas distintas y se arreglan de formas distintas:

| `code` | Qué pasó | Qué hacer |
|---|---|---|
| `no-encpub` | nadie ha anunciado llave para esa identidad | el otro lado tiene que actualizar; esperar no sirve |
| `encpub-unverified` | llegó una llave que **esa identidad no firmó** | no se manda nada. Es el caso que importa |
| `no-encpub-support` | el proxio es anterior a `websocket-proxy` 1.1.0 | actualizar el proxio |
| `unsealed` | se intentó mandar en claro con `requireSealed` | usar `sendSealed`/`sendSealedTo` |

**Nada de repliegues.** Si no se puede sellar, **no se manda en claro**: se lanza. Con
varios destinatarios se resuelven todas las llaves **antes** de mandar nada, para que no
quede media sala con el mensaje y la otra media sin él.

### Y DE QUIÉN ES ESTE TOKEN: el saludo (0.22.0+)

La llave se averigua a partir de la **pubkey**, y en una sala lo único que se tiene son
**tokens**. Un token es una dirección del proxio y no dice de quién es, así que una sala de
desconocidos se quedaba igual de muda: sabía a qué direcciones escribir y a ninguna
identidad. Ese era el último tramo en claro.

`helloTo` lo cierra. Es una trama de **control del transporte**, hermana de la
señalización de WebRTC: va en claro y `requireSealed` no la para, porque lo único que lleva
es una llave **pública** que el proxio ya tiene atada a esa conexión desde `identify`.
Nada del usuario pasa por ahí.

```js
await client.identifyAs({ publickey: yo.publickey, sign })

client.on('peer_identity', (token, publickey) => {
  // Ya se le puede sellar. La llave de cifrado la resuelve el pilar solo.
  client.sendSealedTo(token, { type: 'JOIN', nick })
})

for (const t of await client.list('sala_general')) client.helloTo(t)   // saludar a los que ya estaban
client.on('channel_joined', (_ch, t) => client.helloTo(t))             // y a los que lleguen
```

- **Basta con que salude una punta**: quien lo recibe contesta el suyo una vez, y
  `peer_identity` salta en los dos lados. La app no coreografía nada.
- **`sendSealedTo` ya no necesita `peerPubkey`** para un solo token: lo saca del saludo. Si
  nadie ha saludado, **no manda nada** y lanza `no-peer-identity` — que es distinto de
  `no-encpub` (ése saludó, pero nunca anunció llave de cifrado).
- **Un token no cambia de dueño.** Un segundo saludo con otra identidad se descarta y se
  avisa (`hello_conflict`): manda el primero.
- **Quien se va, se olvida** (`peer_disconnected`). Los tokens no se reciclan.
- **`await client.whoIs(token)`** (0.44.0+): de quién es un token, saludando si nadie lo dijo todavía
  (lo que da canjear un código de emparejar). `null` si no contesta a tiempo.
- **`await client.askSealed(token, question, { isReply, timeoutMs })`** (0.85.0+): preguntar a quien solo se
  conoce por su token (el testigo de un canal, el nodo de alguien). La pregunta va sellada a la llave que
  esa identidad anunció y lleva dentro `rek`, una llave de un solo uso a la que se sella la respuesta. Quien
  contesta: `client.sendSealedTo(from, answer, { peerEncPub: question.rek, pilar: true })`.

**No autentica, y no hace falta que lo haga.** Mentir sobre la propia identidad solo
consigue que te sellen a una llave que no puedes abrir: el embustero se queda sin leer y
nadie se queda suplantado. Quién firma de verdad lo dice el reto de la app, o el
`from_publickey` que pone el proxio al enrutar por pubkey.

### Si ya sabes la llave, no preguntes

Los aparatos de un mismo dueño llevan su llave de cifrado escrita en el **acta**, firmada
por el master — eso es más fuerte que el anuncio. Una app que tiene el acta enchufa:

```js
import { memberEncPub } from '@dotrino/identity/acta'   // ≥ 0.90.0

const client = new WebSocketProxyClient({
  url, requireSealed: true, myEncPub, myEncPrivateKey,
  encPubResolver: (pub) => memberEncPub(acta, pub),      // null = «yo no sé» → pregunta al proxio
})
```

### Lo que esto NO resuelve, dicho en voz alta

- **Sellar a una PERSONA (el `profileId`) y no a un aparato.** Escribir a un `profileId`
  llega a todos sus aparatos, y cada uno tiene su propia llave de cifrado: eso es la
  tarjeta de perfil del acta (`cardBody`), no este directorio. Preguntar por un
  `profileId` que nunca se anunció da `no-encpub`, alto y claro.
- **Rotar la llave de cifrado.** Si alguien la cambia, lo sellado a la anterior deja de
  abrirse y llega como `{ type: 'undecipherable' }`. El anuncio lleva `ts` y el proxio
  nunca acepta uno más viejo que el que tiene, así que nadie puede hacerte retroceder;
  pero rotar sigue costando lo ya enviado.
- **Comparar pubkeys con `===`.** Un JWK serializado no es canónico. Para eso está
  `samePubkey`, que este paquete exporta y usa por dentro.

## Identidad

Cada navegador genera y persiste un par ECDSA P-256 en `localStorage` (`dotrino.proxy-client.keypair`). La pública se incluye en cada operación de canal y sirve como identidad estable entre sesiones (no entre apps con orígenes distintos — para eso usa la librería de identidad).

**En un service worker (0.12.0+)** no hay `localStorage`, y hasta la 0.11.0 eso significaba que el par se regeneraba en cada llamada **sin guardarse**: el aparato cambiaba de identidad cada vez que el worker se dormía, y cualquier peer que lo conociera por su pubkey veía un desconocido. Ahora cae solo a **IndexedDB**, que sí existe en workers y guarda el `CryptoKey` tal cual — así la privada se queda **no extraíble** en vez de escribirse como JWK. No hay que configurar nada. Si necesitas otro almacén:

```js
import { setKeypairStore } from '@dotrino/proxy-client'

// Un almacén que guarda el CryptoKey tal cual (IndexedDB): la privada se queda
// no extraíble.
setKeypairStore({ get: async () => saved, set: async (pair) => { saved = pair } })

// Un almacén que SERIALIZA (disco, texto, red) tiene que exportar la privada a JWK,
// y eso no se puede con una llave no extraíble. Hay que declararlo:
setKeypairStore(storeDeDisco, { extractable: true })
```

Si el almacén no puede guardar, el cliente lo **dice por consola** en vez de seguir en
silencio: sin persistencia la identidad se regenera en cada arranque y los peers que
conocen el aparato por su pubkey dejan de reconocerlo — un fallo que, callado, se
descubre días después y desde el otro lado.

```js
const pubkeyJwk = await client.getPublicKey()
const signature = await client.sign({ msg: 'hola' })
```

## Cola offline + fan-out multi-instancia (0.4.0+)

Para mensajes que deben llegar aunque el destinatario esté offline, el proxy mantiene una cola por **publickey**. Para usarla, el cliente llama a `identify()` con un sobre firmado externamente (típicamente por el identity vault), y luego direcciona por `to_publickey` en lugar de `to`.

```js
import { Identity } from '@dotrino/identity'

const id = await Identity.connect()
await client.connect()

// Bind: el proxy asocia mi pubkey con mi token actual
const data = { op: 'identify', publickey: id.me.publickey, token: client.token, ts: Date.now() }
const { signature } = await id.signData(data)
const result = await client.identify({ data, signature })
//   result = { publickey, queued_delivered: <N> }   ← N mensajes en cola que llegan al instante

// Enviar por pubkey: si el peer tiene 1+ instancias online, fan-out a todas;
// si no, queda en cola del proxy 24h y se entrega al primer reconnect.
client.sendByPubkey(['<peer-publickey-jwk>'], { type: 'dm', text: 'hola' })
```

En los handlers `'message'`, el tercer argumento incluye:
- `meta.via`: `'webrtc' | 'proxy'`
- `meta.fromPubkey`: la pubkey del remitente (poblada cuando llegó por `to_publickey`).
- `meta.queued`: `true` si venía de la cola offline.
- `meta.queuedAt`: timestamp ISO de cuando se encoló.

### Lo de la cola se acusa (0.74.0+, proxio ≥ 1.16.0)

El cliente se identifica con `queueAck: true` y acusa cada mensaje de la cola (`queue-ack`) **cuando
ya llegó a la app**: un sobre, después de abrirlo y emitir `message`; un aviso del buzón, cuando el
archivo bajó entero; unas partes, cuando el mensaje está entero. Hasta entonces el proxio lo guarda,
y si la conexión muere (Android mata la app que despertó el timbre) lo da a la siguiente. Un fallo
pasajero del buzón (sin red, 5xx) no se acusa y vuelve; uno que no se arregla solo (404, contenido
malo) sí. La app no tiene que hacer nada: lo que ya tenía lo descarta por su id, como siempre.

## El CDN de la cuenta: lo que no llegó se pide (0.66.0+)

Un aparato que está siempre encendido (la terminal, la bóveda) guarda 7 días lo que manda sellado
por pubkey. El aparato que lo recibe le pregunta, al conectarse, qué tiene para él, y baja lo que le
falta: el mismo sobre, tal cual. Así perder la copia de la cola del proxio (aparato apagado más de
24 h, token muerto, reinicio del que manda) ya no es perder el mensaje.

```js
import { fileCdnStore } from '@dotrino/proxy-client/cdn-file'   // Node

const client = getWebSocketProxyClient({
  url, cdnStore: fileCdnStore(path.join(dir, 'cdn')),   // este aparato GUARDA (todo aparato Node)
  accountMembers: () => acta.members                    // y PIDE a los de su cuenta, al identificarse
})
await client.cdnAsk()   // pedir cuando la app quiera (p. ej. al volver al primer plano)
```

Desde 0.67.0 guarda también lo que **recibe** sellado para otro aparato de su cuenta: dos apps
abiertas de la misma cuenta son CDN la una de la otra (en el navegador, `cdnStore: memoryCdnStore()`).
Lo que se da así llega a la app con su remitente de verdad (`fromPubkey`) y `via: 'cdn'`.

Contrato (JS, Kotlin y Swift), estado y lo que todavía no hace:
[`docs/cdn-de-la-cuenta.md`](docs/cdn-de-la-cuenta.md).

## Web Push — "timbre" para mensajes offline (0.5.0+)

Cuando un mensaje cae a la cola offline, el proxy puede mandar un **Web Push** (sin contenido de usuario) que despierta al Service Worker del destinatario para que reconecte y baje su cola cifrada. Usa **Web Push estándar + VAPID** — **no** el SDK de Firebase, ni JS de terceros, ni cookies. El push solo dice "despertá"; el contenido nunca pasa por el push service (en Android, FCM solo ve el metadato del timbre).

**Requisitos:** el proxy debe tener VAPID configurado, y la app debe tener un Service Worker.

**Caso A — app sin SW propio:** copiá `node_modules/@dotrino/proxy-client/sw/dotrino-push-sw.js` a tu carpeta pública y pasá `swPath`:
```js
await client.enablePush({ publicKey, sign, swPath: '/dotrino-push-sw.js' })
```

**Caso B — PWA con SW propio (vite-plugin-pwa/Workbox, etc.):** NO registres un segundo SW (clobbearía el tuyo). En su lugar, inyecta los handlers de push en tu SW existente y llama a `enablePush()` **sin** `swPath` (usa el SW activo):
```js
// vite.config.js → VitePWA({ workbox: { importScripts: ['dotrino-push-sw.js'] } })
// (copiá el SW a public/ para que importScripts lo encuentre)
await client.enablePush({ publicKey, sign })   // reutiliza navigator.serviceWorker.ready
```

```js
import { Identity } from '@dotrino/identity'

const id = await Identity.connect()
await client.connect()

// (1) identify primero: el push se liga a la MISMA pubkey del vault.
const data = { op: 'identify', publickey: id.me.publickey, token: client.token, ts: Date.now() }
const { signature } = await id.signData(data)
await client.identify({ data, signature })

// (2) Activar push: crea la subscription y la registra (firmada por el vault)
//     en el proxy. La VAPID se pide sola si no la pasás. Para una PWA con SW
//     propio, omite swPath (usa el SW activo); ver "Caso B" arriba.
await client.enablePush({
  publicKey: id.me.publickey,
  sign: (d) => id.signData(d)        // mismo firmante que identify
})

// Desactivar (cancela local + borra del proxy):
await client.disablePush({ publicKey: id.me.publickey, sign: (d) => id.signData(d) })
```

El Service Worker, al recibir el timbre, hace `postMessage({ type: 'cc-push-ring' })` a las ventanas abiertas (para que la app reconecte y drene la cola) y, si no hay ventana visible, muestra una notificación genérica. Al hacer click enfoca/abre la app. Personalizá título/cuerpo editando el archivo del SW.

> **Privacidad:** vos nunca manejás la push-subscription de un contacto — solo su pubkey. "Mandarle un push" no es una acción aparte: es `sendByPubkey(pubkeyDelAmigo, ...)`; si está offline, el proxy le toca el timbre solo.

### La marca del timbre: de qué es, sellado

El timbre no dice de quién es ni de qué. Con `ringMark`, quien envía lo dice sellado al aparato que
recibe, y el proxio lo copia en el timbre (`sealed`) sin poder abrirlo:

```js
new WebSocketProxyClient({ …, ringMark: (payload, { app }) => ({ k: 'msg', m: payload.mid, c: '' }) })
// k: 'msg' | 'req' | 'seen' → timbra con marca · 'none' → va callado · null → timbra sin marca

const { mark, from } = await client.openRing(ring.sealed)   // sin red; `from`: la llave que la selló
```

- El pilar no sabe qué es cada mensaje: la tabla la pone la app (`@dotrino/profile/friends` trae la del
  messenger). Sin `ringMark`, todo como siempre.
- Todas las marcas miden lo mismo. `m` y `c`: hasta 64 caracteres ASCII visibles; si no, sale sin marca.
- `openRing` solo dice qué llave la selló: si se le cree lo decide la app, con su libreta.
- `quiet` y la marca se conservan al caer de un token muerto a la cola, y en cada parte.
- **El service worker no puede abrirla**: la llave no sale del iframe de la identidad. Si hay una ventana
  escondida, le manda `cc-push-ring` con un puerto y espera 3 s:

```js
navigator.serviceWorker.addEventListener('message', async (ev) => {
  if (ev.data?.type !== 'cc-push-ring' || !ev.ports[0]) return
  ev.ports[0].postMessage({ show: await whatToShow(ev.data.payload.sealed) })  // { title, body, tag, url }, o null: nada
})
```

  Sin ventana, o si no contesta, sale el aviso genérico.

## Despertar a una bóveda que no vive conectada (0.37.0+)

Una bóveda en una función (AWS Lambda) no puede quedarse conectada: solo existe mientras
trabaja. Registra una URL y el proxio la llama cuando llega algo para su cuenta y no hay
nadie suyo conectado; el mensaje espera en la cola de siempre y se entrega al identificarse.

```js
await client.registerWake({ publicKey: commPub, sign: commSign, url: 'https://…/wake?k=…', acta, channel })
```

Con `channel` (0.38.0+), listar ese canal vacío también la despierta, y `list()` devuelve el
array con `waking: true` para que quien busca espere unos segundos.

- **El `acta` no sale de aquí** (0.85.0+, websocket-proxy ≥ 1.18.0): al proxio va su credencial de ruta
  (`acta.route`), que no lleva nombres. Vale igual para `identifyAs({ acta })`; pasa el acta siempre que
  pases `cert`, o irá el papel entero.
- Firma la **llave de comunicación** de la bóveda (no la maestra); el `acta` prueba que es
  miembro de la cuenta, y el timbre se guarda para la cuenta (`profileId`).
- Necesita `websocket-proxy` ≥ 1.7.0. La URL lleva su propio secreto: el proxio es el único
  que la conoce además de la bóveda.

## Las señales del canal directo van cerradas (0.85.0+)

Para abrir WebRTC o Bluetooth las dos puntas se mandan sus direcciones, también las de la red de casa.
Cada cliente estrena una llave al arrancar y la dice en su saludo (`sk`); con ella el otro cierra sus
señales (`src/signalbox.js`). La app no hace nada. A un cliente anterior, que no dice su llave, le llegan
en claro hasta el corte.

## Push programado / auto-recordatorios (0.6.0+)

Además del timbre event-driven, puedes **programar un push a tu PROPIA pubkey** para una hora futura: el proxy lo dispara aunque la app esté cerrada (despierta el mismo SW). Es **self-only** — el target es siempre la pubkey que firma, así nadie puede programar pushes a terceros (sin vector de spam). Requiere haber activado push (`enablePush`) para que haya una subscription que timbrar.

```js
// One-shot: dentro de 1 hora
const { jobId, nextFire } = await client.schedulePush({
  publicKey: id.me.publickey,
  sign: (d) => id.signData(d),
  when: Date.now() + 3600_000,
  payload: { title: 'Recordatorio', body: 'Revisá tus pronósticos' } // opcional; se queda en este navegador
})

// Recurrente (cron + timezone IANA): lunes 08:30 hora de Buenos Aires
await client.schedulePush({
  publicKey: id.me.publickey,
  sign: (d) => id.signData(d),
  cron: '30 8 * * 1',
  tz: 'America/Argentina/Buenos_Aires'
})

const jobs = await client.listScheduledPushes({ publicKey: id.me.publickey, sign: (d) => id.signData(d) })
await client.cancelScheduledPush({ publicKey: id.me.publickey, sign: (d) => id.signData(d), jobId })
```

Notas:
- **One-shot vs recurrente**: pasá `when` (Date|ms) **o** `cron` (+ `tz`). El cron es de 5 campos (estándar).
- **Catch-up**: si el proxy estuvo caído cuando vencía un job, **no** lo dispara tarde — los one-shot vencidos se descartan y los recurrentes avanzan al próximo futuro.
- **El texto no sale del navegador** (0.85.0+): al proxio va cuándo suena y una referencia al azar; `payload` se guarda aquí (Cache API) y el service worker lo busca al sonar. La app tiene que servir el `sw/dotrino-push-sw.js` de esta versión: uno anterior enseña el aviso genérico. Donde no hay Cache API (Node), `payload` lanza `no-local-store`.
- **Best-effort**: un recordatorio es un timbre puro (no un mensaje); si al disparar no hay subscription activa, no pasa nada (no se encola).
- **Dirigido a la app** (0.40.0+, proxio ≥ 1.9.0): con `app` en el cliente, el recordatorio suena solo en la suscripción de esa app, no en todas las apps del perfil que tengan push. `listScheduledPushes` devuelve el `app` de cada uno.

## Eventos

| evento              | argumentos                       |
|---------------------|----------------------------------|
| `connect`           | —                                |
| `token`             | `(token)`                        |
| `disconnect`        | `({ code, reason })`             |
| `error`             | `(error)`                        |
| `message`           | `(from, payload, { raw, ts })`   |
| `channel_joined`    | `(channel, token)`               |
| `channel_left`      | `(channel, token)`               |
| `peer_disconnected` | `(token, channel?)`              |
| `reconnecting`      | `(attempt, maxAttempts)`         |
| `reconnect_failed`  | `(attempts)`                     |
| `abuse_notice`      | `({ from, operation, severity, timestamp })` — el proxy avisa que `from` está enviando demasiado. Las apps pueden penalizar el ranking de ese token. |

## Reconexión: espera creciente y al azar (0.45.0+)

Tras una caída, cada reintento espera `reconnectDelay` (por defecto 3 s) más un azar dentro de una
ventana que se dobla en cada intento fallido, hasta `reconnectMaxDelay` (por defecto 30 s): 3–6 s,
3–9 s, 3–15 s, 3–27 s y de ahí 3–33 s. La ventana vuelve a empezar al abrir.

El azar es para el reinicio del proxio: todos sus clientes pierden el socket a la vez, y con una
espera fija volvían todos en el mismo segundo. El proxio identifica unas 2.500 conexiones por segundo
(medido el 2026-10-25), así que 100.000 bóvedas lo tenían unos 40 s saturado al volver.

## Errores: comprueba por `code`, nunca por la frase

Cuando una petición falla, el `Error` trae un **`code` estable**. Empareja por
ahí: el texto es para leerlo un humano y puede cambiar o traducirse, y una
comprobación por frase se rompe **en silencio** el día que eso pase.

| `code` | Cuándo |
|---|---|
| `NOT_CONNECTED` | se pidió algo sin conexión abierta |
| `CONNECTION_CLOSED` | se llamó a `close()` con peticiones en vuelo: se cortan en el acto en vez de esperar el timeout |
| `REQUEST_TIMEOUT` | el proxy no contestó en 10 s |
| `unsealed` | se intentó mandar un mensaje dirigido en claro con `requireSealed` |
| `no-encpub` | nadie ha anunciado la llave de cifrado de ese destinatario |
| `encpub-unverified` | llegó una llave que esa identidad no firmó (un proxio hostil, un sobre manipulado) |
| `no-encpub-support` | el proxio no sirve el directorio de llaves (anterior a `websocket-proxy` 1.1.0) |
| `no-signature` | `sign()` no devolvió firma. **No** es un fallo de red: eso se arregla en la bóveda |

```js
try {
  await client.publish('sala')
} catch (e) {
  if (e.code === 'NOT_CONNECTED') reconectar()
  else if (e.code !== 'CONNECTION_CLOSED') mostrarError(e)   // cerrar fue decisión nuestra
}
```

## Diseño

- Sin heartbeat ni polling de respaldo: cada app decide su política.
- Reconexión simple con backoff fijo (configurable).
- Las operaciones de canal devuelven `Promise` (timeout 10 s). `close()` las
  rechaza en el acto (`CONNECTION_CLOSED`): lo que estaba en vuelo ya no va a
  llegar, y esperar el timeout completo solo retrasa la mala noticia.
- La firma usa JSON canónico (claves ordenadas) para que el proxy verifique con la misma representación.

## Publicación (npm)

Paquete público en npm: `@dotrino/proxy-client`.

```bash
npm login                 # requerido (scope @dotrino, --access public)
npm version               # ya está en 0.5.0; usar `npm version patch|minor` para futuros bumps
npm publish --access public
```

Tras publicar, las apps actualizan con `npm i @dotrino/proxy-client@latest`
y, para Web Push, copian el Service Worker a su carpeta pública:

```bash
cp node_modules/@dotrino/proxy-client/sw/dotrino-push-sw.js public/
```

## Licencia

MIT

## Deuda conocida

`test/protocol.test.mjs` tiene **tests intermitentes**: esperan frames con un timeout de
10 s y, con la máquina cargada, fallan ~1 de cada 5 pasadas (`list devuelve los tokens`,
`dos peticiones a la vez`). No es una regresión — falla igual en cualquier commit — pero
un test que a veces pasa enseña a ignorar el rojo, que es peor que no tenerlo.
