# El CDN de la cuenta

> Dueño, 2026-12-11: *«los dispositivos persistentes deberían poder ser una especie de CDN de
> mensajería»*, *«vault y terminal por ejemplo»*. Guardan **7 días**, y lo hace **todo aparato
> Node** sin configurar nada.

## El problema

Lo que un aparato manda por pubkey espera en la cola del proxio 24 h, **una copia por aparato
destinatario**, y la cola se vacía al entregar. Si esa copia se pierde, ese aparato no lo tiene
nunca. Las formas de perderla que se vieron:

- el aparato estuvo apagado más de 24 h;
- la bajó una página que se estaba cerrando (token muerto);
- el que mandaba reintentaba con la cuenta en memoria y se reinició a mitad.

Caso real: `dotrino-terminal send` al messenger. Un aparato lo tenía y el otro nunca lo tuvo.

## La idea

El aparato que **manda** y está siempre encendido (la terminal, la bóveda) **guarda el sobre** que
mandó, por destinatario, 7 días. El aparato que **recibe** le pregunta, al conectarse, qué tiene para
él, y baja lo que le falta. Lo que se vuelve a mandar es **el mismo cable** de la primera vez: el
sobre sellado tal cual. No se abre nada para guardarlo ni para darlo, y la app lo recibe por el
camino de siempre (y lo descarta si ya lo tenía, por su id).

## Contrato (lo cumplen igual JS, Kotlin y Swift)

Los mensajes del CDN son **del transporte**: no suben a la app, van en claro (no llevan nada del
usuario, solo huellas) y se marcan con `t: "__dotrino_cdn__"`.

### Huella

`h` = sha-256 de `"s" + cable` si el cable es texto (UTF-8), o de `0x62 + cable` si son bytes; los
**primeros 16 bytes en hex minúsculas** (32 caracteres). El cable es el `message` del frame tal
como sale y llega por el proxio.

### Guardar (el que manda)

Todo sobre sellado que sale **por pubkey** y no es efímero se guarda, una vez por destinatario:
`{ h, to, app, ts, wire }`. `to` es la llave del destinatario en forma única
(`kty|crv|x|y` de su JWK; si no es JWK, la cadena). `app` es la app del frame. Se borra a los 7 días,
cuando el destinatario dice que lo tiene, o si el almacén pasa de 256 MB (lo más viejo primero).

Lo que sale por un canal directo no se guarda: llegó en vivo o falló en voz alta.

### Guardar lo recibido (0.67.0)

> Dueño, 2026-12-11: «si abres dos messenger, el uno sí debería ser CDN del otro».

Un aparato con almacén **y** `accountMembers` guarda también lo que **le llega** por el proxio, si
el sobre va además para otro aparato de su cuenta: `{ h, to, app, ts, wire, from }`, con `from` el
`from_publickey` que puso el proxio. Para saber para quién va se mira el `wrap` del sobre v2 (texto,
o la `k` de un sobre binario): sus llaves son `encKeyId` de la llave de cifrado de cada destinatario
(SHA-256 del JWK canónico `{crv,kty,x,y}`, hex, 16 caracteres; vector en las pruebas). Se guarda
solo para los miembros cuya `encPub` está ahí. No se guarda:

- un sobre que no es v2 (el viejo de una sola llave no dice para quién va);
- para un miembro sin `encPub` en el acta (no se puede comprobar);
- para el aparato que lo mandó;
- un cable de más de 512 KB (al darlo va en base64 y tiene que caber en los 768 KB del proxio).

Al darlo (`want`), lo que mandó el propio aparato sale tal cual, como antes. Lo recibido va dentro
de un **`item`**, porque el proxio pondría como remitente al que lo guarda:
`{ t, op: "item", from, app, w: "<cable de texto>" }` o `{ …, b: "<cable binario en base64url>" }`.
El que lo recibe comprueba que el `item` viene de un aparato de su cuenta (`cdn-not-my-device`), lo
descarta si ya tenía esa huella, y lo entrega a la app como un mensaje más con
`fromPubkey: from`, `via: "cdn"`, `cdnFrom: <el que lo guardó>` y `queued: true`. No hace falta
creerle al que lo guarda: el sobre lo selló la llave del remitente, y la app lo comprueba igual que
siempre (`@dotrino/profile/friends` compara esa llave con la de `fromPubkey`).

### Pedir (el que recibe)

1. **`ask`** — el que recibe, a cada aparato de su cuenta (`accountMembers`), por pubkey y efímero:
   `{ t, op: "ask", app }`. `app` es la de esta conexión, o `null` para todas. La app del frame es la
   misma; sin app, `cdn` (la reciben las conexiones sin app, que son los agentes Node).
   Se manda al identificarse (después de vaciar la cola) y **30 s después de recibir algo de un
   aparato de la cuenta** (eso confirma lo recibido y trae lo que faltó por el camino).
