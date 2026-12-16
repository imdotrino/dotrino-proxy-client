import './_env.mjs'
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { WebSocketProxyClient } from '../src/index.js'
import { setSealingPrimitives, makeEncKeypair } from '../src/sealing.js'
import { PART_TAG, PROXY_PART_CHARS, QUEUE_MAX_CHARS, RELAY_MAX_CHARS, DIRECT_PART_CHARS } from '../src/parts.js'
import { MAILBOX_TAG } from '../src/mailbox.js'
import { WebRTCManager } from '../src/webrtc.js'

setSealingPrimitives(await import('@dotrino/identity/content'))

// MENSAJES GRANDES (dueño, 2026-12-15). Lo grande sale en partes por el canal directo; si no hay,
// entero por el buzón del perfil; si no hay buzón, por el proxio en partes (25 MB en vivo, 8 MB en
// la cola). Lo que pasa de eso, `needs-direct-or-config`.

async function par () {
  const keyB = await makeEncKeypair()
  const a = new WebSocketProxyClient({ url: 'wss://x', enableWebRTC: false, requireSealed: true })
  a.sent = []
  a._sendRaw = (frame) => { a.sent.push(frame) }
  a.ws = { readyState: 1 }
  a.token = 'A'
  a.myPublickey = 'PK-A'
  const b = new WebSocketProxyClient({ url: 'wss://x', enableWebRTC: false, requireSealed: true, myEncPrivateKey: keyB.privateKey })
  b.ws = { readyState: 1 }
  b.token = 'B'
  const received = []
  const errores = []
  b.on('message', (from, payload, meta) => received.push({ from, payload, meta }))
  b.on('error', (e) => errores.push(e))
  // Lo que A mandó, tal como el proxio se lo entrega a B.
  // Abrir cada parte es asíncrono: se espera a que llegue algo (o a que se rinda), no un
  // tiempo fijo, que en CI se queda corto.
  const deliver = async (frames) => {
    const antes = received.length + errores.length
    for (const f of frames) b._handleFrame(JSON.stringify({ type: 'message', from: 'A', from_publickey: 'PK-A', message: f.message }))
    const end = Date.now() + 15000
    while (received.length + errores.length === antes && Date.now() < end) await new Promise((r) => setTimeout(r, 20))
    await new Promise((r) => setTimeout(r, 50)) // por si llegara algo más (no debe)
  }
  return { a, b, keyB, received, errores, deliver }
}

const big = (chars) => ({ type: 'DM', image: { mime: 'image/jpeg', data: 'x'.repeat(chars) } })

/** Un canal directo de mentira: lo que sale por él queda en `a.sent` marcado `direct`. */
function withDirect (a, { failAfter = Infinity } = {}) {
  let n = 0
  const d = {
    sendDirect: async (t, wire) => {
      if (n++ >= failAfter) return false
      a.sent.push({ to: [t], message: wire, direct: true })
      return true
    }
  }
  a._directFor = () => d
  a._tryDirect = (t, wire) => { a.sent.push({ to: [t], message: wire, direct: true }); return true }
  return d
}

/** Un buzón de mentira, compartido por los dos: el bucket es un Map. */
function withMailbox (a, b, { tamper = false } = {}) {
  const bucket = new Map()
  let n = 0
  const fetchImpl = async (url, opts = {}) => {
    if (opts.method === 'PUT') { bucket.set(url, new Uint8Array(opts.body)); return { ok: true, status: 200 } }
    const got = bucket.get(url)
    if (!got) return { ok: false, status: 404 }
    const bytes = tamper ? got.map((x, i) => (i === 10 ? x ^ 1 : x)) : got
    return { ok: true, status: 200, arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) }
  }
  a.setTransport({ mailbox: async () => { const u = `https://box.example/dotrino/${++n}`; return { put: u, get: u, expires: Date.now() + 3600e3 } } })
  a._fetch = fetchImpl
  b._fetch = fetchImpl
  return bucket
}

// Que `locate` no espere sus 6 s en las pruebas.
const quickLocate = (c) => { c.locate = (pk, o) => Object.getPrototypeOf(c).locate.call(c, pk, { ...o, timeoutMs: 300 }) }

