# Descubrirse y negociar sin el proxio: red local y misma máquina

> Diseño del 2026-12-09. Lo pidió el dueño: «negociar WebRTC sin el proxio», «me falta la
> negociación de socket y UDP en red local», «se pueden descubrir en la red local, no solo en la
> misma máquina». Decidido: el agente escucha un WebSocket **solo en 127.0.0.1**; las señales de la
> red local van por un **grupo multicast UDP propio**.

## Solo entre aparatos del acta (comunicación interna)

Dueño, 2026-12-09: *«un dispositivo solo busca la huella de los dispositivos en el acta, esta sería
comunicación interna. La comunicación con dispositivos fuera del acta se la dejamos al proxy.»*

Los tres caminos de aquí (red local, socket de la máquina, huella en el buzón) son **solo entre
aparatos de la misma cuenta**, los que están en su acta. Un `hi`, una señal o una conexión de
alguien que no está en el acta se ignora sin contestar. Hablar con cualquier otro (un amigo, un
contacto, otra cuenta) se negocia por el proxio, como hoy. El cliente recibe la lista de miembros
de quien lo monta (`accountMembers`: `pub` y `encPub` de cada miembro del acta); sin ella, estos
caminos no se encienden.

## Qué resuelve

Hoy dos aparatos de la misma red se encuentran y negocian WebRTC por el proxio (oferta, respuesta,
candidatos), y solo después hablan directo. Con esto:

1. **Se descubren** en la red local sin el proxio.
2. **Negocian** por la red local (o por el socket de la máquina).
3. **Hablan por el mejor camino**, que no cambia: socket local si están en la misma máquina,
   WebRTC directo si están en la misma red. La negociación local solo sirve para encontrarse y
   acordar; no es un canal de datos más.

El proxio sigue siendo el último recurso para la señalización, como lo es para los datos.

## Dónde existe

| Entorno | Red local (UDP multicast) | Misma máquina (WebSocket en 127.0.0.1) |
|---|---|---|
| Node (agente, bóveda, servicios) | anuncia, escucha y negocia | el agente **escucha**; otro proceso Node se conecta |
| Android / iOS (`dotrino-native`) | anuncia, escucha y negocia | — (no hay agente en la misma máquina) |
| Navegador | **no**: desde JS no hay UDP | **se conecta** al agente de su máquina |

El navegador no puede descubrir nada en la red local por sí solo: no tiene UDP ni mDNS, y una
página https no puede abrir `ws://` hacia otra IP de la red (contenido mixto). Lo que sí puede es
hablar con el agente de **su propia máquina** por `ws://127.0.0.1`. Si ese agente ya conoce a los
demás aparatos de la red, el navegador negocia con ellos **a través de su agente**, sin el proxio.
Sin agente en la máquina, el navegador sigue negociando por el proxio.

⚠️ Chrome pide permiso de **acceso a la red local** la primera vez que una página pública habla con
`127.0.0.1`. Ese permiso lo da el usuario; sin él, se negocia por el proxio como hoy.

## 1. Red local: el grupo

- Grupo **`239.255.77.68`**, puerto **`47768`** (alcance de organización; TTL 1, no sale de la red).
- Cada cliente con `lan: true` y `accountMembers` se une al grupo y escucha en ese puerto. No se
  abre TCP.

### Basura para todos menos para los miembros

Dueño: *«las huellas solo son distinguibles entre sus miembros, y basura para el resto»*. Nada de lo
que se manda dice en claro quién es, de qué cuenta, ni que es de Dotrino:

- **Llave de pareja**: cada par de miembros comparte una llave que sale de ECDH entre sus llaves de
  cifrado, las del acta (`members[].encPub`, firmada por la maestra). Nadie fuera de esos dos
  aparatos la puede calcular.
- **Paquete binario**, sin cabecera reconocible: una lista de entradas `etiqueta (8 bytes) ‖ largo
  (2) ‖ cifrado AES-GCM`. La etiqueta es un HMAC de la llave de pareja con la ventana de 10 min:
  cambia sola, y solo quien tiene la llave la reconoce. Quien no la tiene ve bytes al azar, y no
  puede seguir a un aparato por su etiqueta de una ventana a otra.
- **Descifrar bien prueba quién lo mandó**: solo el dueño de esa llave de cifrado del acta pudo
  hacerlo. No hace falta firmar cada paquete.
- Contador dentro de lo cifrado: se rechaza lo repetido.

### `hi`: aquí estoy

Al unirse, cada 30 s, al cambiar de token, y al ver el `hi` de un miembro nuevo (para que el otro
lo vea enseguida). Una entrada por cada miembro del acta, con
`{ t: 'hi', pub, token, app, n }`. Se guarda `pub → { dirección, token, visto }` y se olvida a los
90 s sin `hi`.

### `sig`: una señal

Las señales de WebRTC hacia un token de un miembro visto en la red van por **UDP unicast** a su
dirección, con una sola entrada: `{ t: 'sig', to, n, body }`. Una señal grande va en trozos.
Si a los 3 s no hay respuesta por la red local, esa negociación sigue también por el proxio. Subir
de escalón nunca bloquea.

## 2. Misma máquina: el WebSocket del agente

- El agente escucha en `127.0.0.1`, el primer puerto libre de **47770–47779**.
- Al conectar, el agente manda un reto; el cliente contesta en el formato de §1 (entrada con la
  llave de pareja). Solo atiende a miembros **del acta de su cuenta**; cualquier otra página o
  proceso de la máquina que se conecte no pasa del reto, y lo que ve es basura. En el navegador la
  llave de cifrado vive en el iframe de identidad: la llave de pareja se calcula ahí.
