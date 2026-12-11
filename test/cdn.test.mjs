/**
 * EL CDN DE LA CUENTA (cdn.js, docs/cdn-de-la-cuenta.md): lo que un aparato persistente mandó, se
 * lo vuelve a dar a quien no lo tiene. Dos clientes con un proxio de mentira en medio: entrega por
 * pubkey y por token, y `from_publickey` como lo pone el proxio.
 */
import './_env.mjs'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import os from 'node:os'
import path from 'node:path'
import fs from 'node:fs/promises'

import { WebSocketProxyClient, makeEncKeypair, setSealingPrimitives, memoryCdnStore, wireHash, recipientKey, wrapKeyOf, sealedFor, CDN_TAG } from '../src/index.js'
import { pack, encodeFrame } from '../src/binpack.js'
import { BIN_SEALED } from '../src/sealing.js'
import { fileCdnStore } from '../src/cdn-file.js'

setSealingPrimitives(await import('@dotrino/identity/content'))

const settle = async () => { for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r, 5)) }

/** Un proxio de mentira: lo que sale de un cliente llega a los que están en línea. */
function net () {
  /** @type {any[]} */
  const clients = []
  const opts = { federated: false }
  const route = (from, frame) => {
    const to = frame.to_publickey
      ? clients.filter((x) => frame.to_publickey.includes(x.myPublickey))
      : clients.filter((x) => (frame.to || []).includes(x.token))
    for (const t of to) {
      if (!t.online) continue
      t.wire.push(frame.message)
      // Entre dos proxios federados el mensaje llega sin token de origen.
      const header = { type: 'message', from: opts.federated ? null : from.token, from_publickey: from.myPublickey }
      // Los bytes van en una trama binaria, como en el proxio de verdad.
      t._handleFrame(frame.message instanceof Uint8Array ? encodeFrame(header, frame.message) : JSON.stringify({ ...header, message: frame.message }))
    }
  }
  const add = async ({ token, pk, ...opts }) => {
    const keys = await makeEncKeypair()
    const c = /** @type {any} */ (new WebSocketProxyClient({ url: 'ws://127.0.0.1:1', autoReconnect: false, enableWebRTC: false, myEncPrivateKey: keys.privateKey, ...opts }))
    c.ws = { readyState: 1 }
    c.token = token
    c.myPublickey = pk
    c.encPub = keys.encPub
    c.online = true
    c.wire = []
    c.got = []
    c.errors = []
    c._sendRaw = (frame) => route(c, frame)
    c.on('message', (from, payload) => c.got.push(payload))
    c.on('error', (e) => c.errors.push(e))
    clients.push(c)
    return c
  }
  return { add, opts }
}

/** La terminal (guarda) y el teléfono (pide), de la misma cuenta. */
async function pair () {
  const n = net()
  const store = memoryCdnStore()
  const term = await n.add({ token: 'TERM', pk: 'PK-TERM', cdnStore: store })
  const phone = await n.add({ token: 'PHONE', pk: 'PK-PHONE', accountMembers: () => [{ pub: 'PK-TERM', encPub: term.encPub }] })
  return { n, store, term, phone }
}

test('lo que no llegó (aparato apagado) se pide y llega tal cual', async () => {
  const { store, term, phone } = await pair()
  phone.online = false
  await term.sendSealed('PK-PHONE', { type: 'DM', mid: 'm1', text: 'hola' }, { peerEncPub: phone.encPub, app: 'messenger' })
  await settle()
  assert.equal(phone.got.length, 0, 'apagado: no le llegó')
  assert.equal((await store.list('PK-PHONE', null)).length, 1, 'la terminal lo guardó')

  phone.online = true
  await phone.cdnAsk()
  await settle()
  assert.deepEqual(phone.got, [{ type: 'DM', mid: 'm1', text: 'hola' }])
  assert.equal((await store.list('PK-PHONE', null)).length, 1, 'se sigue guardando hasta que diga que lo tiene')

  // El siguiente `ask` lo confirma y se olvida, sin volver a mandarlo.
  await phone.cdnAsk()
  await settle()
  assert.equal(phone.got.length, 1, 'no llegó dos veces')
  assert.equal((await store.list('PK-PHONE', null)).length, 0, 'confirmado: olvidado')
  assert.deepEqual(phone.errors, [])
})

