/**
 * EL TEXTO DE UN RECORDATORIO NO SE LE MANDA AL PROXIO (`src/reminders.js`): al proxio va una
 * referencia, y lo que dice lo pone el service worker con lo guardado en el navegador.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'
import { WebSocketProxyClient } from '../src/index.js'

function fakeCaches () {
  const all = new Map()
  const url = (k) => new URL(k.url || k, 'https://app.example').href
  return {
    open: async (name) => {
      if (!all.has(name)) all.set(name, new Map())
      const m = all.get(name)
      return {
        put: async (k, v) => { m.set(url(k), await v.text()) },
        match: async (k) => (m.has(url(k)) ? new Response(m.get(url(k))) : undefined),
        delete: async (k) => m.delete(url(k)),
        keys: async () => [...m.keys()].map((u) => ({ url: u }))
      }
    }
  }
}

/** Un cliente cuyo proxio solo apunta lo que le piden. */
function clientWithProxy () {
  const c = new WebSocketProxyClient({ url: 'wss://x.invalid', app: 'expenses', enableWebRTC: false })
  const sent = []; const jobs = []
  c._request = async (msg) => {
    sent.push(JSON.stringify(msg))
    if (msg.type === 'schedule-push') { const spec = JSON.parse(msg.data.spec); jobs.push({ jobId: jobs.length + 1, payload: spec.payload || null }); return { jobId: jobs.length, nextFire: 1 } }
    if (msg.type === 'cancel-push') return { jobId: msg.data.jobId }
    return { jobs }
  }
  return { c, sent, jobs }
}
const who = { publicKey: 'pk', sign: async () => 'firma' }
const payload = { title: 'Pago de prueba', body: 'Hoy toca el alquiler', url: '/mes', tag: 't' }

function serviceWorker () {
  const handlers = {}; const shown = []
  const self = { addEventListener: (k, f) => { handlers[k] = f }, clients: { matchAll: async () => [] }, registration: { showNotification: async (title, o) => { shown.push({ title, body: o.body, url: o.data.url }) } } }
  vm.runInNewContext(readFileSync(new URL('../sw/dotrino-push-sw.js', import.meta.url), 'utf8'), { self, caches: globalThis.caches, Response, console, encodeURIComponent })
  return { shown, ring: async (p) => { let w; handlers.push({ data: { json: () => p }, waitUntil: (x) => { w = x } }); await w } }
}

test('al proxio no le llega lo que dice, y el aviso lo enseña igual', async (t) => {
  globalThis.caches = fakeCaches(); t.after(() => { delete globalThis.caches })
  const { c, sent, jobs } = clientWithProxy()
  await c.schedulePush({ ...who, when: Date.now() + 1e6, payload })
  assert.doesNotMatch(sent.join(''), /alquiler|Pago de prueba|\/mes/)
  assert.deepEqual((await c.listScheduledPushes(who))[0].payload, payload, 'la app sigue viendo qué programó')

  const sw = serviceWorker()
  await sw.ring({ type: 'ring', ...jobs[0].payload })
  assert.deepEqual(sw.shown, [{ title: payload.title, body: payload.body, url: payload.url }])
  await sw.ring({ type: 'ring', ...jobs[0].payload })
  assert.equal(sw.shown[1].title, 'Dotrino', 'el de una sola vez no se queda guardado')
})

test('uno que se repite conserva su texto, y cancelarlo lo borra', async (t) => {
  globalThis.caches = fakeCaches(); t.after(() => { delete globalThis.caches })
  const { c, jobs } = clientWithProxy()
  const { jobId } = await c.schedulePush({ ...who, cron: '0 9 * * *', tz: 'UTC', payload })
  const sw = serviceWorker()
  await sw.ring(jobs[0].payload); await sw.ring(jobs[0].payload)
  assert.deepEqual(sw.shown.map((x) => x.title), [payload.title, payload.title])
  await c.cancelScheduledPush({ ...who, jobId })
  assert.equal((await (await globalThis.caches.open('dotrino-reminders')).keys()).length, 0)
})

test('donde no hay dónde guardarlo, se dice y no se manda', async () => {
  const { c, sent } = clientWithProxy()
  await assert.rejects(c.schedulePush({ ...who, when: Date.now() + 1e6, payload }), { code: 'no-local-store' })
  assert.equal(sent.length, 0)
})
