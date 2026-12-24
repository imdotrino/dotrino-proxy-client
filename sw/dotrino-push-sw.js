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
  /** @type {{ title?: string, body?: string, tag?: string, url?: string, account?: string, ref?: string }} */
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
    // Avisar a toda ventana abierta para que drene la cola del proxy.
    for (const c of wins) {
      try { c.postMessage({ type: 'cc-push-ring', payload }) } catch (_) {}
    }
    const visible = wins.some(c => c.visibilityState === 'visible' || c.focused)
    // Si hay una ventana visible, no hace falta notificar.
    if (visible) return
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