test('entre dos proxios federados (sin token de origen) también llega, por la llave', async () => {
  const { n, store, term, phone } = await pair()
  n.opts.federated = true
  phone.online = false
  await term.sendSealed('PK-PHONE', { type: 'DM', mid: 'f1', text: 'por otro proxio' }, { peerEncPub: phone.encPub, app: 'messenger' })
  await settle()
  phone.online = true
  await phone.cdnAsk()
  await settle()
  assert.deepEqual(phone.got, [{ type: 'DM', mid: 'f1', text: 'por otro proxio' }])
  await phone.cdnAsk()
  await settle()
  assert.equal((await store.list('PK-PHONE', null)).length, 0)
  assert.deepEqual(phone.errors.concat(term.errors), [])
})

test('lo que ya llegó no se vuelve a mandar: se confirma y se olvida', async () => {
  const { store, term, phone } = await pair()
  await term.sendSealed('PK-PHONE', { type: 'DM', mid: 'm2', text: 'ya está' }, { peerEncPub: phone.encPub, app: 'messenger' })
  await settle()
  assert.equal(phone.got.length, 1)
  await phone.cdnAsk()
  await settle()
  assert.equal(phone.got.length, 1, 'nada repetido')
  assert.equal((await store.list('PK-PHONE', null)).length, 0)
})

test('solo se da al destinatario: otro aparato que pide no recibe nada de lo ajeno', async () => {
  const { n, term, phone } = await pair()
  phone.online = false
  await term.sendSealed('PK-PHONE', { type: 'DM', mid: 'm3', text: 'para el teléfono' }, { peerEncPub: phone.encPub, app: 'messenger' })
  await settle()
  const other = await n.add({ token: 'OTRO', pk: 'PK-OTRO', accountMembers: () => [{ pub: 'PK-TERM', encPub: term.encPub }] })
  await other.cdnAsk()
  await settle()
  assert.equal(other.wire.filter((w) => !w.includes(CDN_TAG)).length, 0, 'no le llegó ningún sobre')
})

test('lo de otra app no se ofrece a la app que pregunta', async () => {
  const { store, term, phone } = await pair()
  phone.online = false
  await term.sendSealed('PK-PHONE', { x: 1 }, { peerEncPub: phone.encPub, app: 'chess' })
  await settle()
  assert.equal((await store.list('PK-PHONE', 'messenger')).length, 0)
  assert.equal((await store.list('PK-PHONE', 'chess')).length, 1)
  assert.equal((await store.list('PK-PHONE', null)).length, 1, 'sin app: todas')
})

test('un offer de quien no es de mi cuenta se rechaza con su código', async () => {
  const { phone } = await pair()
  phone._handleFrame(JSON.stringify({ type: 'message', from: 'X', from_publickey: 'PK-EXTRAÑO', message: JSON.stringify({ t: CDN_TAG, op: 'offer', h: [] }) }))
  await settle()
  assert.equal(phone.errors.at(-1)?.code, 'cdn-not-my-device')
})

test('lo efímero y lo que no va sellado no se guarda', async () => {
  const { store, term } = await pair()
  term.sendByPubkey('PK-PHONE', { claro: true }, { app: 'messenger' })
  term.sendByPubkey('PK-PHONE', { claro: true }, { app: 'messenger', ephemeral: true })
  await settle()
  assert.equal((await store.list('PK-PHONE', null)).length, 0)
})

test('la llave se indexa igual aunque el JWK venga con los campos en otro orden', () => {
  const a = JSON.stringify({ kty: 'EC', crv: 'P-256', x: 'X', y: 'Y' })
  const b = JSON.stringify({ y: 'Y', x: 'X', crv: 'P-256', kty: 'EC' })
  assert.equal(recipientKey(a), recipientKey(b))
})

test('el almacén en disco guarda texto y bytes, olvida y caduca', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cdn-'))
  try {
    const s = fileCdnStore(dir, { keepMs: 1000 })
    const text = '{"v":1,"sealed":{}}'
    const bytes = new Uint8Array([1, 2, 3, 250])
    const now = Date.now()
    await s.put({ h: await wireHash(text), to: 'A', app: 'messenger', ts: now, wire: text })
    await s.put({ h: await wireHash(bytes), to: 'A', app: null, ts: now, wire: bytes })
    assert.equal((await s.list('A', null)).length, 2)
    assert.equal((await s.list('A', 'messenger')).length, 1)
    assert.equal((await s.list('B', null)).length, 0)
    assert.equal((await s.get('A', await wireHash(text)))?.wire, text)
    assert.deepEqual((await s.get('A', await wireHash(bytes)))?.wire, bytes)
    await s.drop('A', [await wireHash(text)])
    assert.equal((await s.list('A', null)).length, 1)
    await s.prune(now + 2000)
    assert.equal((await s.list('A', null, now)).length, 0, 'caducado: borrado del disco')
    const st = await fs.stat(dir)
    assert.ok(st.isDirectory())
  } finally { await fs.rm(dir, { recursive: true, force: true }) }
})

