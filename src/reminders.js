/**
 * EL TEXTO DE UN RECORDATORIO NO SALE DEL NAVEGADOR (dueño, 2026-12-23: «Nada tiene que pasar claro
 * el próximo. Nunca.»). El proxio guarda cuándo suena y una referencia al azar; qué dice se queda
 * aquí, y el service worker lo busca por esa referencia cuando llega el timbre.
 *
 * Va en la Cache API, como `waiting.js`: es lo único que comparten la página y el service worker
 * sin abrir una base de datos. El nombre y la ruta los repite `sw/dotrino-push-sw.js`, que no puede
 * importar módulos.
 */
import { errorWithCode } from './errors.js'

export const REMINDERS_CACHE = 'dotrino-reminders'
const PATH = '/__dotrino-reminder/'

/** @typedef {{ jobId: number | null, once: boolean, payload: Record<string, unknown> }} Reminder */

/** @param {string} ref */
const keyOf = (ref) => PATH + encodeURIComponent(ref)

const open = () => {
  if (typeof caches === 'undefined') throw errorWithCode('a reminder keeps its text in this browser, and here there is no Cache API to keep it in', 'no-local-store')
  return caches.open(REMINDERS_CACHE)
}

/** @param {string} ref @param {Reminder} reminder */
export async function keepReminder (ref, reminder) {
  await (await open()).put(keyOf(ref), new Response(JSON.stringify(reminder)))
}

/** @param {string} ref @returns {Promise<Reminder | null>} */
export async function readReminder (ref) {
  if (typeof caches === 'undefined') return null
  const r = await (await open()).match(keyOf(ref))
  return r ? r.json() : null
}

/** Olvida el texto de ese recordatorio (se canceló). @param {number} jobId */
export async function forgetReminder (jobId) {
  if (typeof caches === 'undefined') return
  const c = await open()
  for (const k of await c.keys()) {
    const r = await c.match(k)
    if (r && (await r.json()).jobId === jobId) await c.delete(k)
  }
}

/** Olvida el de esa referencia (no llegó a programarse). @param {string} ref */
export async function dropReminder (ref) { await (await open()).delete(keyOf(ref)) }
