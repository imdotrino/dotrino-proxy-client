# El socket local: escalón 1 de la escalera

> La escalera del transporte (CLAUDE.md del ecosistema, «el camino más directo») tiene cinco
> escalones; el primero es **la otra punta está en ESTA máquina**. Hasta 0.62.0 no vivía en el
> pilar: la bóveda (`localdesk.js`) y la terminal (`agent/local.js`) lo resolvían cada una a su
> manera, fuera de la escalera. Desde 0.62.0 es un medio más de `@dotrino/proxy-client`, con la
> misma forma que WebRTC y Bluetooth (`src/local/`).

## Cómo se enciende

```js
const client = new WebSocketProxyClient({ url, local: true })   // solo en Node
await client.identifyAs({ publickey, sign })                     // arranca solo aquí
// o, sin proxio: await client.startLocal({ publickey, sign })
```

`local: true` es a propósito, como `bluetooth` y `lan`: escuchar en un socket es abrir una puerta,
aunque sea solo para el mismo usuario. También acepta un adaptador propio (`LocalAdapter`, ver
`index.d.ts`), que es lo que usan las pruebas.

## Dónde escucha

Cada cliente escucha en un socket que se llama como su **llave** (`localId`: SHA-256 del punto
P-256, 12 bytes en hex), en una carpeta que solo abre su usuario:

| Sistema | Carpeta | Archivo |
|---|---|---|
| Linux | `$XDG_RUNTIME_DIR/dotrino-local/` (o `$TMPDIR/dotrino-local-<uid>/`) | `<id>.sock` |
| macOS | `$TMPDIR/dotrino-local-<uid>/` | `<id>.sock` |
| Windows | `%LOCALAPPDATA%\dotrino\local\` | `<id>.pipe` con el nombre (aleatorio) de la tubería |

`DOTRINO_LOCAL_DIR` la cambia. Si la carpeta es de otro usuario o está abierta a otros (`0700`
o nada), **no se escucha** y se dice (`local_unavailable`, `ELOCALDIR`): no se arregla en silencio.
Un socket que dejó un proceso muerto se reemplaza; uno vivo con la misma llave no se pisa
(`EADDRINUSE`).

## Alcanzar el socket no autoriza nada

Al conectar, las dos puntas se identifican firmando con la misma `sign` de `identifyAs`:

1. quien marca manda un reto (`hi`, nonce);
2. quien escucha contesta con su saludo (llave, token del proxio, app, `speaks`, su llave de
   cifrado firmada) firmado sobre ese reto, y su propio reto;
3. quien marca comprueba que contesta **la llave a la que marcó**, y firma el reto de vuelta.

Lo firmado lleva contexto (`dotrino:local/1`) para que no sirva en otro sitio. Después viaja lo
mismo que por el proxio: sobres sellados. Un proceso que escucha con el nombre de otra llave no
pasa el paso 3 (`local_fail`).

## En la escalera

- `transport.channel` (route.decision.js): **socket local** antes que WebRTC directo, Bluetooth y
  TURN.
- Antes de decidir por dónde va un mensaje sellado a una llave (`sendSealed`, `sendSealedTo`), el
  cliente mira si esa llave tiene socket aquí y abre el canal (`_openLocal`). Es local: o contesta
  ya o no está, así que no retrasa nada, y **no necesita al proxio**.
- El token del canal es el del proxio de la otra punta si tiene uno (la misma dirección por todos
  los caminos); si no, `local:<id>`.
- Marcos: 4 bytes de largo + 1 de tipo (control, texto, bytes), hasta 4 MB. Lo grande va en partes
  (parts.js) como por cualquier canal directo.

- `isLocal(llave)`: si esa llave está en esta máquina con canal local (0.62.2).
- `encPubOf(llave)`: si esa llave tiene socket aquí, su llave de cifrado sale de su saludo local
  (firmada por ella), sin preguntar al proxio (0.62.1).
- `acceptDirectFrom` **no se aplica** al socket: existe porque negociar WebRTC o Bluetooth es
  parsear red de cualquiera. Al socket solo llega el mismo usuario, y el saludo ya probó quién es;
  lo que pida pasa por la misma puerta de la app que lo que llega por el proxio.

## Eventos

`local_open (token, pubkey)`, `local_close (token)`, `local_fail (pubkey | null, error)`, y en
`error`: `local_unavailable`, `local_encpub`.

## Al parar (0.62.4)

- `stop()` corta también las conexiones que todavía se están identificando. Antes, una que
  terminaba el saludo después de `stop()` quedaba registrada en un gestor parado y se tragaba
  lo que le mandaban (cada sesión de la bóveda alojada dejaba una).
- Escuchar y un canal ya abierto no mantienen vivo el proceso (`unref`): no son trabajo
  pendiente. El saludo sí (se espera una respuesta), y lo que se escribe cuenta hasta que sale.
  0.62.3 soltaba también el saludo y un proceso que esperaba la respuesta terminaba antes: no
  usar 0.62.3.
