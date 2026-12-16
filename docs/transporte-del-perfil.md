# El transporte remoto sale del perfil: TURN y buzón en un cajón de la bóveda

> Decidido por el dueño el 2026-12-06. Estado: fases 1 a 5 hechas. Las fases están al final.
>
> **Cambio del dueño, 2026-12-15 (manda sobre lo de abajo).** *«Lo de los túneles en la escalera
> de comunicación fue un tremendo error: Cloudflare y ngrok tienen límites muy bajos.»*
> - **Fuera el túnel** (Cloudflare Quick Tunnel / ngrok, `TUNNEL_PROVIDER`): se quita de
>   `@dotrino/remote-agent` (`ephemeral.js`) y de la dirección «lo grande se pide al que envía por
>   un túnel» (§4).
> - **El proxio vuelve a llevar lo grande, en partes de 768 KB**: hasta **25 MB en vivo** y
>   **8 MB esperando en la cola** (los topes de antes del 2026-12-06). El proxio sigue rechazando
>   cada mensaje de más de 768 KB más el sobre (`too-big-for-relay`): eso no cambia, porque cada
>   parte cabe.
> - **El TURN del perfil y el buzón S3 del perfil se quedan.** El buzón va antes que el proxio.
>   El TURN del proxio no vuelve.
>
> **Y el mismo día, el túnel vuelve con respaldo** (proxy-client 0.75.0, remote-agent 0.62.0): *«me
> suma los túneles de ngrok y cloudflare, solamente si al fallar subiera de escalón y no fallara
> silenciosamente como lo hizo»*. Va antes del buzón S3 (es gratis). Falló en silencio por dos
> lados, y los dos se cierran: al subir, el túnel REEMPLAZABA al bucket (si no abría, el envío
> fallaba entero); ahora se prueba el siguiente almacén y se avisa (`transport_step_failed`). Al
> bajar, quien recibía emitía `mailbox_failed` y quien enviaba no se enteraba; ahora le contesta
> (`__dotrino_mailbox_nack`) y quien envía reenvía desde el escalón siguiente. Detalle en el README.
>
> La escalera desde el 2026-12-15:
>
> | | Camino | Lleva |
> |---|---|---|
> | 1 | socket local | todo |
> | 2 | WebRTC directo | todo |
> | 3 | Bluetooth | todo (lento) |
> | 4 | WebRTC por el TURN del perfil | todo |
> | 5a | túnel del agente (Cloudflare/ngrok, asíncrono) | lo de más de 768 KB sin canal directo, si el perfil lo pide |
> | 5b | buzón del perfil (S3, asíncrono) | lo mismo, si no hay túnel o falló |
> | 6 | el proxio, en partes | 25 MB en vivo, 8 MB en la cola |
>
> Lo de más de 768 KB espera hasta 10 s al canal directo; si no abre, túnel; si no, buzón; si no,
> proxio en partes; si no cabe, `needs-direct-or-config` con lo que dijo cada uno (proxy-client 0.75.0).

## 1. Qué cambia

- **Se elimina el TURN público.** El proxio deja de dar credenciales TURN (`turn-credentials`)
  pagadas por Dotrino. El escalón 4 pasa a ser **el TURN del perfil**: lo pone el usuario, en su
  bóveda.
- **El proxio solo lleva mensajes de hasta 768 KB** (`PROXY_PART_BYTES`, un trozo). Lo que va
  partido en trozos ya no pasa por el proxio, ni en vivo ni en la cola offline. El servidor
  también lo exige.
- **Lo que pasa de 768 KB sale por** el socket local, WebRTC directo (misma red o VPN),
  Bluetooth, el TURN del perfil o el buzón del perfil. Si no hay ninguno, falla con un error
  claro (§5).
- **Dotrino es un perfil más.** Su TURN va en el cajón `transport` de la cuenta de Dotrino, y
  sus servicios y bots lo leen de ahí, igual que cualquier usuario.

La escalera queda así:

| | Camino | Lleva |
|---|---|---|
| 1 | socket local | todo |
| 2 | WebRTC directo | todo |
| 3 | Bluetooth | todo (lento) |
| 4 | WebRTC por el **TURN del perfil** | todo |
| — | **buzón del perfil** (asíncrono, §4) | lo grande, cuando no hay canal en vivo |
| 5 | el proxio | hasta 768 KB |

## 2. El cajón `transport`

Un cajón del perfil como cualquier otro: se lista en el admin, se edita igual y no tiene casos
especiales. Su apartado en la consola de la bóveda se llama **Transporte**.

**TURN.** `TURN_PROVIDER` vale `cloudflare` o `coturn`.

