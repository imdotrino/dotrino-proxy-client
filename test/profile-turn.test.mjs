// EL TURN DEL PERFIL (dueño, 2026-12-06: no hay TURN público). El cliente pide credenciales
// cortas al transporte del perfil (`identity.vaultTransport('ice')` en el navegador), las pone
// junto a los STUN y las renueva antes de que caduquen. Si el perfil no tiene TURN, se sigue sin
// relevo, se dice y no se insiste; si falla por otra cosa, se reintenta a los 5 minutos.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { WebSocketProxyClient } from '../src/client.js'
import { DEFAULT_ICE_SERVERS } from '../src/webrtc.js'

function client (answers) {
  let n = 0
  const ice = async () => {
    const a = answers[Math.min(n++, answers.length - 1)]
    if (a instanceof Error) throw a
    return typeof a === 'function' ? a() : a
  }
  const c = new WebSocketProxyClient({ url: 'ws://x', enableWebRTC: true, autoReconnect: false, transport: { ice } })
  const set = []
  c._rtc.setIceServers = (l) => { set.push(l) }
  return { c, set, calls: () => n }
}
const fail = (code) => Object.assign(new Error('no'), { code })
const turn = { urls: 'turn:198.51.100.4:3478', username: '1:dev', credential: 'c' }
const ok = () => ({ iceServers: [turn], expires: Date.now() + 600000 })

test('the profile TURN goes next to the STUN servers, and it says so in stats()', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { c, set } = client([ok])
  assert.equal(await c._profileIce(), true)
  assert.deepEqual(set.at(-1), [turn, ...DEFAULT_ICE_SERVERS])
  const st = await c.stats()
  assert.equal(st.turn.active, true)
  clearTimeout(c._turnTimer)
})

test('it renews a minute before it expires', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { c, calls } = client([ok, ok])
  await c._profileIce()
  t.mock.timers.tick(538000)
  assert.equal(calls(), 1)
  t.mock.timers.tick(3000)
  await new Promise((r) => setImmediate(r))
  assert.equal(calls(), 2)
  clearTimeout(c._turnTimer)
})

test('a profile without TURN: no relay, it says why, and it does not ask again', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { c, set, calls } = client([fail('no-turn'), ok])
  const seen = []
  c.on('turn_unavailable', (e) => seen.push(e))
  assert.equal(await c._profileIce(), false)
  assert.deepEqual(set.at(-1), DEFAULT_ICE_SERVERS)
  assert.deepEqual(seen, [{ code: 'no-turn', retryAfterMs: null }])
  assert.equal((await c.stats()).turn.code, 'no-turn')
  t.mock.timers.tick(3600000)
  assert.equal(calls(), 1)
  assert.ok(!c._turnTimer, 'no retry scheduled')
})

test('the same without the transport permission', async () => {
  const { c } = client([fail('no-transport-permission')])
  assert.equal(await c._profileIce(), false)
  assert.equal((await c.stats()).turn.code, 'no-transport-permission')
  assert.ok(!c._turnTimer, 'no retry scheduled')
})

test('anything else (the vault away, the network) is tried again in 5 minutes', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { c, calls } = client([fail('timeout'), ok])
  await c._profileIce()
  t.mock.timers.tick(299000)
  assert.equal(calls(), 1)
  t.mock.timers.tick(1000)
  await new Promise((r) => setImmediate(r))
  await new Promise((r) => setImmediate(r))
  assert.equal(calls(), 2)
  assert.equal((await c.stats()).turn.active, true)
  clearTimeout(c._turnTimer)
})

test('without a transport, nothing is asked: there is no public TURN', async () => {
  const c = new WebSocketProxyClient({ url: 'ws://x', enableWebRTC: true, autoReconnect: false })
  assert.equal(await c._profileIce(), false)
  assert.equal((await c.stats()).turn, null)
})

test('setTransport after identifying asks for the TURN right away', async () => {
  const c = new WebSocketProxyClient({ url: 'ws://x', enableWebRTC: true, autoReconnect: false })
  c._rtc.setIceServers = () => {}
  c.myPublickey = 'PK'
  let asked = 0
  c.setTransport({ ice: async () => { asked++; return ok() } })
  await new Promise((r) => setImmediate(r))
  assert.equal(asked, 1)
  clearTimeout(c._turnTimer)
})
