# El transporte remoto sale del perfil: TURN y buzón en un cajón de la bóveda

> Decidido por el dueño el 2026-12-06. Estado: **diseño, sin implementar**. Las fases están al
> final.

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

## 3. Quién emite: la bóveda, no el aparato

Las llaves del cajón **no salen de la bóveda**. Un aparato pide y recibe algo corto y caducable,
sellado para él (como `vault.secrets`):

| Op | Devuelve |
|---|---|
| `transport.ice` | `{ iceServers, expires }`, credenciales de 10 min |
| `transport.mailbox` | `{ put, get, expires }`, dos URLs firmadas para el mismo objeto nuevo |
| `transport.status` | qué hay configurado (`{ turn: bool, mailbox: bool }`), sin valores |

- **Quién puede pedir:** cualquier miembro del acta de la cuenta. No hay permiso nuevo: sin
  transporte la cuenta no funciona, y una condición más no protege nada.
- **Bóveda apagada:** la petición va a otra bóveda encendida de la cuenta (regla de bóvedas
  apagadas). Si ninguna contesta, no hay TURN ni buzón: lo pequeño sigue por el proxio y lo
  grande falla con el error de §5.
- **Lo paga el usuario:** el ancho de banda del TURN y el del buzón van a su cuenta de Cloudflare,
  a su VPS o a su bucket.

## 4. El buzón

Para cuando no hay canal en vivo (el otro está apagado o detrás de un NAT sin TURN):

1. El que envía ya tiene el sobre sellado para el destinatario (bytes cifrados extremo a extremo).
2. Pide `transport.mailbox` a su bóveda, sube el sobre con el `PUT` firmado.
3. Manda por el proxio un aviso sellado, pequeño: `{ t: '__dotrino_mailbox', get, sha256, size,
   expires }`. El aviso entra en la cola offline de 24 h como cualquier mensaje pequeño.
4. El destinatario baja el `GET`, comprueba el `sha256` y lo entrega a la app como si hubiera
   llegado por el canal. La app no se entera de por dónde vino.

El almacén ve bytes cifrados, tamaño y horas. No ve el contenido ni quién es el destinatario.
El destinatario no necesita tener nada configurado: baja del bucket del que envía.

## 5. Sin camino: error claro

Más de 768 KB, sin canal directo ni TURN ni buzón:

- código `needs-direct-or-config`;
- mensaje (en): `more than 768 KB does not go through the proxy; it works on the same network
  (direct WebRTC), over Bluetooth, or with a TURN server or a mailbox set up in your vault`;
- las apps lo traducen y **dicen que en la misma red sí funciona** (WebRTC directo).

No hay repliegue al proxio.

## 6. `proxy-client`

- Opción `transport: { ice(), mailbox() }`: las funciones que piden a la bóveda. Las da
  `@dotrino/identity` (`identity.transport`), y la app solo las pasa. Se quita
  `getTurnCredentials` y el `enableTurn` que pedía al proxio.
- Lo de hasta 768 KB sale ya por el mejor camino que haya. Lo de más espera al canal directo o
  al TURN (no puede ir por el proxio). Si no sale, va al buzón, y si no hay buzón, error de §5.
- Lo que llega con `__dotrino_mailbox` se baja, se comprueba y se entrega como un mensaje más.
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

1. **Bóveda:** cajón `transport`, ops `transport.ice`, `transport.mailbox` y `transport.status`,
   apartado Transporte en la consola. En las cinco versiones (binario, pestaña, extensión, Lambda,
   consola). `identity.transport` en `@dotrino/identity`.
2. **`proxy-client`:** fuente de TURN desde la bóveda, corte de 768 KB, buzón transparente,
   error de §5. Lo mismo en `dotrino-native`.
3. **Proxio:** quitar el TURN público y aplicar el corte en el servidor. Mover la llave de
   Cloudflare al cajón `transport` de Dotrino.
4. **Apps:** pasar `identity.transport`, traducir el error y enlazar al apartado Transporte.
5. **Roadmap:** `protocol` nuevo, `requires` de cada pieza, y en `broken` lo que mande trozos al
   proxio.

## 10. Pendiente, fuera de esta fase

- **Drive como buzón:** sirve entre aparatos de la misma cuenta de Google (`appDataFolder`). Para
  otra persona exige enlace público y ata la transferencia a la cuenta de Google.
- **Túnel** (`dotrino-tunnel` propio, Cloudflare, ngrok): solo cuando el otro lado es un daemon o
  una app nativa. Iría como `TUNNEL_URL` por aparato, sin atarse a un proveedor.