| Proveedor | Variables | Cómo se emite una credencial corta |
|---|---|---|
| `cloudflare` | `TURN_KEY_ID`, `TURN_KEY_API_TOKEN` | API `generate-ice-servers` de Cloudflare |
| `coturn` (`use-auth-secret`) | `TURN_URLS`, `TURN_SECRET` | `username = <caduca>:<aparato>`, `credential = base64(HMAC-SHA1(TURN_SECRET, username))` |

Se descartan las credenciales TURN fijas: cada aparato tendría una credencial que no caduca.

**Buzón** (cualquier almacén compatible con S3: AWS S3, R2, B2, MinIO).

| Variable | Qué es |
|---|---|
| `MAILBOX_ENDPOINT` | URL del servicio (vacía = AWS) |
| `MAILBOX_REGION` | región |
| `MAILBOX_BUCKET` | bucket; necesita CORS para `PUT` y `GET` desde las apps |
| `MAILBOX_ACCESS_KEY_ID`, `MAILBOX_SECRET_ACCESS_KEY` | llave con permiso solo sobre ese bucket |
| `MAILBOX_TTL_HOURS` | cuánto vive un objeto; la bóveda lo usa en las URLs, y el bucket debe tener una regla de ciclo de vida igual o mayor |

## 3. Quién emite: cada aparato de la cuenta

La bóveda cerrada no abre cajones (abrir pide la llave de recuperación, que solo existe con la
bóveda abierta), así que no puede emitir nada: cada aparato saca sus credenciales del cajón.

- **Sin permiso: lo recibe todo aparato de la cuenta** (dueño, 2026-12-07; identity ≥ 0.144.0).
  Del 2026-12-06 al 07 hubo un permiso `transport` que se concedía a mano; sobraba y salió (un acta
  que lo lleve lo ignora). La única excepción es la llave de comunicación de la bóveda (`cn: vault`),
  que no recibe cajones. El scope `vault:secrets:transport` lo trae todo miembro (`memberScopes`).
- **La bóveda envuelve el cajón `transport` a todos los aparatos** (`memberCanReadSecrets`) y al
  servirlo decide solo el acta: no le pide su scope al certificado (`drawerChainScope`, vaultd ≥
  0.202.0), porque los emitidos antes no lo llevan y renovarlos pide la bóveda abierta.
- **El aparato lo pide por `vault.secrets`**, el mismo mostrador que un servicio, con
  `publicOnly`: **las variables del cajón se guardan públicas**, para que pedirlas no haga sonar
  el teléfono.
- **En el navegador, el cajón se abre dentro del iframe de identidad** (identity ≥ 0.142.0,
  `identity.vaultTransport(op)`), con `openDrawer` de `@dotrino/vault/drawer`. A la app solo le
  sale lo corto:

| `op` | Devuelve |
|---|---|
| `status` | `{ turn, mailbox }`, sin valores |
| `ice` | `{ iceServers, expires }`, credenciales de 10 min |
| `mailbox` | `{ put, get, key, expires }`, dos URLs firmadas para el mismo objeto nuevo |

- Errores con `code`: `not-paired`, `no-transport-permission`, `no-turn`, `no-mailbox`,
  `transport-incomplete`, `turn-provider-error`.
- Las credenciales y URLs se calculan con `profileTransport.js` de este paquete (funciones puras,
  URLs SigV4 comprobadas contra botocore). Kotlin y Swift hacen lo mismo en `dotrino-native`
  (`ProfileTransport`, `VaultClient.transportVars`, mismos vectores).
- **Bóveda apagada:** el aparato guarda el cajón abierto en memoria 5 min. Pasado eso, sin bóveda
  (ni réplica) no hay TURN ni buzón: lo pequeño sigue por el proxio y lo grande falla con §5.
- **Lo paga el usuario:** el ancho de banda del TURN y el del buzón van a su cuenta de Cloudflare,
  a su VPS o a su bucket.
- **Lo que cuesta:** las llaves del cajón están en cada aparato con el permiso (en el iframe, no en
  la app). Por eso el permiso no se da al emparejar.

## 4. El buzón

Para cuando no hay canal en vivo (el otro está apagado o detrás de un NAT sin TURN):

1. **Una sola copia para todos los aparatos** (dueño, 2026-12-07: *«solo debería mandar la url del
   paquete para que lo baje cada device»*). El que envía cifra el mensaje UNA vez con una llave
   nueva (AES-256-GCM).
