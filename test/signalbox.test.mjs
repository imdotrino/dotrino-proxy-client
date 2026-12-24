/**
 * LAS SEÑALES DEL CANAL DIRECTO NO SE LEEN EN EL PROXIO (`src/signalbox.js`): llevan las direcciones
 * de la red de casa.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { WebSocketProxyClient } from '../src/index.js'
import { RTC_TAG } from '../src/webrtc.js'
import { SignalBox } from '../src/signalbox.js'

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
/** Deja correr las microtareas sin depender de `setTimeout` (que aquí a veces es de mentira). */
const turns = async () => { for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve)) }
const candidate =(n) => ({ t: RTC_TAG, sid: 's', kind: 'ice', candidate: { candidate: `candidate:${n} 1 udp 1 192.168.7.${n} 5000 typ host` } })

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

/** Un `SignalBox` suelto que apunta a quién preguntó y qué mandó. */
async function lone () {
  const asked = []; const sent = []
  const box = new SignalBox((t) => asked.push(t))
  await box.ready
  const send = (n) => box.send('X', candidate(n), (to, p) => sent.push([to, p]))
  return { box, asked, sent, send }
}

test('un par que no contesta cuesta UNA espera, no una por señal', async (t) => {
  const { box, asked, sent, send } = await lone()
  t.mock.timers.enable({ apis: ['setTimeout'] })
  for (const n of [1, 2, 3, 4]) send(n)
  await turns()
  t.mock.timers.tick(3000)
  await turns()
  assert.equal(box._out.size, 0, 'no quedan señales esperando')
  assert.equal(box._waiting.size, 0)
  assert.deepEqual(asked, ['X'])
  assert.deepEqual(sent, [])
  // Más tarde se vuelve a preguntar: puede haber vuelto.
  send(5); await turns()
  assert.deepEqual(asked, ['X', 'X'])
  box.release()
})

test('si la llave llega durante la espera, todo lo encolado sale cerrado y en orden', async () => {
  const { box, sent, send } = await lone()
  const other = new SignalBox(); await other.ready
  send(1); send(2); await turns()
  box.note('X', other.pub)
  await settle()
  assert.equal(sent.length, 2)
  assert.doesNotMatch(JSON.stringify(sent), /192\.168|candidate/)
})

test('sabida la llave, no sale en claro aunque la espera dijera que no tiene', async () => {
  const sent = []
  const other = new SignalBox(); await other.ready
  const box = new SignalBox(() => { throw new Error('cannot ask') })
  await box.ready
  box.send('X', candidate(1), (to, p) => sent.push(p))
  box.note('X', other.pub)
  await settle()
  assert.equal(sent.length, 1)
  assert.doesNotMatch(JSON.stringify(sent), /192\.168|candidate/)
})

test('cerrar el cliente suelta lo pendiente sin mandar nada', async () => {
  const { A, B, wire } = await pair()
  B.myPublickey = null          // no contesta el saludo
  A._rtc.closeAll = () => {}
  A._signalSend('B', candidate(1)); A._signalSend('B', candidate(2)); await turns()
  assert.equal(A._signals._waiting.size, 1)
  const before = wire.length
  A.close()
  await turns()
  assert.equal(A._signals._waiting.size, 0)
  assert.equal(A._signals._out.size, 0)
  A._signalSend('B', candidate(3)); await turns()
  assert.equal(A._signals._waiting.size, 0)
  assert.equal(wire.length, before)
})

test('soltar antes de que la llave propia esté lista no deja una espera nueva', async () => {
  const box = new SignalBox()
  box.send('X', candidate(1), () => assert.fail('no sale'))
  box.release()
  await box.ready; await turns()
  assert.equal(box._waiting.size, 0)
  assert.equal(box._out.size, 0)
})

test('un cliente de antes las sigue recibiendo, y las suyas se entienden', async () => {
  const { A, B } = await pair()
  A._onHello('B', { publickey: 'PK-B', speaks: ['binary'] })
  B._proxySendOne('A', candidate(4)); A._signalSend('B', candidate(5)); await settle()
  assert.deepEqual([A.signals, B.signals], [[['B', candidate(4)]], [['A', candidate(5)]]])
})