test('un mensaje pequeño sale como siempre: una trama, sin partes', async () => {
  const { a, keyB, received, deliver } = await par()
  await a.sendSealedTo('B', { type: 'DM', text: 'hola' }, { peerPubkey: 'PK-B', peerEncPub: keyB.encPub })
  assert.equal(a.sent.length, 1)
  await deliver(a.sent)
  assert.equal(received.length, 1)
  assert.equal(received[0].payload.text, 'hola')
  assert.equal(received[0].meta.parts, undefined)
})

test('con canal directo, uno grande sale en partes selladas por el canal y llega entero, una sola vez', async () => {
  const { a, keyB, received, errores, deliver } = await par()
  withDirect(a)
  const msg = big(QUEUE_MAX_CHARS + 100)
  await a.sendSealedTo('B', msg, { peerPubkey: 'PK-B', peerEncPub: keyB.encPub })
  assert.ok(a.sent.length > 1, 'salió en varias partes')
  for (const f of a.sent) {
    assert.equal(f.direct, true, 'ninguna por el proxio')
    assert.ok(!f.message.includes(PART_TAG), 'van selladas')
    assert.ok(f.message.length < 64 * 1024, 'cada parte cabe en el canal directo')
  }
  // Desordenadas: el canal directo y la cola pueden entregar en otro orden.
  await deliver([...a.sent].reverse())
  assert.deepEqual(errores, [])
  assert.equal(received.length, 1)
  assert.equal(received[0].payload.image.data, msg.image.data)
  assert.equal(received[0].meta.parts, a.sent.length)
})

test('sin canal directo ni buzón, uno de más de una parte va por el proxio en partes y se rearma', async () => {
  const { a, keyB, received, errores, deliver } = await par()
  const msg = big(PROXY_PART_CHARS * 2 + 10)
  await a.sendSealedTo('B', msg, { peerPubkey: 'PK-B', peerEncPub: keyB.encPub })
  assert.equal(a.sent.length, 3, 'tres partes por el proxio')
  assert.ok(a.sent.every((f) => !f.direct))
  await deliver(a.sent)
  assert.deepEqual(errores, [])
  assert.equal(received[0].payload.image.data, msg.image.data)
})

test('sin canal directo ni buzón, más de 25 MB falla claro y no sale nada', async () => {
  const { a, keyB } = await par()
  await assert.rejects(
    a.sendSealedTo('B', big(RELAY_MAX_CHARS + 1), { peerPubkey: 'PK-B', peerEncPub: keyB.encPub }),
    (e) => e.code === 'needs-direct-or-config' && /same network \(direct WebRTC\)/.test(e.message))
  assert.equal(a.sent.length, 0, 'nada por el proxio')
})

test('hasta una parte sí va por el proxio, entera y en una trama', async () => {
  const { a, keyB, received, deliver } = await par()
  const msg = big(PROXY_PART_CHARS - 1000)
  await a.sendSealedTo('B', msg, { peerPubkey: 'PK-B', peerEncPub: keyB.encPub })
  assert.equal(a.sent.length, 1)
  await deliver(a.sent)
  assert.equal(received[0].payload.image.data, msg.image.data)
})

test('sin canal directo y con buzón: el sobre entero al bucket, y por el proxio solo el aviso', async () => {
  const { a, b, keyB, received, errores, deliver } = await par()
  const bucket = withMailbox(a, b)
  const msg = big(QUEUE_MAX_CHARS * 3)
  await a.sendSealedTo('B', msg, { peerPubkey: 'PK-B', peerEncPub: keyB.encPub })
  assert.equal(bucket.size, 1, 'un objeto en el bucket')
  assert.equal(a.sent.length, 1, 'una trama por el proxio')
  assert.deepEqual(a.sent[0].to_publickey, ['PK-B'], 'el aviso puede esperar en la cola')
  assert.ok(a.sent[0].message.length < 4096, 'el aviso es pequeño')
  assert.ok(!a.sent[0].message.includes(MAILBOX_TAG), 'y va sellado')
  const [blob] = bucket.values()
  assert.ok(!new TextDecoder().decode(blob).includes('xxxxxxxx'), 'el bucket solo ve el sobre')
  await deliver(a.sent)
  assert.deepEqual(errores, [])
  assert.equal(received.length, 1)
  assert.equal(received[0].payload.image.data, msg.image.data)
  assert.equal(received[0].meta.viaMailbox, true)
  assert.equal(received[0].meta.mailboxSender, undefined, 'lo interno no sube a la app')
})