2. Pide `transport.mailbox` a su bóveda y sube eso con el `PUT` firmado.
3. A cada aparato le manda por el proxio un aviso pequeño, sellado para él:
   `{ t: '__dotrino_mailbox', get, sha256, size, k, key, iv, expires }`. Desde proxy-client 0.71.0
   puede traer también `id`, el del mensaje (el mismo en cada reintento): quien ya lo tiene no lo baja
   otra vez (`hasMessage`). El aviso entra en la cola
   offline de 24 h como cualquier mensaje pequeño. El sello dice quién envía; el `sha256`, que lo
   bajado es lo subido; la `key`, cómo abrirlo.
4. El destinatario baja el `GET`, comprueba el `sha256`, lo descifra y lo entrega a la app como si
   hubiera llegado por el canal. La app no se entera de por dónde vino.
5. **El bucket borra solo** (su regla de caducidad, igual o mayor que `MAILBOX_TTL_HOURS`). El
   destinatario no borra nada (dueño, 2026-12-07).

El almacén ve bytes cifrados, tamaño y horas. No ve el contenido ni quién es el destinatario.
El destinatario no necesita tener nada configurado: baja del bucket del que envía. Desde
proxy-client 0.56.0 y dotrino-native 0.58.0; antes se subía un sobre sellado por aparato.

**En partes (proxy-client 0.73.0, dueño 2026-12-15):** hasta 64 MB, un objeto como antes; más,
un objeto por parte de 64 MB, cada uno con su URL firmada (`transport.mailbox()` una vez por parte)
y cifrado con la misma llave, un nonce por parte y `i/n` autenticado. El aviso lleva `parts:
[{ get, sha256, size }]` en vez de `get`/`sha256`. Tope: 2 GB en total (antes 512 MB). Quien
recibe sigue armando el mensaje entero en memoria: la app lo recibe entero.

**El servidor propio por túnel** (remote-agent 0.49.0 a 0.60.0) se quitó el 2026-12-15 por fallar
en silencio y volvió el mismo día como un escalón con respaldo (remote-agent 0.62.0): con
`TUNNEL_PROVIDER` (y `NGROK_AUTHTOKEN` para ngrok) en el cajón, el agente da `transport.tunnel()`
además de `transport.mailbox()`, y el pilar prueba el túnel primero. Ya no reemplaza al bucket.

## 5. Sin camino: error claro

Más de 25 MB (u 8 MB con el otro desconectado), sin canal directo ni TURN ni buzón:

- código `needs-direct-or-config`;
- mensaje (en): `the proxy carries at most 25 MB live and 8 MB waiting for a device that is
  offline; more than that works on the same network (direct WebRTC), over Bluetooth, or with a
  TURN server or a mailbox set up in your vault`;
- las apps lo traducen y **dicen que en la misma red sí funciona** (WebRTC directo).

(Del 2026-12-06 al 2026-12-15 el tope del proxio era una parte, 768 KB.)

## 6. `proxy-client`

- Opción `transport: { ice(), mailbox() }`: las funciones que piden el transporte. Las da
  `@dotrino/identity` (`identity.vaultTransport('ice' | 'mailbox')`), y la app solo las pasa. Se quita
  `getTurnCredentials` y el `enableTurn` que pedía al proxio.
- Lo de hasta 768 KB sale ya por el mejor camino que haya. Lo de más espera al canal directo o
  al TURN (no puede ir por el proxio). Si no sale, va al buzón, y si no hay buzón, error de §5.
- Lo que llega con `__dotrino_mailbox` se baja, se comprueba, se descifra con la llave del aviso y se entrega como un mensaje más.
- El mismo contrato en Kotlin y Swift (`dotrino-native`).

## 7. El proxio

- Fuera `turn-credentials`, `turnCredentials.js`, `turnUsage.js` y las variables de TURN del
  cajón `proxy`.
- Rechaza un mensaje de más de 768 KB (más el sobre), en vivo y en la cola, con
  `too-big-for-relay`. Sube el `protocol` (`@dotrino/compat`): un cliente viejo que mande trozos
  recibe un error, no silencio.

## 8. Lo afectado

| Pieza | Qué pierde | Qué hace |
|---|---|---|
| qrshare | archivos por el proxio | directo, TURN del perfil o buzón |
| messenger | adjuntos grandes por el proxio | lo mismo, transparente vía `proxy-client` |
| terminal `send` / remote-agent | envíos de más de 768 KB en partes | lo mismo |
| respaldos entre bóvedas (tope 25 MB) | el paso por el proxio | WebRTC (werift) directo o TURN del perfil |
| Dotrino (servicios, bots) | el TURN que pagaba el proxio | la llave de Cloudflare pasa del cajón `proxy` al `transport` de la cuenta de Dotrino |

## 9. Fases