test('la huella distingue texto de bytes con el mismo contenido', async () => {
  assert.notEqual(await wireHash('abc'), await wireHash(new TextEncoder().encode('abc')))
})

// ── Lo RECIBIDO también (dueño, 2026-12-11: «si abres dos messenger, el uno sí debería ser CDN del otro») ──

/** Un sobre v2 de mentira envuelto para estas llaves de cifrado: lo que importa aquí es su `wrap`. */
async function v2 (encPubs, mid) {
  const wrap = {}
  for (const k of encPubs) wrap[await wrapKeyOf(k)] = { iv: 'i', ct: 'c' }
  return { app: 'messenger', sealed: { v: 2, iv: 'i', ct: mid, wrap }, from: 'ENC-ANA' }
}

/** Dos messenger de la misma cuenta (A y B, cada uno con almacén en memoria) y Ana, una amiga. */
async function twoApps () {
  const n = net()
  const ana = await n.add({ token: 'ANA', pk: 'PK-ANA' })
  /** @type {any} */ let a = null
  /** @type {any} */ let b = null
  a = await n.add({ token: 'A', pk: 'PK-A', app: 'messenger', cdnStore: memoryCdnStore(), accountMembers: () => [{ pub: 'PK-B', encPub: b.encPub }] })
  b = await n.add({ token: 'B', pk: 'PK-B', app: 'messenger', cdnStore: memoryCdnStore(), accountMembers: () => [{ pub: 'PK-A', encPub: a.encPub }] })
  // Lo que B entrega a la app, con su meta: abrir el sobre es el camino de siempre.
  b.delivered = []
  b._deliver = (from, payload, meta) => { b.delivered.push({ from, payload, meta }) }
  return { n, ana, a, b }
}

test('dos apps de la cuenta: lo que una recibió para las dos, la otra se lo pide, con quién lo mandó', async () => {
  const { ana, a, b } = await twoApps()
  b.online = false
  const env = await v2([a.encPub, b.encPub], 'hola-a-los-dos')
  ana._sendByPubkeyRaw(['PK-A', 'PK-B'], env, { app: 'messenger' })
  await settle()
  assert.equal(b.delivered.length, 0, 'B estaba cerrado')
  assert.equal((await a._cdnStore.list(recipientKey('PK-B'), null)).length, 1, 'A lo guardó para B')

  b.online = true
  await b.cdnAsk()
  await settle()
  assert.equal(b.delivered.length, 1)
  const got = b.delivered[0]
  assert.deepEqual(got.payload, env, 'el sobre tal cual')
  assert.equal(got.meta.fromPubkey, 'PK-ANA', 'el remitente es Ana, no A')
  assert.equal(got.meta.via, 'cdn')
  assert.equal(got.meta.cdnFrom, 'PK-A')

  // El siguiente `ask` lo confirma: A lo olvida y B no lo recibe dos veces.
  await b.cdnAsk()
  await settle()
  assert.equal(b.delivered.length, 1)
  assert.equal((await a._cdnStore.list(recipientKey('PK-B'), null)).length, 0)
  assert.deepEqual(a.errors.concat(b.errors).filter((e) => e.type === 'cdn'), [])
})

test('lo recibido en bytes (sobre binario) también, en base64 dentro del item', async () => {
  const { ana, a, b } = await twoApps()
  b.online = false
  const wire = pack({ bv: BIN_SEALED, k: await v2([a.encPub, b.encPub], 'bin'), iv: new Uint8Array([1, 2, 3]), ct: new Uint8Array([4, 5, 6, 7]) })
  ana._sendRaw({ to_publickey: ['PK-A', 'PK-B'], message: wire, app: 'messenger' })
  await settle()
  b.online = true
  await b.cdnAsk()
  await settle()
  assert.equal(b.delivered.length, 1)
  assert.ok(b.delivered[0].payload instanceof Uint8Array)
  assert.deepEqual([...b.delivered[0].payload], [...wire])
  assert.equal(b.delivered[0].meta.fromPubkey, 'PK-ANA')
})