test('buzón: lo que baja se cuenta con incoming, de 0 a done, en bloques de 64 KiB', async () => {
  const { a, b, keyB, received, deliver } = await par()
  withMailbox(a, b)
  /** @type {any[]} */
  const seen = []
  b.on('incoming', (_from, p) => seen.push(p))
  await a.sendSealedTo('B', big(QUEUE_MAX_CHARS * 3), { peerPubkey: 'PK-B', peerEncPub: keyB.encPub })
  await deliver(a.sent)
  assert.equal(received.length, 1)
  assert.ok(seen.length >= 2, 'al menos el arranque y el final')
  assert.equal(seen[0].got, 0)
  assert.ok(seen[0].of > 1)
  const last = seen[seen.length - 1]
  assert.equal(last.done, true)
  assert.equal(last.got, last.of)
  assert.ok(seen.every((p) => p.id === seen[0].id && /^mb-[0-9a-f]{16}$/.test(p.id)))
})

test('buzón: si la bajada falla, incoming lo dice con failed', async () => {
  const { a, b, keyB, deliver } = await par()
  withMailbox(a, b, { tamper: true })
  /** @type {any[]} */
  const seen = []
  b.on('incoming', (_from, p) => seen.push(p))
  await a.sendSealedTo('B', big(QUEUE_MAX_CHARS * 2), { peerPubkey: 'PK-B', peerEncPub: keyB.encPub })
  await deliver(a.sent)
  assert.equal(seen[seen.length - 1].failed, true)
})

test('buzón: con body por trozos, el progreso sube por cada trozo', async () => {
  const { fetchFromMailbox } = await import('../src/mailbox.js')
  const plain = new Uint8Array(300 * 1024).fill(7)
  const key = crypto.getRandomValues(new Uint8Array(32)); const iv = crypto.getRandomValues(new Uint8Array(12))
  const ck = await crypto.subtle.importKey('raw', key, 'AES-GCM', false, ['encrypt'])
  const bytes = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, ck, plain))
  const hex = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)), (x) => x.toString(16).padStart(2, '0')).join('')
  const b64 = (u) => btoa(String.fromCharCode(...u))
  const chunks = []; for (let i = 0; i < bytes.length; i += 100 * 1024) chunks.push(bytes.subarray(i, i + 100 * 1024))
  const body = new ReadableStream({ start (c) { for (const ch of chunks) c.enqueue(ch); c.close() } })
  const ticks = []
  const out = await fetchFromMailbox({ get: 'https://box.example/x', sha256: hex, size: bytes.length, k: 'bin', key: b64(key), iv: b64(iv) },
    { fetchImpl: async () => ({ ok: true, status: 200, body }), unpack: (u) => u, onProgress: (g, o) => ticks.push([g, o]) })
  assert.equal(out.length, plain.length)
  assert.equal(ticks.length, chunks.length)
  assert.deepEqual(ticks[ticks.length - 1], [bytes.length, bytes.length])
})

test('buzón: si lo bajado no cuadra con el hash, no se entrega y se dice', async () => {
  const { a, b, keyB, received, errores, deliver } = await par()
  withMailbox(a, b, { tamper: true })
  await a.sendSealedTo('B', big(QUEUE_MAX_CHARS * 2), { peerPubkey: 'PK-B', peerEncPub: keyB.encPub })
  await deliver(a.sent)
  assert.equal(received.length, 0)
  assert.equal(errores[0]?.code, 'mailbox-bad-content')
})

test('buzón: un aviso que llega en claro no se sigue', async () => {
  const { b, errores } = await par()
  b.requireSealed = false
  b._handleFrame(JSON.stringify({ type: 'message', from: 'A', message: JSON.stringify({ t: MAILBOX_TAG, get: 'https://box.example/x', sha256: '0'.repeat(64), size: 10, k: 'json', expires: 0 }) }))
  await new Promise((r) => setTimeout(r, 30))
  assert.equal(errores[0]?.code, 'mailbox-bad-notice')
})

test('por pubkey, hasta una parte se queda esperando en la cola', async () => {
  const { a, keyB, received, deliver } = await par()
  const msg = big(PROXY_PART_CHARS - 1000)
  await a.sendSealed(['PK-B'], msg, { peerEncPub: keyB.encPub })
  assert.equal(a.sent.length, 1)
  assert.deepEqual(a.sent[0].to_publickey, ['PK-B'])
  await deliver(a.sent)
  assert.equal(received[0].payload.image.data, msg.image.data)
})