- Por esa conexión van las señales y, como es el escalón 1, **también los datos**: el navegador
  y su agente no necesitan WebRTC.
- Lo que el navegador manda a otro aparato de la red pasa por su agente, que negocia por el grupo.

## 3. Red remota: la huella en el buzón del perfil (S3)

Idea del dueño: «una vez que deja su huella, ya sabrán encontrarlo en red remota». El buzón S3 del
perfil (cajón `transport`) hace de punto de encuentro, y lo pueden usar **todos**, navegador
incluido (las URLs firmadas las da el iframe de identidad).

- **La huella**: cada aparato escribe al arrancar y cada 10 min un objeto con sus candidatos
  públicos (srflx, por STUN) y la hora, en el mismo formato que el `hi` (§1): una entrada por
  miembro, basura para cualquier otro. El nombre del objeto tampoco dice de quién es. Así otro aparato de la cuenta, desde otra red, sabe que existe y por dónde
  probar sin preguntarle al proxio.
- **Las señales**: `sig/<destino>/<id>` con la misma clave ECDH de §1. El destino mira su prefijo
  cada pocos segundos mientras negocia y borra lo leído; el resto caduca por TTL.
- **Coste y lentitud**: cada consulta es una petición al bucket del usuario. Se mira solo mientras
  hay una negociación abierta (o cada minuto en reposo), no siempre. Una negociación por S3 tarda
  segundos; por eso va **en paralelo** con el proxio y gana la primera que conecta.
- Falta en el iframe y en el agente: listar un prefijo del buzón (hoy solo hay URLs de subir y
  bajar un objeto).

Orden para la señalización: socket de la máquina → red local (UDP) → huella en el buzón → proxio.

## 4. Lo que no cambia

- El sellado extremo a extremo de los mensajes de la app.
- La política `acceptDirectFrom`: una señal que llega por la red local pasa por el mismo filtro que
  una que llega por el proxio.
- El orden de los escalones de datos (CLAUDE.md).

## 5. Pruebas (dotrino-test)

- Dos agentes en la misma red de cajas, con el proxio cortado: se descubren, negocian y
  mandan un archivo por WebRTC directo con **cero** señales por el proxio.
- El navegador y el agente en la misma máquina (red del host): señales y datos por
  `127.0.0.1`, cero bytes por el proxio.
- Un `hi` de un aparato que no está en el acta, uno manipulado y una señal repetida se ignoran.
- Dos aparatos en redes distintas, con el proxio cortado para las señales: se encuentran por la
  huella del buzón y conectan (directo o por el TURN del perfil).

## Un puerto propio para enviar (0.61.2)

En el puerto del grupo (47768) escuchan todos los procesos de la máquina —la bóveda y la terminal en
el mismo PC—, y Linux entrega lo unicast a uno solo: la respuesta a un `hi` o una señal le llegaba
al que no era. Ahora cada uno envía TODO desde un socket propio (puerto efímero) y escucha en los
dos: como se contesta al puerto de origen, las respuestas vuelven solo a él. Además los paquetes se
atienden en orden y el antirrepetición usa ventana (4096), como el canal de emparejar. Lo destapó la
prueba de interoperabilidad de `dotrino-native` (Kotlin contra este JS en la misma máquina).

## Emparejar en la red local (0.60.0)

> Dueño, 2026-12-09: *«una de las únicas comunicaciones que debería aceptarse en red local que no
> pertenecen al acta es el emparejamiento… emparejado local no debe llegar nunca al proxy, sino si
> cae el proxy nunca se podría ni emparejar».*

`src/lan/invite.js`. La llave sale del `sn` de la invitación (HKDF, una por sentido), con el mismo
formato de paquete que las señales, en el puerto 47769 del mismo grupo.

- **La bóveda** (`host`) escucha el grupo en 47769 y contesta desde un puerto suyo: en 47769 pueden
  escuchar varias bóvedas de la misma máquina, y Linux entrega lo unicast a una sola.
- **El aparato** (`guest`) pregunta `who` al grupo cada 250 ms (0.61.1; antes cada segundo, y en docker el alta se iba por el proxio) hasta que la bóveda le contesta
  `hi` a su dirección. Desde ahí, todo es unicast.
- `stop()` deja terminar lo que se está mandando: la bóveda cierra la invitación justo al contestar
  el alta, y cerrar en seco cortaba el certificado a medias.
- **Acuse y reenvío (0.60.2).** UDP pierde y desordena paquetes cuando la máquina va cargada. Cada
  mensaje lleva acuse; sin él, se manda entero otra vez (hasta 8 veces, con espera creciente), y el
  que recibe junta los trozos y no entrega dos veces. Los paquetes se atienden en orden, y el
  antirrepetición acepta un `n` desordenado que no se vio (ventana de 4096). Sin esto, un trozo
  perdido dejaba el alta esperando hasta el plazo: lo destapó la suite del vault en la forja.
- `@dotrino/vault`: la bóveda abre el canal al anunciar la invitación; `enrollWithVault` busca a la
  bóveda 1,5 s en la red local antes de ir por el proxio. Sin proxio, la bóveda sigue arrancando y
  sirviendo, y vuelve a marcar.

Probado en `dotrino-test` (`smoke:lan-pairing`): bóveda y aparato en cajas distintas, con el proxio
apuntando a una dirección que no existe; el alta termina con el certificado.