2. **`offer`** — el que guarda, al token que preguntó: `{ t, op: "offer", h: [huellas] }`, como mucho
   500 por mensaje. Solo lo guardado para **`from_publickey`** de la petición, que lo pone el proxio
   (la conexión se identificó firmando). Si no guarda nada, no contesta.
3. **`reply`** — el que recibe, solo si el `offer` viene de un aparato de su cuenta:
   `{ t, op: "reply", want: [huellas que no tiene], have: [huellas que ya tiene] }`. «Tener» es haber
   recibido ese cable en esta sesión.
4. El que guarda **olvida** lo de `have` y **manda tal cual** lo de `want` al token, como un mensaje
   normal. Lo de `want` se sigue guardando hasta que un `reply` posterior lo dé por recibido.

**Por la escalera (0.68.0).** Todo lo del CDN (`ask`, `offer`, `reply`, lo que se vuelve a mandar
y los `item`) sale por el camino más directo que haya: al token de quien preguntó por su mejor canal
abierto (socket local, WebRTC directo, Bluetooth, WebRTC por TURN), y si no hay, por el proxio. Sin
token (entre dos proxios federados llega `from: null`) se usa el canal directo abierto con esa llave,
y si no hay, va **por su llave, efímero**, con la app de quien lo recibe (`app` del `ask` para el
`offer`, la del sobre para lo que se vuelve a mandar, `cdn` si no hay). Nunca espera a que se abra
un canal. Lo que llega por un canal directo pasa por lo mismo que lo del proxio: lo del CDN no sube a
la app, y lo demás cuenta como recibido y se guarda para los otros aparatos si va también para ellos.

**Preguntar al descubrir (0.68.0).** Cuando un aparato de la cuenta aparece cerca (su `hi` en la red
local, que va cifrado con su llave, o su saludo por el socket de esta máquina), se le manda un `ask`
en el acto, una vez por minuto como mucho. En el navegador no hay UDP: la web pregunta al
identificarse y cuando le llega algo de otro aparato de la cuenta.

Una lista que no es de huellas se rechaza entera (`cdn-bad-offer`, `cdn-bad-reply`). Un `offer` de
alguien que no es de la cuenta: `cdn-not-my-device`.

## Dónde está

| Pieza | Guarda | Pide |
|---|---|---|
| `@dotrino/proxy-client` ≥ 0.66.0 | con `cdnStore` (`fileCdnStore` de `@dotrino/proxy-client/cdn-file` en Node; `memoryCdnStore` en memoria) lo que manda; ≥ 0.67.0, también lo recibido para la cuenta | con `accountMembers`, solo; ≥ 0.67.0 entiende `item`; ≥ 0.68.0 por la escalera y al descubrir en la red local |
| `@dotrino/remote-agent` ≥ 0.55.0 (terminal ≥ 0.70.0 por la escalera) | sí, en disco | sí |
| `dotrino-native` ≥ 0.69.0 (Android, iOS) | ≥ 0.70.0: lo recibido para la cuenta, en memoria (`Cdn.Store`) | sí, con `SealedSession.accountMembers`; ≥ 0.70.0 entiende `item`; ≥ 0.71.0 por la escalera y al descubrir en la red local |
| messenger ≥ 0.16.0 (PWA, Android 39, iOS 26) | ≥ 0.17.0 (PWA; Android 40 e iOS 27 con 0.18.0): en memoria, mientras está abierta | sí |
| bóveda (`dotrino-vault`) | **pendiente** | — |

## Lo que no hace (todavía)

- **Lo que mandan las apps nativas.** Android e iOS guardan lo que reciben para la cuenta, no lo que
  mandan ellas.
- **Lo recibido después de cerrar la app.** La PWA y las nativas guardan en memoria: lo que
  recibieron para otro aparato se pierde al cerrarlas.
- **Una copia de más.** Un amigo manda un sobre por aparato, cada uno envuelto para todos. Si los dos
  aparatos estaban abiertos, el que pide recibe además la copia del otro, con otra huella; la app la
  descarta por su id.
- **Lo grande que fue por el buzón.** Se guarda el aviso, pero el archivo del buzón caduca con su
  propio TTL.
- **Bajar otra vez un archivo que ya se tiene, desde la 0.71.0.** El aviso del buzón lleva el `id` del
  mensaje (`sendSealed(…, { id })`) y quien lo recibe pregunta a la app (`hasMessage`) antes de bajarlo. Un
  aviso sin `id`, de una versión anterior, se baja y la app lo descarta al final.
- **Recordar lo recibido entre sesiones.** Al reabrir, lo que llegó en vivo en la sesión anterior y
  todavía no se confirmó se vuelve a mandar una vez; la app lo descarta por su id.