test('solo se guarda para el aparato de la cuenta que lo puede abrir', async () => {
  const { ana, a } = await twoApps()
  ana._sendByPubkeyRaw(['PK-A'], await v2([a.encPub], 'solo-para-A'), { app: 'messenger' })
  await settle()
  assert.equal((await a._cdnStore.list(recipientKey('PK-B'), null)).length, 0, 'B no está en el sobre')
})

test('lo que mandó el otro aparato de la cuenta no se le guarda a él mismo', async () => {
  const { a, b } = await twoApps()
  b._sendByPubkeyRaw(['PK-A'], await v2([a.encPub, b.encPub], 'de-B'), { app: 'messenger' })
  await settle()
  assert.equal((await a._cdnStore.list(recipientKey('PK-B'), null)).length, 0)
})

test('un item de quien no es de mi cuenta se rechaza', async () => {
  const { b } = await twoApps()
  b._handleFrame(JSON.stringify({ type: 'message', from: 'X', from_publickey: 'PK-EXTRAÑO', message: JSON.stringify({ t: CDN_TAG, op: 'item', from: 'PK-ANA', w: '{}' }) }))
  await settle()
  assert.equal(b.errors.at(-1)?.code, 'cdn-not-my-device')
  assert.equal(b.delivered.length, 0)
})

test('sealedFor y wrapKeyOf: el contrato del sobre v2 (vector de encKeyId de @dotrino/identity)', async () => {
  const k = '{"kty":"EC","crv":"P-256","x":"f83OJ3D2xF1Bg8vub9tLe1gHMzV76e8Tus9uPHvRVEU","y":"x_FEzRu9m36HLN_tue659LNpXW6pCyStikYjKIWI5a0"}'
  assert.equal(await wrapKeyOf(k), 'a0a232c2f194a535')
  assert.deepEqual([...sealedFor(JSON.stringify(await v2([k], 'x')))], ['a0a232c2f194a535'])
  assert.equal(sealedFor('{"v":1,"sealed":{"ct":"x","epk":{}}}'), null, 'el sobre viejo no dice para quién')
  assert.equal(sealedFor('no es json'), null)
})

// ── Por la escalera, y preguntar al descubrir (dueño, 2026-12-11) ──

test('lo del CDN que llega por un canal directo no sube a la app y se atiende', async () => {
  const { a, b } = await twoApps()
  b._tokenPubkeys.set('A', 'PK-A')
  const before = b.wire.length
  const offer = JSON.stringify({ t: CDN_TAG, op: 'offer', h: [] })
  b._deliverDirect('A', JSON.parse(offer), { raw: offer, via: 'webrtc' })
  await settle()
  assert.equal(b.delivered.length, 0, 'no llegó a la app')
  assert.ok(a.wire.slice(0).some((w) => typeof w === 'string' && w.includes('"op":"reply"')), 'contestó el reply')
  assert.equal(b.wire.length, before)
})

test('con un canal directo abierto, lo del CDN sale por él y no por el proxio', async () => {
  const { a, b } = await twoApps()
  const direct = []
  b._rtc = { isOpen: () => true, peers: new Map(), trySend: (_t, w) => { direct.push(w); return true } }
  b._tokenPubkeys.set('A', 'PK-A')
  b._tokensFor = (pk) => (pk === 'PK-A' ? ['A'] : [])
  const proxied = a.wire.length
  await b.cdnAsk(['PK-A'])
  await settle()
  assert.equal(direct.length, 1)
  assert.match(direct[0], /"op":"ask"/)
  assert.equal(a.wire.length, proxied, 'el proxio no lo llevó')
})

test('un aparato de la cuenta que aparece cerca recibe un ask en el acto, y una vez por minuto', async () => {
  const { a, b } = await twoApps()
  const asks = () => a.wire.filter((w) => typeof w === 'string' && w.includes('"op":"ask"')).length
  b._cdnAskFound('PK-A')
  b._cdnAskFound('PK-A')
  await settle()
  assert.equal(asks(), 1)
  b._cdnAskFound('PK-EXTRAÑO')
  await settle()
  assert.equal(asks(), 1, 'a quien no es de la cuenta no se le pregunta')
})

test('lo del CDN que llega EMPAQUETADO por el canal directo (así lo mandan las apps nativas) también se atiende', async () => {
  const { a, b } = await twoApps()
  b._tokenPubkeys.set('A', 'PK-A')
  b._deliverDirect('A', pack({ t: CDN_TAG, op: 'offer', h: [] }), { via: 'webrtc' })
  await settle()
  assert.equal(b.delivered.length, 0)
  assert.ok(a.wire.some((w) => typeof w === 'string' && w.includes('"op":"reply"')))
})
