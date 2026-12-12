import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'
import { waitingAccounts, setAccountWaiting } from '../src/index.js'

/** Una Cache API de mentira, la misma para la página y el service worker. */
function fakeCaches () {
  const all = new Map()
  const url = (k) => new URL(k, 'https://app.example').href
  return {
    open: async (name) => {
      if (!all.has(name)) all.set(name, new Map())
      const m = all.get(name)
      return { put: async (k, v) => { m.set(url(k), v) }, delete: async (k) => m.delete(url(k)), keys: async () => [...m.keys()].map((u) => ({ url: u })) }
    }
  }
}

test('el timbre del service worker apunta la cuenta, y la app la lee y la quita', async (t) => {
  globalThis.caches = fakeCaches()
  t.after(() => { delete globalThis.caches })
  const handlers = {}
  const self = {
    addEventListener: (k, f) => { handlers[k] = f },
    clients: { matchAll: async () => [] },
    registration: { showNotification: async () => {} }
  }
  vm.runInNewContext(readFileSync(new URL('../sw/dotrino-push-sw.js', import.meta.url), 'utf8'), { self, caches: globalThis.caches, Response, console, encodeURIComponent })
  const ring = async (payload) => { let p; handlers.push({ data: { json: () => payload }, waitUntil: (x) => { p = x } }); await p }
  await ring({ type: 'ring' })
  assert.deepEqual(await waitingAccounts(), [])
  await ring({ type: 'ring', account: 'p1' })
  await ring({ type: 'ring', account: 'p1' })
  await ring({ type: 'ring', account: 'p2' })
  assert.deepEqual(await waitingAccounts(), ['p1', 'p2'])
  await setAccountWaiting('p1', false)
  await setAccountWaiting('p3', true)
  assert.deepEqual(await waitingAccounts(), ['p2', 'p3'])
})

test('sin Cache API no hay cuentas, y no falla', async () => {
  assert.deepEqual(await waitingAccounts(), [])
  await setAccountWaiting('p1', true)
})
