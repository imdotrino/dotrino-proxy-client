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

## Qué hace, según lo accesible que sea

Al arrancar prueba, en este orden, y la ventana dice qué consiguió:

| | Cómo | Qué aporta |
|---|---|---|
| 1 | **IPv6** sin NAT, o **IP pública** | accesible: es un proxio más de la federación |
| 2 | **UPnP / NAT-PMP**: abre él mismo un puerto en el router | accesible, igual que 1. No funciona con CGNAT (datos móviles, muchos proveedores) |
| 3 | **túnel** (Cloudflare o ngrok), del cajón `transport` del perfil | accesible a través del tercero, con sus límites. Le quita carga a Dotrino y se la pasa a otro |
| 4 | **solo superpar** | no recibe conexiones de fuera, pero sí sirve (abajo) |

**El caso normal es el 4, no el 1** (dueño, 2026-12-16: *«si yo pudiera hacerlo, no es algo que
todo el mundo pudiera hacer»*). Abrir el router o tener IPv6 sin filtrar no se le pide a nadie:
el nodo se diseña para servir como superpar (más túnel, si el usuario lo pone), y ser accesible
es un extra que detecta solo. Caso medido: la red del dueño tiene IPv6 global, pero el router no
deja entrar nada (ni ping ni TCP, en ningún puerto probado).

**Superpar (funciona en los cuatro casos).** El nodo mantiene canales WebRTC abiertos con los
aparatos que se apoyan en él y reenvía entre ellos lo que va sellado. El proxio central solo
presenta (unos pocos mensajes al abrir cada canal), no lleva el tráfico. Lo abre el nodo hacia
fuera, así que el NAT casi nunca lo impide. Falla si los dos lados tienen NAT simétrico: ahí hace
falta el TURN del perfil.

Y sin hacer nada nuevo, en su red local ya ayuda: eso lo cubre la escalera actual (socket local,
red local, Bluetooth).

## Dónde entra en la escalera

El nodo es un camino antes del proxio central (escalón 6): si el aparato del otro lado no se
alcanza directo, el mensaje va por un nodo que alcance a los dos, y solo si no hay ninguno va al
proxio. Lo decide `@dotrino/proxy-client`, nunca la app (regla de la escalera).

## Quien colabora no tiene limitaciones

- Lo que se limita a quien no colabora está por decidir (ver abajo). Hoy el proxio no limita por
  usuario.
- La prueba de colaborar la da el nodo: firma con la cuenta de su dueño «sigo vivo, federado y
  sirviendo» (con la cadena de selladores, como cualquier firma de la cuenta). El proxio central
  la comprueba. Sin firma no hay colaboración que creer.
- Regla dura que no se toca: **ninguna app puede exigir un daemon**. El límite de quien no
  colabora tiene que dejar las apps usables sin nodo.

## Qué ve un nodo

El enrutado de quienes se apoyan en él (quién habla con quién y cuánto), nunca el contenido, que
va sellado de extremo a extremo. La ventana lo dice.

## Decisiones abiertas (del dueño)

1. **Quién admite un nodo en la federación.** Hoy solo federan los de la bóveda de Dotrino.
   ¿Automático por reputación, o aprobado por Dotrino?
2. **Qué se limita a quien no colabora**: tamaño, ritmo, cola offline.
3. **Dónde vive el código**: repo propio (`dotrino-node`) que reúne `dotrino-proxy` y el superpar,
   o dentro de `dotrino-proxy`.
4. **Ventana**: iced como la de la bóveda, o página local.

## Fases

1. Superpar en `@dotrino/proxy-client` (Node, con `@dotrino/webrtc`) y elegir nodo en la escalera.
2. Binario con la ventana: accesibilidad (IPv6, UPnP, túnel) y estado.
3. Federación abierta y la firma de colaboración.
4. Límites para quien no colabora.