test('por pubkey, uno grande va por el canal directo del aparato conectado', async () => {
  const { a, keyB, received, errores, deliver } = await par()
  quickLocate(a)
  withDirect(a)
  const msg = big(QUEUE_MAX_CHARS + 100)
  const sending = a.sendSealed(['PK-B'], msg, { peerEncPub: keyB.encPub, app: 'own' })
  // Primero lo busca: un saludo por pubkey, sin cola y a esa app.
  await new Promise((r) => setTimeout(r, 20))
  const hello = a.sent[0]
  assert.deepEqual(hello.to_publickey, ['PK-B'])
  assert.equal(hello.ephemeral, true, 'si no está conectado no hay nada que guardarle')
  assert.equal(hello.app, 'own')
  assert.equal(JSON.parse(hello.message).t, '__cc_hello__')
  a._handleFrame(JSON.stringify({ type: 'message', from: 'B', message: JSON.stringify({ t: '__cc_hello__', publickey: 'PK-B', speaks: ['binary'] }) }))
  await sending
  const frames = a.sent.filter((f) => f.direct)
  assert.ok(frames.length > 1, 'salió en partes por el canal directo')
  assert.equal(a.sent.filter((f) => !f.direct && !JSON.parse(f.message).t).length, 0, 'nada por el proxio (salvo los saludos)')
  await deliver(frames)
  assert.deepEqual(errores, [])
  assert.equal(received[0].payload.image.data, msg.image.data)
})

test('por pubkey a varios, si a uno no se le puede hacer llegar, no sale a ninguno', async () => {
  const { a, keyB } = await par()
  quickLocate(a)
  const sending = a.sendSealed(['PK-B', 'PK-C'], big(QUEUE_MAX_CHARS + 100), { peerEncPub: keyB.encPub })
  await new Promise((r) => setTimeout(r, 20))
  a._handleFrame(JSON.stringify({ type: 'message', from: 'B', message: JSON.stringify({ t: '__cc_hello__', publickey: 'PK-B' }) }))
  await assert.rejects(sending, (e) => e.code === 'needs-direct-or-config')
  assert.equal(a.sent.filter((f) => !JSON.parse(f.message).t).length, 0, 'no salió a nadie')
})

test('por pubkey, el que no está conectado lo recibe por el buzón', async () => {
  const { a, b, keyB, received, deliver } = await par()
  quickLocate(a)
  const bucket = withMailbox(a, b)
  const msg = big(QUEUE_MAX_CHARS + 100)
  await a.sendSealed(['PK-B'], msg, { peerEncPub: keyB.encPub })
  assert.equal(bucket.size, 1)
  const notices = a.sent.filter((f) => f.to_publickey && !f.ephemeral)
  assert.equal(notices.length, 1, 'solo el aviso, por la cola')
  await deliver(notices)
  assert.equal(received[0].payload.image.data, msg.image.data)
})

test('si el canal directo se cae a mitad y cabe por el proxio (≤ 25 MB), sigue por el proxio', async () => {
  const { a, keyB } = await par()
  withDirect(a, { failAfter: 2 })
  await a.sendSealedTo('B', big(PROXY_PART_CHARS * 2), { peerPubkey: 'PK-B', peerEncPub: keyB.encPub })
  assert.equal(a.sent.filter((f) => f.direct).length, 2)
  assert.ok(a.sent.some((f) => !f.direct), 'el resto por el proxio')
})

test('si el canal directo se cae a mitad de más de 25 MB, se para (direct-lost)', async () => {
  const { a, keyB } = await par()
  withDirect(a, { failAfter: 2 })
  await assert.rejects(
    a.sendSealedTo('B', big(RELAY_MAX_CHARS + 100), { peerPubkey: 'PK-B', peerEncPub: keyB.encPub }),
    (e) => e.code === 'direct-lost')
  assert.ok(a.sent.every((f) => f.direct), 'nada por el proxio')
})

