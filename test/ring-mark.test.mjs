// LA MARCA DEL TIMBRE: su formato contra el vector del contrato, y por qué caminos sale (o se calla).
import './_env.mjs'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'

process.env.DOTRINO_IDENTITY_SOCKET = '/nonexistent'

const { WebSocketProxyClient, setSealingPrimitives, identitySealing, makeEncKeypair, PROXY_PART_CHARS } = await import('../src/index.js')
const content = await import('@dotrino/identity/content')
setSealingPrimitives(content)
const { openWithKeys } = await import('../src/records.js')

const { subtle } = globalThis.crypto
const EC = { name: 'ECDH', namedCurve: 'P-256' }
const b64 = (u) => Buffer.from(u).toString('base64')
const un = (s) => new Uint8Array(Buffer.from(s, 'base64'))
const jwkOf = (j) => JSON.stringify({ kty: 'EC', crv: 'P-256', x: j.x, y: j.y })

/** La identidad v2 (`vault/e2e.js`), que la versión instalada para pruebas todavía no exporta. */
function identityOf ({ privateKey, encPub }, extra = {}) {
  const keyId = async (pub) => { const { crv, kty, x, y } = JSON.parse(pub); return Buffer.from(await subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify({ crv, kty, x, y })))).toString('hex').slice(0, 16) }
  const agree = async (pub) => subtle.importKey('raw', await subtle.deriveBits({ name: 'ECDH', public: await subtle.importKey('jwk', JSON.parse(pub), EC, true, []) }, privateKey, 256), 'AES-GCM', false, ['encrypt', 'decrypt'])
  const enc = async (key, bytes) => { const iv = globalThis.crypto.getRandomValues(new Uint8Array(12)); return { iv: b64(iv), ct: b64(await subtle.encrypt({ name: 'AES-GCM', iv }, key, bytes)) } }
  const dec = (key, o) => subtle.decrypt({ name: 'AES-GCM', iv: un(o.iv) }, key, un(o.ct))
  return {
    encryptionPubkey: async () => encPub,
    async encrypt (recipients, text) {
      const raw = globalThis.crypto.getRandomValues(new Uint8Array(32))
      const body = await enc(await subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt']), new TextEncoder().encode(text))
      const wrap = {}
      for (const r of recipients) wrap[await keyId(r.encryptionPubkey)] = await enc(await agree(r.encryptionPubkey), raw)
      return { v: 2, ...body, wrap }
    },
    async decrypt (from, env) {
      const mine = env.wrap[await keyId(encPub)]
      if (!mine) throw new Error('not for me')
      const raw = await dec(await agree(from), mine)
      return new TextDecoder().decode(await dec(await subtle.importKey('raw', raw, 'AES-GCM', false, ['decrypt']), env))
    },
    openSealedValue: openWithKeys([privateKey]),
    ...extra,
  }
}

const DM = { type: 'DM', mid: 'm-secreto', text: 'hola', chat: { id: 'wa:593' } }
const ACK = { type: 'DM_ACK', id: 'm-1' }
const ringMark = (p) => p.type === 'DM' ? { k: 'msg', m: p.mid, c: p.chat?.id || '' } : p.type === 'REQ' ? { k: 'req' } : { k: 'none' }

async function client (opts = {}) {
  const keys = await makeEncKeypair()
  const { identity = identityOf(keys), ...rest } = opts
  const c = new WebSocketProxyClient({ url: 'wss://x', enableWebRTC: false, requireSealed: true, autoReconnect: false, app: 'messenger', sealing: identitySealing(identity, { app: 'messenger' }), ringMark, ...rest })
  c.sent = []
  c._sendRaw = (frame) => { c.sent.push(frame) }
  c.ws = { readyState: 1 }
  c.token = 'MIO'
  c.myPublickey = 'PK-MIA'
  c.keys = keys
  return c
}
const tick = async (until) => { for (let i = 0; i < 200 && !until(); i++) await new Promise((r) => setTimeout(r, 5)) }
const to = (peer, extra = {}) => ({ peerEncPub: peer.keys.encPub, app: 'messenger', ...extra })

// Llaves de usar y tirar: es el mismo vector que prueban Kotlin y Swift en `dotrino-native`.
const vector = JSON.parse(readFileSync(new URL('./ring-mark.json', import.meta.url), 'utf8'))

test('el vector del contrato se abre, y el falsificado no', async () => {
  const privateKey = await subtle.importKey('jwk', vector.recipient, EC, true, ['deriveBits'])
  const c = await client({ identity: identityOf({ privateKey, encPub: jwkOf(vector.recipient) }) })
  const { mark, from } = await c.openRing(vector.sealed)
  assert.deepEqual(mark, vector.mark)
  assert.equal(from, jwkOf(vector.sender))
  await assert.rejects(c.openRing(vector.forged))
  await assert.rejects(c.openRing('x'.repeat(3000)), { code: 'bad-ring-mark' })
  await assert.rejects((await client()).openRing(vector.sealed), 'no es para esta llave')
})

