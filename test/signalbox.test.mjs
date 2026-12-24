/**
 * LAS SEÑALES DEL CANAL DIRECTO NO SE LEEN EN EL PROXIO (`src/signalbox.js`): llevan las direcciones
 * de la red de casa.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { WebSocketProxyClient } from '../src/index.js'
import { RTC_TAG } from '../src/webrtc.js'

/** Dos clientes unidos por un «proxio» que apunta lo que pasa. */
async function pair () {
  const wire = []; const all = {}
  for (const name of ['A', 'B']) {
    const c = new WebSocketProxyClient({ url: 'wss://x.invalid', enableWebRTC: false })
    c.token = name; c.myPublickey = 'PK-' + name; c.signals = []
    c._proxyOpen = () => true
    c._proxySendOne = (to, payload) => { const text = JSON.stringify(payload); wire.push(text); all[to]._onProxyMessage(name, text, 1, 'PK-' + name) }
    c._rtc = { handleIncoming: (from, p) => c.signals.push([from, p]) }
    all[name] = c
    await c._signals.ready
  }
  globalThis.RTCPeerConnection ||= class {}
  return { ...all, wire }
}
const settle = () => new Promise((resolve) => setTimeout(resolve, 60))
const candidate = (n) => ({ t: RTC_TAG, sid: 's', kind: 'ice', candidate: { candidate: `candidate:${n} 1 udp 1 192.168.7.${n} 5000 typ host` } })

test('tras el saludo van cerradas, y llegan enteras y en orden', async () => {
  const { A, B, wire } = await pair()
  A.helloTo('B')
  for (const n of [1, 2, 3]) A._signalSend('B', candidate(n))
  await settle()
  assert.deepEqual(B.signals, [1, 2, 3].map((n) => ['A', candidate(n)]))
  B._signalSend('A', candidate(9)); await settle()
  assert.deepEqual(A.signals, [['B', candidate(9)]])
  assert.doesNotMatch(wire.join(''), /192\.168|candidate|"ice"/)
})

test('quien no recibió el saludo contesta cerrado igual: la llave va dentro de la señal', async () => {
  const { A, B, wire } = await pair()
  A._signals.note('B', B._signals.pub)
  A._signalSend('B', candidate(1)); await settle()
  B._signalSend('A', candidate(2)); await settle()
  assert.equal(A.signals.length, 1)
  assert.doesNotMatch(wire.join(''), /192\.168/)
})

test('un cliente de antes las sigue recibiendo, y las suyas se entienden', async () => {
  const { A, B } = await pair()
  A._onHello('B', { publickey: 'PK-B', speaks: ['binary'] })
  B._proxySendOne('A', candidate(4)); A._signalSend('B', candidate(5)); await settle()
  assert.deepEqual([A.signals, B.signals], [[['B', candidate(4)]], [['A', candidate(5)]]])
})