test('mientras llega en partes avisa del progreso (incoming), y done justo antes del mensaje', async () => {
  const { a, b, keyB, received, deliver } = await par()
  withDirect(a)
  const seen = []
  b.on('incoming', (from, p, meta) => seen.push({ from, ...p, at: received.length, fromPubkey: meta.fromPubkey }))
  await a.sendSealedTo('B', big(QUEUE_MAX_CHARS + 100), { peerPubkey: 'PK-B', peerEncPub: keyB.encPub })
  const n = a.sent.length
  await deliver(a.sent)
  assert.equal(received.length, 1)
  assert.equal(seen.length, n, 'un aviso por parte')
  assert.ok(seen.every((s) => s.from === 'A' && s.of === n && s.id === seen[0].id && s.fromPubkey === 'PK-A'))
  assert.deepEqual(seen.map((s) => s.got), Array.from({ length: n }, (_, i) => i + 1))
  const last = seen[n - 1]
  assert.equal(last.done, true)
  assert.equal(last.at, 0, 'el done llega antes que el mensaje')
  assert.ok(seen.slice(0, -1).every((s) => !s.done && !s.failed))
})

test('una parte con forma mala se dice, no desaparece', async () => {
  const { b, keyB, errores } = await par()
  const { seal } = await import('../src/sealing.js')
  const bad = await seal({ [PART_TAG]: { id: 'x', i: 5, n: 2 }, d: 'zz' }, keyB.encPub)
  b._handleFrame(JSON.stringify({ type: 'message', from: 'A', message: JSON.stringify(bad) }))
  await new Promise((r) => setTimeout(r, 30))
  assert.equal(errores[0]?.code, 'bad-part')
})

test('el canal directo espera a que su búfer baje antes de mandar la siguiente parte', async () => {
  const m = new WebRTCManager({ getSelfToken: () => 'A', signalSend: () => {}, deliverMessage: () => {}, emit: () => {} })
  const dc = { readyState: 'open', bufferedAmount: 5 * 1024 * 1024, sent: [], send (s) { this.sent.push(s) } }
  m.peers.set('B', { remote: 'B', dc, pc: { connectionState: 'connected' } })
  const p = m.sendDirect('B', 'parte')
  await new Promise((r) => setTimeout(r, 40))
  assert.equal(dc.sent.length, 0, 'con el búfer lleno, espera')
  dc.bufferedAmount = 0
  assert.equal(await p, true)
  assert.deepEqual(dc.sent, ['parte'])
  dc.readyState = 'closed'
  assert.equal(await m.sendDirect('B', 'otra'), false)
  assert.ok(DIRECT_PART_CHARS < 64 * 1024)
})

test('routeTo dice por dónde va: proxio, canal directo o sin conexión', async () => {
  const { a } = await par()
  a._connected = true
  assert.equal(await a.routeTo(null), 'offline')
  assert.equal(await a.routeTo('B'), 'proxy')
  a._rtc = { isOpen: (t) => t === 'B', peers: new Map([['B', {}]]), probeRoute: async () => 'turn' }
  assert.equal(await a.routeTo('B'), 'turn')
  a._connected = false
  assert.equal(await a.routeTo('B'), 'offline')
})

test('buzón: un perfil sin buzón sigue por el proxio; si tampoco cabe ahí, needs-direct-or-config con la causa dentro', async () => {
  const { a, keyB } = await par()
  const errs = []
  a.on('error', (e) => errs.push(e))
  a.setTransport({ mailbox: async () => { throw Object.assign(new Error('transport: there is no mailbox in this profile'), { code: 'no-mailbox' }) } })
  await a.sendSealedTo('B', big(QUEUE_MAX_CHARS * 2), { peerPubkey: 'PK-B', peerEncPub: keyB.encPub })
  assert.ok(a.sent.length > 1 && a.sent.every((f) => !f.direct), 'salió por el proxio en partes')
  assert.deepEqual(errs, [], 'no tener buzón no es un fallo: no se avisa')
  a.sent.length = 0
  await assert.rejects(a.sendSealedTo('B', big(RELAY_MAX_CHARS + 1), { peerPubkey: 'PK-B', peerEncPub: keyB.encPub }),
    (e) => e.code === 'needs-direct-or-config' && e.cause?.code === 'no-mailbox')
  assert.equal(a.sent.length, 0)
})