test('el vector abre también con la llave del cliente, si la identidad no abre valores sellados', async () => {
  const privateKey = await subtle.importKey('jwk', vector.recipient, EC, true, ['deriveBits'])
  const c = await client({ identity: identityOf({ privateKey, encPub: jwkOf(vector.recipient) }, { openSealedValue: undefined }), myEncPrivateKey: privateKey })
  assert.equal((await c.openRing(vector.sealed)).mark.m, 'm-42')
})

test('un DM lleva su marca: 1370 caracteres siempre, nada legible, y dos envíos no se parecen', async () => {
  const a = await client(); const b = await client()
  await a.sendSealed('PK-B', DM, to(b)); await a.sendSealed('PK-B', DM, to(b))
  await a.sendSealed('PK-B', { type: 'REQ' }, to(b))
  await a.sendSealed('PK-B', { type: 'DM', mid: 'x'.repeat(64), chat: { id: '"'.repeat(64) } }, to(b))
  const texts = a.sent.map((f) => JSON.stringify(f.ring))
  assert.deepEqual(texts.map((t) => t.length), [1370, 1370, 1370, 1370])
  assert.ok(a.sent.every((f) => !f.quiet && f.app === 'messenger'))
  for (const s of ['m-secreto', 'wa:593', 'msg', JSON.parse(a.keys.encPub).x, JSON.parse(b.keys.encPub).x]) assert.ok(!texts[0].includes(s), s)
  const [r1, r2] = a.sent.map((f) => f.ring)
  for (const k of ['epk', 'iv', 'ct']) assert.notEqual(r1.wrap[k], r2.wrap[k])
  for (const k of ['iv', 'ct']) assert.notEqual(r1.envelope[k], r2.envelope[k])
  const { mark, from } = await b.openRing(texts[0])
  assert.deepEqual([mark.k, mark.m, mark.c], ['msg', 'm-secreto', 'wa:593'])
  assert.equal(from, a.keys.encPub)
})

test('una llave con `ext` y `key_ops` no cambia el tamaño', async () => {
  const keys = await makeEncKeypair()
  const dirty = JSON.stringify({ key_ops: [], ext: true, ...JSON.parse(keys.encPub) })
  const a = await client({ identity: identityOf({ ...keys, encPub: dirty }) }); const b = await client()
  await a.sendSealed('PK-B', DM, to(b))
  assert.equal(JSON.stringify(a.sent[0].ring).length, 1370)
  assert.equal((await b.openRing(JSON.stringify(a.sent[0].ring))).from, keys.encPub)
})

test('lo que es `none` va callado y sin marca; sin gancho, todo como antes', async () => {
  const a = await client(); const b = await client()
  await a.sendSealed('PK-B', ACK, to(b))
  assert.deepEqual([a.sent[0].quiet, a.sent[0].ring], [true, undefined])
  await a.sendSealed('PK-B', DM, to(b, { quiet: true }))
  assert.deepEqual([a.sent[1].quiet, a.sent[1].ring], [true, undefined], 'quien pide silencio manda')
  const old = await client({ ringMark: null })
  for (const p of [DM, ACK]) await old.sendSealed('PK-B', p, to(b))
  assert.ok(old.sent.every((f) => !('quiet' in f) && !('ring' in f)))
})

test('token muerto: el acuse sigue callado, el DM lleva su marca, y sin gancho timbra como antes', async () => {
  const b = await client()
  const dead = async (c, payload, opts = {}) => {
    c.sent.length = 0
    await c.sendSealedTo('VIEJO', payload, { peerPubkey: 'PK-B', peerEncPub: b.keys.encPub, ...opts })
    assert.ok(!('ring' in c.sent[0]), 'por token no timbra: la marca no se hace')
    c._handleFrame(JSON.stringify({ type: 'message_sent', id: c.sent[0].id, failed: ['VIEJO'] }))
    await tick(() => c.sent.length > 1)
    assert.equal(c.sent[1].message, c.sent[0].message)
    return c.sent[1]
  }
  const a = await client()
  assert.equal((await dead(a, ACK)).quiet, true)
  const dm = await dead(a, DM, { app: 'messenger' })
  assert.deepEqual([dm.quiet, dm.app], [undefined, 'messenger'])
  assert.equal((await b.openRing(JSON.stringify(dm.ring))).mark.m, 'm-secreto')
  const old = await client({ ringMark: null })
  assert.equal((await dead(old, ACK, { quiet: true })).quiet, true, 'el `quiet` pedido no se pierde')
  assert.ok(!('quiet' in await dead(old, ACK)))
})

test('un mensaje en partes: todas llevan la marca del mensaje entero', async () => {
  const a = await client(); const b = await client()
  a.locate = async () => null
  await a.sendSealed('PK-B', { ...DM, text: 'x'.repeat(PROXY_PART_CHARS * 2) }, to(b))
  assert.ok(a.sent.length > 1)
  for (const f of a.sent) assert.equal((await b.openRing(JSON.stringify(f.ring))).mark.m, 'm-secreto')
})

