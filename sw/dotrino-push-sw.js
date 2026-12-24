/* dotrino-push-sw.js — Service Worker de "timbre" Web Push del ecosistema
 * Dotrino.
 *
 * El proxy envía un push SIN contenido de usuario ({ type:'ring' }) cuando hay
 * mensajes encolados para esta pubkey estando offline. Este SW:
 *   1. Si la app ya está abierta y visible: le avisa por postMessage para que
 *      reconecte al proxy y baje su cola cifrada (sin mostrar notificación).
 *   2. Si no hay ventana visible: muestra una notificación genérica (no filtra
 *      contenido — el contenido real lo baja la app al abrirse).
 *   3. Al hacer click: enfoca/abre la app.
 *
 * LA MARCA DEL TIMBRE (`sealed`: de qué es, sellado; src/ring-mark.js). Aquí NO se puede abrir: la
 * llave privada vive en el iframe de la identidad y no sale. Si hay una ventana escondida, se le
 * pregunta a ella, que la abre sin red: el mensaje `cc-push-ring` lleva entonces un puerto, y la app
 * contesta por él `{ show }`: `{ title, body, tag, url }` para enseñar eso, o `null` para no enseñar
 * nada. Si no contesta a tiempo (o no hay ventana) sale el aviso genérico, porque el navegador obliga
 * a enseñar algo (`userVisibleOnly`): lo que no se avisa, quien lo manda no lo hace timbrar.
 *
 * La app debe servir este archivo desde su propio origen (cópialo a tu carpeta
 * pública, p.ej. /public/) y pasarlo como `swPath` a `enablePush()`. Puedes
 * personalizar título/cuerpo/idioma editando las constantes de abajo o
 * extendiendo los handlers.
 */

const DEFAULT_TITLE = 'Dotrino'
const DEFAULT_BODY = 'Tienes mensajes nuevos'
const DEFAULT_URL = '/'

// `self` es el ServiceWorkerGlobalScope; los casts de abajo solo se lo dicen al chequeo de tipos.
// No se guarda en una constante: este archivo se importa con `importScripts` en el SW de cada
// app, y un nombre global de más chocaría con los suyos.

;/** @type {ServiceWorkerGlobalScope} */ (/** @type {unknown} */ (self)).addEventListener('push', (event) => {
  /** @type {{ title?: string, body?: string, tag?: string, url?: string, account?: string, ref?: string, sealed?: string }} */
  let payload = {}
  try { payload = event.data ? event.data.json() : {} } catch (_) { payload = {} }

  event.waitUntil((async () => {
    // UN RECORDATORIO (src/reminders.js): lo que dice está en este navegador, no en el timbre.
    if (typeof payload.ref === 'string') {
      try {
        const key = '/__dotrino-reminder/' + encodeURIComponent(payload.ref)
        const kept = await caches.open('dotrino-reminders')
        const found = await kept.match(key)
        if (found) {
          const r = await found.json()
          payload = { ...payload, ...r.payload }
          if (r.once) await kept.delete(key)
        }
      } catch (e) { console.warn('[dotrino-push] reminder:', e) }
    }
    // QUÉ CUENTA TIENE ALGO ESPERANDO (src/waiting.js): queda apuntado aunque no haya ventana, o el
    // aviso se descarte, y la app lo enseña en su selector de cuentas.
    if (payload.account) {
      try { await (await caches.open('dotrino-waiting')).put('/__dotrino-waiting/' + encodeURIComponent(payload.account), new Response('1')) } catch (e) { console.warn('[dotrino-push] waiting:', e) }
    }
    const wins = await /** @type {ServiceWorkerGlobalScope} */ (/** @type {unknown} */ (self)).clients.matchAll({ type: 'window', includeUncontrolled: true })
    const visible = wins.some(c => c.visibilityState === 'visible' || c.focused)
    const ask = !visible && typeof payload.sealed === 'string' && wins.length > 0
    // Avisar a toda ventana abierta para que drene la cola del proxy. Con marca y sin ninguna a la
    // vista, además se le pregunta qué enseñar: vale la primera que conteste.
    const answer = await new Promise((/** @type {(a: any) => void} */ resolve) => {
      for (const c of wins) {
        try {
          if (!ask) { c.postMessage({ type: 'cc-push-ring', payload }); continue }
          const { port1, port2 } = new MessageChannel()
          port1.onmessage = (e) => { port1.close(); resolve(e.data) }
          c.postMessage({ type: 'cc-push-ring', payload }, [port2])
        } catch (e) { console.warn('[dotrino-push] window:', e) }
      }
      if (ask) setTimeout(() => resolve(null), 3000); else resolve(null)
    })
    // Si hay una ventana visible, no hace falta notificar.
    if (visible) return
    if (answer && answer.show === null) return
    if (answer && answer.show) payload = { ...payload, ...answer.show }
    await /** @type {ServiceWorkerGlobalScope} */ (/** @type {unknown} */ (self)).registration.showNotification(payload.title || DEFAULT_TITLE, /** @type {NotificationOptions & { renotify?: boolean }} */ ({
      body: payload.body || DEFAULT_BODY,
      tag: payload.tag || (payload.account ? 'cc-ring-' + payload.account : 'cc-ring'),
      renotify: false,
      // De qué cuenta de este navegador es: al tocarlo, la app sabe cuál mirar.
      data: { url: payload.url || DEFAULT_URL, account: payload.account || null }
    }))
  })())
})

;/** @type {ServiceWorkerGlobalScope} */ (/** @type {unknown} */ (self)).addEventListener('notificationclick', (event) => {
  event.notification.close()
  const url = (event.notification.data && event.notification.data.url) || DEFAULT_URL
  const account = (event.notification.data && event.notification.data.account) || null
  event.waitUntil((async () => {
    const wins = await /** @type {ServiceWorkerGlobalScope} */ (/** @type {unknown} */ (self)).clients.matchAll({ type: 'window', includeUncontrolled: true })
    for (const c of wins) {
      if ('focus' in c) {
        try { c.postMessage({ type: 'cc-push-click', account }) } catch (_) {}
        return c.focus()
      }
    }
    const clients = /** @type {ServiceWorkerGlobalScope} */ (/** @type {unknown} */ (self)).clients
    if (clients.openWindow) return clients.openWindow(account ? url + '#account=' + encodeURIComponent(account) : url)
  })())
})
