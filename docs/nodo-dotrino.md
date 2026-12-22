# El nodo Dotrino: un pilar que lleva la red entre los usuarios

> Decidido por el dueño el 2026-12-16: *«vamos a necesitar el nodo de Dotrino como pilar»*,
> *«como superpar me gusta, y túneles»*, y *«el usuario que colabore con la red de Dotrino no
> tendrá limitaciones»*. Esto es el diseño. Todavía no hay código.

## Para qué

Hoy, cuando dos aparatos no consiguen ir directo entre sí (escalones 1 a 4), lo suyo pasa por
`proxy.dotrino.com`. El nodo es un binario que cualquier usuario corre en su máquina para
llevar esa parte de la red: sus aparatos, sus contactos y sus jugadores se apoyan en él antes
que en el proxio central.

No es un servidor nuevo. Es `dotrino-proxy` (que ya federa y saca su configuración de la bóveda)
más el papel de **superpar**, empaquetado como ejecutable único (como la bóveda) y con una
ventana para configurarlo.

## Qué hace: superpar, y túnel si el usuario lo pone

**Descartado** (dueño, 2026-12-16): que el nodo se haga accesible abriendo el router, por IPv6 o
IP pública, o con UPnP/NAT-PMP. *«Si yo pudiera hacerlo, no es algo que todo el mundo pudiera
hacer.»* Caso medido: la red del dueño tiene IPv6 global y el router no deja entrar nada (ni ping
ni TCP, en ningún puerto probado). El nodo no depende de nada que haya que abrir.

Queda:

| | Cómo | Qué aporta |
|---|---|---|
| 1 | **superpar** (siempre) | reenvía entre los aparatos que se apoyan en él (abajo) |
| 2 | **túnel** (Cloudflare o ngrok), del cajón `transport` del perfil, si el usuario lo pone | además, accesible a través del tercero, con sus límites |

**Superpar.** El nodo mantiene canales WebRTC abiertos con los
aparatos que se apoyan en él y reenvía entre ellos lo que va sellado. El proxio central solo
presenta (unos pocos mensajes al abrir cada canal), no lleva el tráfico. Lo abre el nodo hacia
fuera, así que el NAT casi nunca lo impide. Falla si los dos lados tienen NAT simétrico: ahí hace
falta el TURN del perfil.

Y sin hacer nada nuevo, en su red local ya ayuda: eso lo cubre la escalera actual (socket local,
red local, Bluetooth).

## La señalización la pone Dotrino, el tráfico los nodos

Idea del dueño (2026-12-16): *«un nodo dedicado a administrar los WebRTC de los nodos quizás no
sea tan costoso»*. Y no lo es: presentar (pasar ofertas y candidatos para abrir un canal WebRTC)
son unos KB por conexión, una vez, al abrirla. Lo que hoy cuesta en el proxio es **reenviar
datos** de quien no consigue ir directo.

| Pieza | Qué hace | Quién lo paga |
|---|---|---|
| **señalización** (dedicado, de Dotrino) | presenta nodos y aparatos para que abran WebRTC | Dotrino, y es barato |
| **superpares** (nodos de usuarios) | llevan el tráfico de quienes se apoyan en ellos | quien colabora |
| **TURN del perfil** | cuando ni el superpar abre (NAT simétrico en los dos lados) | cada perfil |
| **proxio** | lo último, si no queda nada de lo anterior | Dotrino, mucho menos que hoy |

La señalización puede ser el mismo `proxy.dotrino.com` con otro papel: presenta siempre y
reenvía solo cuando no queda otra.

## Dónde entra en la escalera

El nodo es un camino antes del proxio central (escalón 6): si el aparato del otro lado no se
alcanza directo, el mensaje va por un nodo que alcance a los dos, y solo si no hay ninguno va al
proxio. Lo decide `@dotrino/proxy-client`, nunca la app (regla de la escalera).

## Quien colabora no tiene limitaciones

- Lo que se limita a quien no colabora está por decidir (ver abajo). Hoy el proxio no limita por
  usuario.
- La prueba de colaborar la da el nodo: firma con SU llave «sigo vivo y sirviendo», y vale porque
  la cuenta de su dueño firmó que ese nodo es suyo (abajo). La señalización comprueba las dos.
  Sin firma no hay colaboración que creer.