test('por el buzón, el aviso lleva la marca del mensaje y no la suya', async () => {
  const b = await client()
  const a = await client({ transport: { mailbox: async () => ({ put: 'https://s3.x/put', get: 'https://s3.x/get', expires: Date.now() + 1e6 }) }, fetch: async () => new Response('', { status: 200 }) })
  a.locate = async () => null
  await a.sendSealed('PK-B', { ...DM, text: 'x'.repeat(PROXY_PART_CHARS * 2) }, to(b))
  assert.equal(a.sent.length, 1)
  assert.ok(!a.sent[0].quiet)
  assert.equal((await b.openRing(JSON.stringify(a.sent[0].ring))).mark.m, 'm-secreto')
})

test('si la marca no se puede sellar, el mensaje sale igual sin ella y se escribe en el registro', async (t) => {
  const warns = []
  t.mock.method(console, 'warn', (...x) => warns.push(x.join(' ')))
  const b = await client()
  const a = await client({ ringMark: () => ({ k: 'msg', m: 'con espacios' }) })
  await a.sendSealed('PK-B', DM, to(b))
  a.ringMark = () => { throw new Error('boom') }
  await a.sendSealed('PK-B', DM, to(b))
  assert.equal(a.sent.length, 2)
  assert.ok(a.sent.every((f) => !('ring' in f) && !('quiet' in f)))
  assert.equal(warns.filter((w) => w.includes('ring mark not sealed')).length, 2)
})

test('lo que el transporte se dice a sí mismo no timbra', async () => {
  const a = await client({ ringMark: null }); const b = await client()
  a._encPubs.set('PK-B', b.keys.encPub)
  await a._nackMailbox('T-B', { id: 'big', rid: 'r1', via: 'mailbox' }, { fromPubkey: 'PK-B' }, new Error('x'))
  assert.ok(a.sent[0])
  a._handleFrame(JSON.stringify({ type: 'message_sent', id: a.sent[0].id, failed: ['T-B'] }))
  assert.equal(a.sent[1].quiet, true)
})

// ---------- el service worker ----------

/** El SW con unas ventanas. `answer`: lo que contesta la app por el puerto (undefined = no contesta). */
function worker (wins) {
  const handlers = {}; const shown = []
  const self = { addEventListener: (k, f) => { handlers[k] = f }, clients: { matchAll: async () => wins }, registration: { showNotification: async (title, o) => { shown.push({ title, ...o }) } } }
  vm.runInNewContext(readFileSync(new URL('../sw/dotrino-push-sw.js', import.meta.url), 'utf8'), {
    self, console, Response, MessageChannel, encodeURIComponent, setTimeout: (f) => setTimeout(f, 50),
    caches: { open: async () => ({ put: async () => {}, match: async () => undefined }) },
  })
  return { shown, ring: async (payload) => { let p; handlers.push({ data: { json: () => payload }, waitUntil: (x) => { p = x } }); await p } }
}
const win = (visibilityState, answer) => { const got = []; return { got, visibilityState, postMessage: (m, ports) => { got.push({ m, ports }); if (ports && answer !== undefined) ports[0].postMessage(answer) } } }
const RING = { type: 'ring', account: 'p1', sealed: '{"wrap":{},"envelope":{}}' }

test('SW: sin ventana, el aviso genérico, y la marca no se copia a ningún sitio', async () => {
  const w = worker([])
  await w.ring(RING)
  assert.deepEqual([w.shown.length, w.shown[0].body, w.shown[0].tag], [1, 'Tienes mensajes nuevos', 'cc-ring-p1'])
  assert.ok(!JSON.stringify(w.shown).includes('envelope'))
})

test('SW: una ventana escondida abre la marca y dice qué enseñar, o que nada', async () => {
  const named = worker([win('hidden', { show: { title: 'Ana', body: 'Te escribió', tag: 'chat-ana' } })])
  await named.ring(RING)
  assert.deepEqual([named.shown[0].title, named.shown[0].body, named.shown[0].tag, named.shown[0].data.account], ['Ana', 'Te escribió', 'chat-ana', 'p1'])
  const mute = worker([win('hidden', { show: null })])
  await mute.ring(RING)
  assert.equal(mute.shown.length, 0)
})

test('SW: una app de antes, que no contesta, deja el aviso genérico; una visible no enseña nada', async () => {
  const old = win('hidden'); const w = worker([old])
  await w.ring(RING)
  assert.equal(w.shown[0].body, 'Tienes mensajes nuevos')
  assert.equal(old.got[0].m.type, 'cc-push-ring', 'le llega el mensaje de siempre')
  old.got[0].ports[0].close()
  const seen = win('visible'); const v = worker([seen])
  await v.ring(RING)
  assert.deepEqual([v.shown.length, seen.got.length, seen.got[0].ports], [0, 1, undefined])
  const plain = win('hidden'); const p = worker([plain])
  await p.ring({ type: 'ring' })
  assert.deepEqual([p.shown.length, plain.got[0].ports], [1, undefined], 'sin marca, como siempre')
})
