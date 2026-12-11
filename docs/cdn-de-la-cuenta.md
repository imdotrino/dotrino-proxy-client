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

Las respuestas (`offer`, `reply` y lo que se vuelve a mandar) van **al token** de quien preguntó.
Entre dos proxios federados el mensaje llega sin token (`from: null`): entonces van **por su llave,
efímeras**, con la app de quien las recibe (`app` del `ask` para el `offer`, la del sobre para lo que
se vuelve a mandar, `cdn` si no hay).

Una lista que no es de huellas se rechaza entera (`cdn-bad-offer`, `cdn-bad-reply`). Un `offer` de
alguien que no es de la cuenta: `cdn-not-my-device`.

## Dónde está

| Pieza | Guarda | Pide |
|---|---|---|
| `@dotrino/proxy-client` ≥ 0.66.0 | con `cdnStore` (`fileCdnStore` de `@dotrino/proxy-client/cdn-file` en Node; `memoryCdnStore` en memoria) | con `accountMembers`, solo |
| `@dotrino/remote-agent` ≥ 0.55.0 (terminal) | sí, en disco | sí |
| `dotrino-native` ≥ 0.69.0 (Android, iOS) | no | sí, con `SealedSession.accountMembers` |
| messenger ≥ 0.16.0 (PWA, Android 39, iOS 26) | no | sí |
| bóveda (`dotrino-vault`) | **pendiente** | — |

## Lo que no hace (todavía)

- **Guardar lo que otros mandaron.** Un amigo que escribe desde el navegador no guarda nada: si el
  teléfono pierde su copia, la terminal no la tiene, porque no la mandó ella. Para eso el aparato
  persistente tendría que guardar también lo que **recibe** para la cuenta (sobres con envoltura para
  todos los aparatos, que `@dotrino/identity` ya arma en el navegador) y el que lo baja tendría que
  aceptar que el remitente no sea el que se lo da. Es la fase siguiente.
- **Lo grande que fue por el buzón.** Se guarda el aviso, pero el archivo del buzón caduca con su
  propio TTL.
- **Recordar lo recibido entre sesiones.** Al reabrir, lo que llegó en vivo en la sesión anterior y
  todavía no se confirmó se vuelve a mandar una vez; la app lo descarta por su id.
