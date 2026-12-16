import './_env.mjs'
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { WebSocketProxyClient } from '../src/index.js'
import { setSealingPrimitives, makeEncKeypair } from '../src/sealing.js'
import { QUEUE_MAX_CHARS } from '../src/parts.js'

setSealingPrimitives(await import('@dotrino/identity/content'))

// EL TÚNEL VUELVE, CON RESPALDO (dueño, 2026-12-15): «solamente si al fallar subiera de escalón y no
// fallara silenciosamente». Orden: túnel → buzón del perfil → proxio en partes. Un escalón que
// falla al subir se avisa y se prueba el siguiente; si quien recibe no puede bajarlo, contesta y
// quien envía se lo reenvía desde el escalón siguiente.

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
  const got = { a: [], b: [] }
  const errs = { a: [], b: [] }
  a.on('message', (from, payload, meta) => got.a.push({ from, payload, meta }))
  b.on('message', (from, payload, meta) => got.b.push({ from, payload, meta }))
  a.on('error', (e) => errs.a.push(e))
  b.on('error', (e) => errs.b.push(e))
  /** Lo que `src` mandó, entregado a `dst` como lo haría el proxio. */
  const deliver = async (src, dst, fromTok, fromPk, until) => {
    const frames = src.sent.splice(0)
    for (const f of frames) dst._handleFrame(JSON.stringify({ type: 'message', from: fromTok, from_publickey: fromPk, message: f.message }))
    const end = Date.now() + 15000
    while (!until() && Date.now() < end) await new Promise((r) => setTimeout(r, 20))
  }
  return { a, b, keyB, got, errs, deliver }
}

/** Dos almacenes de mentira (el túnel y el bucket), cada uno un Map; `downFails` hace que bajar del túnel dé 404. */
function stores (a, b, { tunnelUp = true, downFails = false } = {}) {
  const box = { tunnel: new Map(), mailbox: new Map() }
  let n = 0
  const urls = (kind) => async () => {
    if (kind === 'tunnel' && !tunnelUp) throw Object.assign(new Error('tunnel: every tunnel failed (cloudflare: 429)'), { code: 'tunnel-failed' })
    const u = `https://${kind}.example/f/${++n}`
    return { put: u, get: u, expires: Date.now() + 3600e3 }
  }
  const fetchImpl = async (url, opts = {}) => {
    const kind = url.startsWith('https://tunnel.') ? 'tunnel' : 'mailbox'
    if (opts.method === 'PUT') { box[kind].set(url, new Uint8Array(opts.body)); return { ok: true, status: 201 } }
    if (kind === 'tunnel' && downFails) return { ok: false, status: 404 }
    const bytes = box[kind].get(url)
    if (!bytes) return { ok: false, status: 404 }
    return { ok: true, status: 200, arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) }
  }
  a.setTransport({ tunnel: urls('tunnel'), mailbox: urls('mailbox') })
  a._fetch = fetchImpl
  b._fetch = fetchImpl
  return box
}

const big = (chars) => ({ type: 'DM', image: { mime: 'image/jpeg', data: 'x'.repeat(chars) } })

test('el túnel va antes que el buzón del perfil', async () => {
  const { a, b, got, errs, deliver } = await par()
  const box = stores(a, b)
  const msg = big(QUEUE_MAX_CHARS * 2)
  await a.sendSealedTo('B', msg, { peerPubkey: 'PK-B', id: 'm1' })
  assert.equal(box.tunnel.size, 1)
  assert.equal(box.mailbox.size, 0)
  await deliver(a, b, 'A', 'PK-A', () => got.b.length)
  assert.equal(got.b[0].payload.image.data, msg.image.data)
  assert.deepEqual(errs.a, [])
  assert.deepEqual(errs.b, [])
})