1. **Bóveda y permiso — hecha (2026-12-06; el permiso salió el 07, ver §3):** permiso `transport` (identity 0.141.0), el cajón
   se envuelve por permiso (vaultd 0.200.0 / vault 0.124.0), `identity.vaultTransport` (identity
   0.142.0) y `profileTransport.js` (proxy-client 0.52.0). Smoke: `dotrino-test`
   `smoke:profile-transport`. Falta: la extensión con el núcleo nuevo, y un apartado propio
   «Transporte» en la consola (hoy el cajón se edita como cualquier otro).
2. **`proxy-client` y `dotrino-native` — hecha (2026-12-06):** fuente de TURN desde la bóveda,
   corte de 768 KB, buzón transparente y error de §5 (proxy-client 0.53.0, dotrino-native 0.56.0).
   Probado: vectores compartidos y, en nativo, e2e contra proxio y bóveda reales
   (`dotrino-native/test-vectors/e2e-transport.mjs`) en Kotlin y Swift. Lo que no hay en nativo:
   `sendSealed` por pubkey no busca el token del otro para ir directo (va al buzón o falla).
3. **Proxio — hecha (2026-12-06):** websocket-proxy 1.12.0, `protocol: 3`: fuera
   `turn-credentials` (contesta `turn-removed`), `turnCredentials.js`, `turnUsage.js` y `alerts.js`;
   un mensaje de más de 768 KB más 64 KB de sobre se rechaza con `too-big-for-relay`, en vivo y en
   la cola. Desplegado en proxy1 y proxy2. **Falta (del dueño):** poner la llave de Cloudflare en el
   cajón `transport` de la cuenta de Dotrino y quitar `TURN_KEY_*` del cajón `proxy`; las dos cosas
   piden abrir la bóveda con su contraseña.
4. **Apps — hecha en lo que pedía TURN (2026-12-06):** `identity.transport` (identity 0.143.0) e
   `identitySealing(identity)` lo lleva solo (proxy-client 0.54.0); remote-agent 0.44.0 lo pasa en
   el navegador; `enableTurn(profile)` en nativo (dotrino-native 0.57.0). Desplegadas con los
   pilares nuevos: messenger (traduce `needs-direct-or-config`), terminal, escritorio remoto, eco,
   gridgame, chess, cuarenta, padel, chat, temp, critters, diamonds, mundial, trueque, home,
   perfil, gastos e ia; y las nativas de terminal (Android e iOS), escritorio remoto y grabador
   (Android). **Node (2026-12-06):** remote-agent 0.45.0 saca el transporte del cajón con la
   llave de cifrado del enlace (`src/transport.js`) y se lo da a su conexión; `identityFromLink`
   expone `transport`. Subidos: terminal-agent 0.59.0, remote-desktop-agent 0.11.0, ia-agent 0.10.0,
   expenses-agent 0.3.0, content 0.8.0, sealers 0.12.0 (sin transporte: mensajes pequeños) y
   social-bot 0.5.0. **Falta vaultd**: su llave de
   comunicación no tiene `encPub` en el acta a propósito (no se le envuelven cajones), así que la
   bóveda cerrada no puede abrir su propio cajón `transport`; pide una decisión del dueño. Sigue en
   proxy-client 0.47 mandando partes por el proxio, que no las ve. Tampoco bots (proxy-client
   0.36). También la extensión de contraseñas (copia vieja) y las apps
   nativas que no pedían TURN (messenger, notas, padel, contraseñas, songbook), que lo ganan al
   subir su submódulo y llamar `setTransport`/`enableTurn(profile)`. La pestaña «Transporte» está en la TUI y la
   ventana de la bóveda (vaultd 0.201.0); falta en la consola web.
5. **Roadmap — hecha (2026-12-06):** proxy 1.12.0 con `protocol: 3` y las fichas al día
   (`@dotrino/roadmap` 0.4.98). En `broken`: identity 0.142.0, 0.142.1 y 0.143.0, que importaban
   `@dotrino/vault` por su nombre en lo que las apps empaquetan. Las proxy-client que mandan partes
   al proxio (0.33–0.52) **no** se marcaron: siguen funcionando, porque el proxio no ve las partes, y
   marcarlas bloquearía la bóveda, que todavía no puede subir (ver fase 4).

## 10. Pendiente, fuera de esta fase

- **Drive como buzón:** sirve entre aparatos de la misma cuenta de Google (`appDataFolder`). Para
  otra persona exige enlace público y ata la transferencia a la cuenta de Google.
- **Túnel**: quitado y vuelto el 2026-12-15, ahora con respaldo (ver arriba).