- Regla dura que no se toca: **ninguna app puede exigir un daemon**. El límite de quien no
  colabora tiene que dejar las apps usables sin nodo.

## El nodo no es parte del acta (dueño, 2026-12-16)

Un miembro del acta habla por la cuenta y recibe el cajón `transport` (se envuelve a todos los
aparatos). Un nodo que reenvía tráfico de otros no debe tener nada de eso: si lo comprometen, se
pierde el nodo, no un aparato de la cuenta.

- **Llave propia**, generada en su máquina.
- **La cuenta firma «este nodo es mío»** desde cualquier aparato suyo: una atestación en el
  registro (como `verify`). Con ella la señalización sabe que la cuenta colabora (sin limitaciones),
  cualquiera ve de quién es el nodo, y quitar la firma lo desvincula sin tocar el acta.
- **Identidades de preferencia**: los perfiles que el nodo **desbloquea de los límites** (64 KB, 10
  crafteos al día), además de la cuenta de su dueño. Sirven para que un nodo cubra a la familia o
  a los amigos. **Número limitado por nodo: 5**. Se editan en la ventana;
  la lista va firmada por la cuenta del dueño y la señalización solo cuenta las 5 primeras. Un
  perfil desbloqueado por varios nodos cuenta en cada uno.
- **El túnel se configura en el nodo**, cifrado en su disco; no sale del cajón `transport`.
- Como no es del acta, la prueba de colaborar la firma el nodo con su llave, y vale porque la
  cuenta firmó antes que ese nodo es suyo.

## Qué ve un nodo

El enrutado de quienes se apoyan en él (quién habla con quién y cuánto), nunca el contenido, que
va sellado de extremo a extremo. La ventana lo dice.

## Decisiones (dueño, 2026-12-16)

1. **Quién admite un nodo: el nodo de señalización** de Dotrino. Es quien presenta, así que es
   quien decide a qué nodos presenta.
2. **Qué se limita a quien no colabora:**
   - en la red, **los paquetes de más de 64 KB**: lo pequeño (chat, jugadas, posiciones) pasa
     siempre, para que ninguna app quede inservible sin nodo; se limitan fotos y archivos;
   - en gridgame, **hasta 10 crafteos al día**.
3. **Repo propio, pilar nuevo**: `dotrino-node`. Reúne el servidor de `dotrino-proxy` y el superpar;
   no los copia. Este documento se muda allí al crear el repo.
4. **Ventana en iced**, como la de la bóveda.

## Fases

1. **Hecho (0.78.0):** superpar en `@dotrino/proxy-client` (`superpeer`, `superpeers`, `decideRoute` → `superpeer`, marco firmado por quien manda). Falta que los aparatos sepan qué superpares usar: eso lo da la señalización (fase 3).
2. Binario con la ventana: túnel y estado.
3. Federación abierta y la firma de colaboración.
4. Límites para quien no colabora. **Construida y APAGADA (2026-12-22):** el nodo presenta al
   proxio la firma de su cuenta (`node-claim`, proxy-client 0.83.0, websocket-proxy 1.17.0) y,
   mientras esté conectado, esa cuenta colabora. Con `NODE_LIMITS=on` en el proxio, un mensaje de
   más de 64 KB de quien no colabora se rechaza con `limit-non-contributor` (`contributors.js`).
   Falta antes de encenderla: las identidades de preferencia (hasta 5 por nodo, lista firmada por
   la cuenta), que proxy-client baje de escalón ante `limit-non-contributor`, y el límite de
   crafteos de gridgame (10 al día), que necesita que los demás jugadores puedan comprobar si
   quien craftea colabora.


## Hecho el 2026-12-17

- **Descubrimiento (adelanto de la fase 3):** cada nodo se apunta en el canal público
  `dotrino-nodes` del proxio; cada aparato lo lee al identificarse y cada 5 min y se apoya en hasta
  dos (`findNodes`, por defecto sí). Todavía cualquiera puede apuntarse: la admisión con firma es
  la fase 3.
- **El «llegó» lo firma el destinatario**, no el nodo. Un nodo que dice «pasado» y tira el mensaje
  no engaña: sin recibo en 2,5 s sale por el proxio y el nodo no se usa 10 min. Por eso un nodo
  cualquiera en el canal no puede hacer perder mensajes, solo retrasarlos.
- Probado contra el proxio real: `npm run smoke:live` en `dotrino-node`.