test('si el túnel no abre: se avisa y va por el buzón, en el mismo envío', async () => {
  const { a, b, got, errs, deliver } = await par()
  const box = stores(a, b, { tunnelUp: false })
  const msg = big(QUEUE_MAX_CHARS * 2)
  await a.sendSealedTo('B', msg, { peerPubkey: 'PK-B', id: 'm2' })
  assert.equal(errs.a.length, 1)
  assert.equal(errs.a[0].type, 'transport_step_failed')
  assert.equal(errs.a[0].step, 'tunnel')
  assert.equal(errs.a[0].code, 'tunnel-failed')
  assert.equal(box.mailbox.size, 1)
  await deliver(a, b, 'A', 'PK-A', () => got.b.length)
  assert.equal(got.b[0].payload.image.data, msg.image.data)
})

test('si quien recibe no puede bajarlo del túnel: lo dice, y se le reenvía por el buzón', async () => {
  const { a, b, got, errs, deliver } = await par()
  const box = stores(a, b, { downFails: true })
  const msg = big(QUEUE_MAX_CHARS * 2)
  await a.sendSealedTo('B', msg, { peerPubkey: 'PK-B', id: 'm3' })
  assert.equal(box.tunnel.size, 1)
  // B no puede bajarlo: falla, y le contesta a A.
  await deliver(a, b, 'A', 'PK-A', () => b.sent.length)
  assert.equal(got.b.length, 0)
  assert.equal(errs.b[0]?.type, 'mailbox_failed')
  assert.equal(b.sent.length, 1, 'el «no pude bajarlo»')
  // A lo recibe y reenvía desde el escalón siguiente: el buzón.
  await deliver(b, a, 'B', 'PK-B', () => box.mailbox.size && a.sent.length)
  assert.equal(errs.a[0]?.type, 'transport_step_failed')
  assert.equal(errs.a[0]?.step, 'tunnel')
  assert.equal(errs.a[0]?.remote, true)
  assert.equal(box.mailbox.size, 1)
  assert.equal(got.a.length, 0, 'el «no pude bajarlo» no llega a la app')
  await deliver(a, b, 'A', 'PK-B', () => got.b.length)
  assert.equal(got.b[0].payload.image.data, msg.image.data)
  // Y el siguiente envío a B ya no prueba el túnel.
  await a.sendSealedTo('B', big(QUEUE_MAX_CHARS * 2), { peerPubkey: 'PK-B', id: 'm4' })
  assert.equal(box.tunnel.size, 1)
  assert.equal(box.mailbox.size, 2)
})

test('un «no pude bajarlo» de algo que ya no se tiene se dice (send_failed); el de otra instancia se ignora', async () => {
  const { a, b, errs, deliver } = await par()
  await b.sendSealedTo('A', { t: '__dotrino_mailbox_nack', id: 'zz', rid: a._instanceId, via: 'tunnel', code: 'mailbox-fetch-failed' }, { peerPubkey: 'PK-A' })
  await b.sendSealedTo('A', { t: '__dotrino_mailbox_nack', id: 'zz', rid: 'other', via: 'tunnel', code: 'mailbox-fetch-failed' }, { peerPubkey: 'PK-A' })
  await deliver(b, a, 'B', 'PK-B', () => errs.a.length)
  await new Promise((r) => setTimeout(r, 100))
  assert.equal(errs.a.length, 1)
  assert.equal(errs.a[0].type, 'send_failed')
  assert.equal(errs.a[0].code, 'mailbox-nack-gone')
  assert.equal(errs.a[0].remoteCode, 'mailbox-fetch-failed')
})

test('sin túnel ni buzón que sirvan, y que no cabe en el proxio: el error dice lo de cada escalón', async () => {
  const { a } = await par()
  a.setTransport({
    tunnel: async () => { throw Object.assign(new Error('every tunnel failed'), { code: 'tunnel-failed' }) },
    mailbox: async () => { throw Object.assign(new Error('bucket said 403'), { code: 'mailbox-upload-failed' }) }
  })
  await assert.rejects(a.sendSealedTo('B', big(40 * 1024 * 1024), { peerPubkey: 'PK-B' }),
    (e) => e.code === 'needs-direct-or-config' && /tunnel: every tunnel failed/.test(e.message) && /mailbox: bucket said 403/.test(e.message))
  assert.equal(a.sent.length, 0)
})

