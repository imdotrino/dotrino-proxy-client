/**
 * LAS CUENTAS DE ESTE NAVEGADOR CON ALGO ESPERANDO. El timbre de Web Push dice de qué cuenta es
 * (`account`, el id local que dio `enablePush`); el service worker lo apunta aquí aunque no haya
 * ninguna ventana abierta, y la app lo lee al arrancar para enseñarlo en su selector de cuentas.
 *
 * Va en la Cache API porque es lo único que comparten la página y el service worker sin abrir una
 * base de datos. Solo hay ids locales: ni quién escribió ni qué.
 *
 * El nombre y la ruta los repite `sw/dotrino-push-sw.js`, que no puede importar módulos.
 */
export const WAITING_CACHE = 'dotrino-waiting'
const PATH = '/__dotrino-waiting/'

/** @param {string} account */
const keyOf = (account) => PATH + encodeURIComponent(account)

/**
 * Los ids de las cuentas con algo esperando.
 * @returns {Promise<string[]>}
 */
export async function waitingAccounts () {
  if (typeof caches === 'undefined') return []
  const keys = await (await caches.open(WAITING_CACHE)).keys()
  return keys.map((r) => decodeURIComponent(new URL(r.url).pathname.slice(PATH.length)))
}

/**
 * Apunta o quita una cuenta: la app que la tiene abierta es quien sabe si le queda algo sin leer.
 * @param {string} account
 * @param {boolean} waiting
 * @returns {Promise<void>}
 */
export async function setAccountWaiting (account, waiting) {
  if (typeof caches === 'undefined' || !account) return
  const c = await caches.open(WAITING_CACHE)
  if (waiting) await c.put(keyOf(account), new Response('1'))
  else await c.delete(keyOf(account))
}
