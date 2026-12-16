import './_env.mjs'
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { WebSocketProxyClient } from '../src/index.js'
import { seal, makeEncKeypair, setSealingPrimitives } from '../src/sealing.js'
import { MAILBOX_TAG } from '../src/mailbox.js'

setSealingPrimitives(await import('@dotrino/identity/content'))

// EL ACUSE DE LA COLA (proxio ≥ 1.16.0; dueño, 2026-12-15). Lo que llega de la cola con `qid` se
// acusa cuando ya está en la app; un archivo del buzón, cuando bajó; unas partes, cuando el mensaje
// está entero. Un fallo pasajero no se acusa: el proxio lo da otra vez en la próxima conexión.
function client (opts = {}) {
  const c = new WebSocketProxyClient({ url: 'wss://x', enableWebRTC: false, requireSealed: true, ...opts })
  c.sent = []
  c._sendRaw = (frame) => { c.sent.push(frame) }
  c._proxyOpen = () => true
  return c
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const acked = (c) => c.sent.filter((f) => f.type === 'queue-ack').flatMap((f) => f.ids)
const frame = (message, qid) => JSON.stringify({ type: 'message', from: 'T', from_publickey: 'PK', message: JSON.stringify(message), queued: true, qid })

test('identify pide el acuse', () => {
  const c = client()
  c.identify({ data: { publickey: 'PK-MIA' }, signature: 's' }).catch(() => {})
  assert.equal(c.sent[0].queueAck, true)
})

test('un mensaje de la cola se acusa después de llegar a la app', async () => {
  const yo = await makeEncKeypair()
  const c = client({ myEncPrivateKey: yo.privateKey })
  const got = []
  c.on('message', (_f, p) => { got.push(p); assert.deepEqual(acked(c), [], 'acusó antes de entregarlo') })
  c._handleFrame(frame(await seal({ text: 'hola' }, yo.encPub), 7))
  await sleep(120)
  assert.deepEqual(got, [{ text: 'hola' }])
  assert.deepEqual(acked(c), [7])
})

test('sin qid (proxio viejo o en vivo) no se acusa nada', async () => {
  const yo = await makeEncKeypair()
  const c = client({ myEncPrivateKey: yo.privateKey })
  c._handleFrame(frame(await seal({ text: 'hola' }, yo.encPub), undefined))
  await sleep(120)
  assert.deepEqual(acked(c), [])
})

async function mailboxCase (fetchImpl) {
  const yo = await makeEncKeypair()
  const c = client({ myEncPrivateKey: yo.privateKey })
  c._fetch = fetchImpl
  const notice = { t: MAILBOX_TAG, get: 'https://box.example/o1', sha256: 'a'.repeat(64), size: 10, k: 'json', key: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA', iv: 'AAAAAAAAAAAAAAAA', id: 'm1' }
  c.on('error', () => {})
  c._handleFrame(frame(await seal(notice, yo.encPub), 9))
  await sleep(150)
  return acked(c)
}

test('un aviso del buzón que falla sin red NO se acusa (vuelve en la próxima conexión)', async () => {
  assert.deepEqual(await mailboxCase(async () => { throw new TypeError('network down') }), [])
})

test('un aviso del buzón que ya no está (404) se acusa: reintentarlo daría lo mismo', async () => {
  assert.deepEqual(await mailboxCase(async () => ({ ok: false, status: 404 })), [9])
})