test('un túnel que no contesta (colgado) no deja esperando: se corta y sube al buzón', async () => {
  const { a, b, got, errs, deliver } = await par()
  const box = stores(a, b)
  a._mailboxIdleMs = 150
  b._mailboxIdleMs = 150
  const realFetch = a._fetch
  // Subir al túnel se queda colgado para siempre.
  a._fetch = (url, opts = {}) => url.startsWith('https://tunnel.') && opts.method === 'PUT' ? new Promise(() => {}) : realFetch(url, opts)
  const msg = big(QUEUE_MAX_CHARS * 2)
  await a.sendSealedTo('B', msg, { peerPubkey: 'PK-B', id: 'h1' })
  assert.equal(errs.a[0]?.step, 'tunnel')
  assert.equal(errs.a[0]?.code, 'mailbox-stalled')
  assert.equal(box.mailbox.size, 1)
  await deliver(a, b, 'A', 'PK-A', () => got.b.length)
  assert.equal(got.b[0].payload.image.data, msg.image.data)
})

test('una bajada colgada se corta y se le dice a quien lo mandó', async () => {
  const { a, b, got, errs, deliver } = await par()
  const box = stores(a, b)
  b._mailboxIdleMs = 150
  const realFetch = b._fetch
  b._fetch = (url, opts = {}) => url.startsWith('https://tunnel.') ? new Promise(() => {}) : realFetch(url, opts)
  await a.sendSealedTo('B', big(QUEUE_MAX_CHARS * 2), { peerPubkey: 'PK-B', id: 'h2' })
  await deliver(a, b, 'A', 'PK-A', () => b.sent.length)
  assert.equal(errs.b[0]?.code, 'mailbox-stalled')
  await deliver(b, a, 'B', 'PK-B', () => box.mailbox.size && a.sent.length)
  assert.equal(box.mailbox.size, 1, 'reenviado por el buzón')
  await deliver(a, b, 'A', 'PK-A', () => got.b.length)
  assert.equal(got.b.length, 1)
})

test('la app lo reenvía con el mismo id (sin «no pude bajarlo»): sube de escalón igual', async () => {
  const { a, b } = await par()
  const box = stores(a, b)
  const msg = big(QUEUE_MAX_CHARS * 2)
  await a.sendSealedTo('B', msg, { peerPubkey: 'PK-B', id: 'r1' })
  assert.equal(box.tunnel.size, 1)
  a.sent.length = 0
  await a.sendSealedTo('B', msg, { peerPubkey: 'PK-B', id: 'r1' })
  assert.equal(box.tunnel.size, 1, 'no vuelve al túnel')
  assert.equal(box.mailbox.size, 1, 'va al buzón')
  a.sent.length = 0
  await a.sendSealedTo('B', msg, { peerPubkey: 'PK-B', id: 'r1' })
  assert.equal(box.mailbox.size, 1)
  assert.ok(a.sent.length > 1, 'y la tercera, por el proxio en partes')
})

test('el chat sabe por dónde llega, por qué falló y si se lo vuelven a mandar', async () => {
  const { a, b, got, deliver } = await par()
  stores(a, b)
  b._mailboxIdleMs = 150
  const seen = []
  b.on('incoming', (_from, p) => seen.push(p))
  const realFetch = b._fetch
  b._fetch = (url, opts = {}) => url.startsWith('https://tunnel.') ? new Promise(() => {}) : realFetch(url, opts)
  await a.sendSealedTo('B', big(QUEUE_MAX_CHARS * 2), { peerPubkey: 'PK-B', id: 'v1' })
  await deliver(a, b, 'A', 'PK-A', () => b.sent.length)
  assert.equal(seen[0].via, 'tunnel', 'empieza diciendo «por el túnel»')
  const failed = seen.find((p) => p.failed)
  assert.deepEqual([failed.via, failed.code, failed.retrying], ['tunnel', 'mailbox-stalled', true])
  await deliver(b, a, 'B', 'PK-B', () => a.sent.length)
  await deliver(a, b, 'A', 'PK-A', () => got.b.length)
  assert.equal(seen.at(-1).via, 'mailbox', 'el reenvío llega por el buzón')
  assert.equal(seen.at(-1).done, true)
})