test('buzón que falla: se avisa (transport_step_failed) y sube de escalón, al proxio en partes', async () => {
  const { a, b, keyB, received, errores, deliver } = await par()
  const errs = []
  a.on('error', (e) => errs.push(e))
  a.setTransport({ mailbox: async () => { throw Object.assign(new Error('boom'), { code: 'turn-provider-error' }) } })
  const msg = big(QUEUE_MAX_CHARS * 2)
  await a.sendSealedTo('B', msg, { peerPubkey: 'PK-B', peerEncPub: keyB.encPub })
  assert.equal(errs.length, 1)
  assert.equal(errs[0].type, 'transport_step_failed')
  assert.equal(errs[0].step, 'mailbox')
  assert.equal(errs[0].code, 'turn-provider-error')
  await deliver(a.sent)
  assert.deepEqual(errores, [])
  assert.equal(received[0].payload.image.data, msg.image.data)
  // Y si tampoco cabe en el proxio, el error dice lo que dijo el buzón.
  a.sent.length = 0
  await assert.rejects(a.sendSealedTo('B', big(RELAY_MAX_CHARS + 1), { peerPubkey: 'PK-B', peerEncPub: keyB.encPub }),
    (e) => e.code === 'needs-direct-or-config' && /mailbox: boom/.test(e.message))
})

test('reenviado por el buzón con el mismo id: quien ya lo tiene no lo baja otra vez (el «archivo fantasma»)', async () => {
  const { a, b, keyB, received, errores, deliver } = await par()
  withMailbox(a, b)
  const bajadas = []
  const incoming = []
  const fetchB = b._fetch
  b._fetch = async (url, opts) => { bajadas.push(url); return fetchB(url, opts) }
  b.on('incoming', (_from, p) => incoming.push(p))
  const had = new Set()
  const asked = []
  b.updateConfig({ hasMessage: async (id, from, meta) => { asked.push([id, from, !!meta.sealed]); return had.has(id) } })
  const m = big(2 * 1024 * 1024)
  const send = () => a.sendSealedTo('B', m, { peerPubkey: 'PK-B', peerEncPub: keyB.encPub, id: 'mid-1' })
  await send()
  // El primer aviso, dos veces a la vez (cola + CDN): una sola bajada.
  await deliver([a.sent[0], a.sent[0]])
  assert.equal(received.length, 1)
  assert.equal(bajadas.length, 1)
  had.add('mid-1')
  const before = incoming.length
  // El mismo aviso otra vez desde otro proceso (el agente se reinició: no recuerda el primero). El
  // mismo proceso subiría de escalón (tunnel-step.test.mjs).
  a._bigSent.clear()
  await send()
  b._handleFrame(JSON.stringify({ type: 'message', from: 'A', from_publickey: 'PK-A', message: a.sent[1].message }))
  await new Promise((r) => setTimeout(r, 300))
  assert.equal(bajadas.length, 1, 'el reintento no se baja')
  assert.equal(received.length, 1)
  assert.equal(incoming.length, before, 'ni enseña «recibiendo…»')
  assert.deepEqual(asked.at(-1), ['mid-1', 'A', true])
  assert.deepEqual(errores, [])
})

test('un aviso del buzón sin id (de antes de la 0.71.0) se baja como siempre, sin preguntar', async () => {
  const { a, b, keyB, received, deliver } = await par()
  withMailbox(a, b)
  b.updateConfig({ hasMessage: () => { throw new Error('no se pregunta') } })
  // El cliente de ahora siempre le pone id: el aviso viejo se arma a mano.
  const { postToMailbox } = await import('../src/mailbox.js')
  const notice = await postToMailbox(a._transport, JSON.stringify(big(2 * 1024 * 1024)), { fetchImpl: a._fetch })
  assert.equal(notice.id, undefined)
  await a.sendSealed('PK-B', notice, { peerEncPub: keyB.encPub })
  await deliver(a.sent)
  assert.equal(received.length, 1)
})

test('por pubkey, sin buzón y desconectado: hasta 8 MB espera en la cola del proxio, en partes', async () => {
  const { a, keyB, received, deliver } = await par()
  quickLocate(a)
  const msg = big(PROXY_PART_CHARS * 2 + 10)
  await a.sendSealed(['PK-B'], msg, { peerEncPub: keyB.encPub })
  const queued = a.sent.filter((f) => f.to_publickey && !f.ephemeral)
  assert.equal(queued.length, 3, 'tres partes a la cola')
  await deliver(queued)
  assert.equal(received[0].payload.image.data, msg.image.data)
})

test('por pubkey, sin buzón y desconectado: más de 8 MB no se deja en la cola', async () => {
  const { a, keyB } = await par()
  quickLocate(a)
  await assert.rejects(
    a.sendSealed(['PK-B'], big(QUEUE_MAX_CHARS + 100), { peerEncPub: keyB.encPub }),
    (e) => e.code === 'needs-direct-or-config')
  assert.equal(a.sent.filter((f) => f.to_publickey && !f.ephemeral).length, 0)
})
