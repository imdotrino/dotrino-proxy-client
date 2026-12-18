import './_env.mjs'
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { WebSocketProxyClient } from '../src/index.js'
import { setSealingPrimitives, makeEncKeypair } from '../src/sealing.js'
import { PROXY_PART_CHARS, PARTS_ASK_TAG, Reassembler, readPartsAsk } from '../src/parts.js'

setSealingPrimitives(await import('@dotrino/identity/content'))

// SI DEJAN DE LLEGAR PARTES, SE PIDEN (dueño, 2026-12-18: «se debe comprobar la integridad, si dejo
// de bajar debe volver a solicitar»). Quien rearma pide las que faltan a quien las selló; quien
// mandó las guarda y las reenvía, solo a su destinatario.

async function par () {
  const keyA = await makeEncKeypair()
  const keyB = await makeEncKeypair()
  const a = new WebSocketProxyClient({ url: 'wss://x', enableWebRTC: false, requireSealed: true, myEncPrivateKey: keyA.privateKey })
  const b = new WebSocketProxyClient({ url: 'wss://x', enableWebRTC: false, requireSealed: true, myEncPrivateKey: keyB.privateKey })
  for (const [c, tok, pk] of [[a, 'A', 'PK-A'], [b, 'B', 'PK-B']]) {
    c.sent = []
    c._sendRaw = (frame) => { c.sent.push(frame) }
    c.ws = { readyState: 1 }
    c.token = tok
    c.myPublickey = pk
  }
  a._encPubs.set('PK-B', keyB.encPub)
  b._encPubs.set('PK-A', keyA.encPub)
  // Que pida enseguida.
  b._parts._idleMs = 60
  const got = { a: [], b: [] }
  const errs = { a: [], b: [] }
  const incoming = []
  b.on('message', (from, payload) => got.b.push(payload))
  a.on('error', (e) => errs.a.push(e))
  b.on('error', (e) => errs.b.push(e))
  b.on('incoming', (from, p) => incoming.push(p))
  const hand = (frames, dst, fromTok, fromPk) => {
    for (const f of frames) dst._handleFrame(JSON.stringify({ type: 'message', from: fromTok, from_publickey: fromPk, message: f.message }))
  }
  const until = async (fn, ms = 15000) => {
    const end = Date.now() + ms
    while (!fn() && Date.now() < end) await new Promise((r) => setTimeout(r, 20))
  }
  return { a, b, got, errs, incoming, hand, until }
}

const big = (chars) => ({ type: 'DM', file: { name: 'x.bin', data: 'x'.repeat(chars) } })

test('se pierde una parte: quien recibe la pide, quien mandó la reenvía y llega entero', async () => {
  const { a, b, got, errs, incoming, hand, until } = await par()
  const msg = big(PROXY_PART_CHARS * 2 + 10)
  await a.sendSealedTo('B', msg, { peerPubkey: 'PK-B' })
  const parts = a.sent.splice(0)
  assert.equal(parts.length, 3)
  hand([parts[0], parts[2]], b, 'A', 'PK-A') // la del medio se pierde
  await until(() => b.sent.length > 0)
  assert.equal(b.sent.length, 1, 'un pedido')
  assert.ok(incoming.some((p) => p.asking === 1 && p.got === 2 && p.of === 3))
  hand(b.sent.splice(0), a, 'B', 'PK-B')
  await until(() => a.sent.length > 0)
  assert.equal(a.sent.length, 1, 'reenvía solo la que falta')
  hand(a.sent.splice(0), b, 'A', 'PK-A')
  await until(() => got.b.length > 0)
  assert.equal(got.b[0].file.data, msg.file.data)
  assert.deepEqual(errs.a, [])
  assert.deepEqual(errs.b, [])
})

test('quien no era el destinatario no consigue las partes', async () => {
  const { a, b, errs, hand, until } = await par()
  await a.sendSealedTo('B', big(PROXY_PART_CHARS * 2 + 10), { peerPubkey: 'PK-B' })
  const parts = a.sent.splice(0)
  hand([parts[0]], b, 'A', 'PK-A')
  await until(() => b.sent.length > 0)
  // El mismo pedido, pero firmado por otra identidad (PK-C).
  hand(b.sent.splice(0), a, 'C', 'PK-C')
  await until(() => errs.a.length > 0)
  assert.equal(a.sent.length, 0)
  assert.equal(errs.a[0].type, 'parts_ask_unknown')
  assert.equal(errs.a[0].code, 'parts-gone')
})

test('sin respuesta, tras tres pedidos se da por perdido y se dice', async () => {
  const { a, b, errs, incoming, hand, until } = await par()
  await a.sendSealedTo('B', big(PROXY_PART_CHARS * 2 + 10), { peerPubkey: 'PK-B' })
  hand([a.sent.splice(0)[0]], b, 'A', 'PK-A')
  await until(() => errs.b.some((e) => e.code === 'parts-incomplete'), 5000)
  assert.equal(b.sent.length, 3, 'tres pedidos')
  assert.ok(incoming.some((p) => p.failed && p.code === 'parts-incomplete' && p.got === 1 && p.of === 3))
})

test('el rearmado pide las que faltan, y una parte nueva vuelve la cuenta a cero', async () => {
  const asks = []
  let expired = null
  const r = new Reassembler({ idleMs: 30, maxAsks: 2, onAsk: (i) => asks.push(i), onExpire: (i) => { expired = i } })
  const part = (i) => ({ __dotrino_part: { id: 'm', i, n: 4 }, d: String(i) })
  r.add('S', part(0))
  await new Promise((res) => setTimeout(res, 45))
  assert.deepEqual(asks.map((x) => x.miss), [[1, 2, 3]])
  r.add('S', part(2))
  await new Promise((res) => setTimeout(res, 45))
  assert.deepEqual(asks.at(-1).miss, [1, 3])
  assert.equal(asks.at(-1).asks, 1, 'volvió a empezar la cuenta')
  await new Promise((res) => setTimeout(res, 80))
  assert.ok(expired && expired.missing === 2)
})

test('un pedido con forma mala no vale', () => {
  assert.equal(readPartsAsk({ [PARTS_ASK_TAG]: { id: 'x', miss: [] } }), null)
  assert.equal(readPartsAsk({ [PARTS_ASK_TAG]: { id: 'x', miss: [-1] } }), null)
  assert.deepEqual(readPartsAsk({ [PARTS_ASK_TAG]: { id: 'x', miss: [2, 2, 0] } }), { id: 'x', miss: [2, 0] })
})
