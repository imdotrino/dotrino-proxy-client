/**
 * EL SUPERPAR (docs/nodo-dotrino.md, fase 1). A y B no tienen canal directo entre sí; los dos lo
 * tienen con N. Lo pequeño que A sella para B va por N, firmado por A, y no por el proxio. Si N
 * no puede, va por el proxio. B solo cree el marco si la firma es de quien dice.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { WebSocketProxyClient } from '../src/client.js'
import { canonicalStringify } from '../src/canonical.js'
import { makeRelay, checkRelay, RELAY_TAG } from '../src/superpeer.js'
import { verifyData } from '../src/signature.js'

async function keys () {
  const kp = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify'])
  const j = await crypto.subtle.exportKey('jwk', kp.publicKey)
  const pub = JSON.stringify({ kty: j.kty, crv: j.crv, x: j.x, y: j.y })
  const sign = async (/** @type {any} */ d) => {
    const s = new Uint8Array(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, kp.privateKey, new TextEncoder().encode(canonicalStringify(d))))
    let b = ''; for (const x of s) b += String.fromCharCode(x); return btoa(b)
  }
  return { pub, sign }
}

/** Tres clientes: canales directos A–N y N–B (por token), y un proxio de mentira. */
async function mesh ({ superpeer = true, nHasB = true } = {}) {
  const ids = { A: await keys(), N: await keys(), B: await keys() }
  /** @type {Record<string, any>} */
  const C = {}
  const links = { A: ['N'], N: nHasB ? ['A', 'B'] : ['A'], B: nHasB ? ['N'] : [] }
  const viaProxy = []
  const got = []
  for (const name of ['A', 'N', 'B']) {
    const c = new WebSocketProxyClient({ url: 'ws://x', enableWebRTC: true, autoReconnect: false, superpeer: name === 'N' && superpeer, superpeers: name === 'N' ? [] : [ids.N.pub] })
    c._sendRaw = (env) => viaProxy.push({ from: name, env })
    c._proxyOpen = () => true
    c._identifyArgs = { publickey: ids[name].pub, sign: ids[name].sign }
    c._seal = async (p) => ({ sealedFor: 'x', p })
    c.encPubOf = async () => 'enc'
    c._deliver = (from, env, meta) => got.push({ at: name, from, env, meta })
    c._rtc = {
      isOpen: (t) => links[name].includes(t.slice(4)),
      trySend: (t, w) => { const peer = t.slice(4); if (!links[name].includes(peer)) return false; queueMicrotask(() => C[peer]._deliverDirect('tok-' + name, JSON.parse(w), {})); return true },
      connect: async () => {}, peers: new Map(), closeAll () {}
    }
    c._prepareWebRTC = async () => {}
    C[name] = c
  }
  // Cada uno sabe de quién es cada token (el saludo).
  for (const name of ['A', 'N', 'B']) for (const other of ['A', 'N', 'B']) if (other !== name) C[name]._onHello('tok-' + other, { publickey: ids[other].pub, speaks: [], app: 'gridgame' })
  return { C, ids, viaProxy, got }
}

test('A → B por el superpar N, firmado por A; nada por el proxio', async () => {
  const { C, ids, viaProxy, got } = await mesh()
  await C.A.sendSealed([ids.B.pub], { hola: 'B' }, { peerEncPub: 'enc' })
  await new Promise((r) => setTimeout(r, 20))
  assert.equal(viaProxy.filter((x) => x.env.to_publickey).length, 0, 'no fue por el proxio')
  const atB = got.filter((g) => g.at === 'B')
  assert.equal(atB.length, 1)
  assert.equal(atB[0].meta.via, 'superpeer')
  assert.equal(atB[0].meta.fromPubkey, ids.A.pub, 'B sabe que es de A')
})

test('si N no tiene canal con B, contesta que no y va por el proxio', async () => {
  const { C, ids, viaProxy, got } = await mesh({ nHasB: false })
  const failed = []
  C.A.on('transport_step_failed', (e) => failed.push(e))
  await C.A.sendSealed([ids.B.pub], { hola: 'B' }, { peerEncPub: 'enc' })
  assert.equal(viaProxy.filter((x) => x.env.to_publickey).length, 1, 'fue por el proxio')
  assert.equal(failed[0]?.code, 'no-channel-to-recipient')
  assert.equal(got.length, 0)
})

test('un aparato que no es superpar no reenvía', async () => {
  const { C, ids, viaProxy } = await mesh({ superpeer: false })
  await C.A.sendSealed([ids.B.pub], { hola: 'B' }, { peerEncPub: 'enc' })
  assert.equal(viaProxy.filter((x) => x.env.to_publickey).length, 1)
})

test('B no cree un marco con la firma de otro, tocado o viejo', async () => {
  const A = await keys(); const B = await keys(); const X = await keys()
  const f = await makeRelay({ id: 'r1', to: B.pub, from: A.pub, env: { s: 1 }, sign: A.sign })
  const v = { me: B.pub, verify: verifyData }
  assert.deepEqual(await checkRelay(f, v), { ok: true })
  assert.equal((await checkRelay({ ...f, env: { s: 2 } }, v)).reason, 'bad-signature', 'sobre cambiado')
  assert.equal((await checkRelay({ ...f, from: X.pub }, v)).reason, 'bad-signature', 'dice ser otro')
  assert.equal((await checkRelay(f, { ...v, me: X.pub })).reason, 'not-for-me')
  assert.equal((await checkRelay(f, { ...v, now: Date.now() + 10 * 60 * 1000 })).reason, 'stale')
  assert.equal(f.t, RELAY_TAG)
})

test('la escalera: superpar solo para lo pequeño por llave, sin canal directo', async () => {
  const { decideRoute } = await import('../src/route.decision.js')
  const base = { addressing: 'pubkey', size: 'direct-part', localAvailable: false, proxyConnected: true, rtcAvailable: true, bleAvailable: false, turnConfigured: false, mailbox: false, channel: 'none', peerOnline: false, directArrives: false, superpeer: true }
  assert.equal(decideRoute(base).route, 'superpeer')
  assert.equal(decideRoute({ ...base, superpeer: false }).route, 'proxy')
  assert.equal(decideRoute({ ...base, size: 'proxy-part' }).route, 'proxy', 'lo de más de una parte directa no')
  assert.equal(decideRoute({ ...base, addressing: 'token', peerOnline: true }).route, 'proxy', 'por token no')
  assert.equal(decideRoute({ ...base, channel: 'rtc-direct', peerOnline: true }).route, 'rtc-direct', 'con canal directo, directo')
})

test('un nodo que dice «pasado» y lo tira: sin recibo de B, va por el proxio y el nodo se castiga', async () => {
  const { C, ids, viaProxy } = await mesh()
  // N tira lo que tendría que pasar a B y le contesta a A un «ok» sin firma.
  C.N._onRelay = async (from, _pk, f) => { C.N._tryDirect(from, JSON.stringify({ t: '__dotrino_relay_ack', id: f.id, ok: true })) }
  const t0 = Date.now()
  await C.A.sendSealed([ids.B.pub], { hola: 'B' }, { peerEncPub: 'enc' })
  assert.equal(viaProxy.filter((x) => x.env.to_publickey).length, 1, 'fue por el proxio')
  assert.ok(Date.now() - t0 >= 2000, 'esperó el recibo')
  assert.ok((C.A._nodePenalty.get(ids.N.pub) || 0) > Date.now(), 'el nodo queda castigado')
})

test('los nodos se encuentran solos en el canal público, hasta dos y sin los castigados', async () => {
  const { WebSocketProxyClient: W } = await import('../src/client.js')
  const me = await keys(); const n1 = await keys(); const n2 = await keys(); const n3 = await keys()
  const c = new W({ url: 'ws://x', autoReconnect: false })
  assert.equal(c._findNodes, true, 'por defecto busca')
  c._proxyOpen = () => true
  c._identifyArgs = { publickey: me.pub, sign: me.sign }
  Object.defineProperty(c, 'myPublickey', { get: () => me.pub })
  const asked = []
  c.listChannel = async (ch) => { asked.push(ch); return ['t1', 't2', 't3'] }
  const greeted = new Set()
  c.helloTo = (ts) => { for (const t of [ts].flat()) { const k = { t1: n1, t2: n2, t3: n3 }[t]; if (k && !greeted.has(t) && greeted.add(t)) c._onHello(t, { publickey: k.pub, speaks: [], app: 'dotrino-node' }) } }
  c._nodePenalty.set(n1.pub, Date.now() + 60_000)
  await c._findNodesNow()
  assert.deepEqual(asked, ['dotrino-nodes'])
  assert.deepEqual(c._nodeCandidates, [n2.pub, n3.pub], 'candidatos, sin el castigado')
  assert.equal(c._superpeers.size, 0, 'ninguno se usa sin firma de una cuenta')
  // Una firma que no vale: el nodo queda castigado y no se usa.
  await c._onNodeClaim(n2.pub, { body: { aud: 'dotrino-node', node: n3.pub }, signature: 'x', publickey: 'y', chain: [] })
  assert.equal(c._superpeers.size, 0)
  assert.ok((c._nodePenalty.get(n2.pub) || 0) > Date.now())
  c.close()
  assert.equal(new W({ url: 'ws://x', autoReconnect: false, superpeers: [] })._findNodes, false, 'lista a mano: no busca')
})

test('«este nodo es mío»: vale si lo firma una cuenta y es para ESE nodo', async () => {
  const { checkNodeClaim } = await import('../src/superpeer.js')
  const same = (a, b) => a === b
  const claim = { body: { aud: 'dotrino-node', node: 'N1', exp: Date.now() + 1000 }, signature: 's', publickey: 'p', chain: [{}] }
  const yes = async () => ({ ok: true, profileId: 'AB12' })
  const no = async () => ({ ok: false })
  assert.equal((await checkNodeClaim(claim, 'N1', { verifySignedFor: yes, same }))?.profileId, 'AB12')
  assert.equal(await checkNodeClaim(claim, 'N2', { verifySignedFor: yes, same }), null, 'firmado para otro nodo')
  assert.equal(await checkNodeClaim(claim, 'N1', { verifySignedFor: no, same }), null, 'firma que no vale')
  let seen = null
  await checkNodeClaim(claim, 'N1', { verifySignedFor: async (a) => { seen = a; return { ok: true, profileId: 'x' } }, same })
  assert.equal(seen.audience, 'dotrino-node')
})

test('la misma llave con los campos en otro orden agrupa igual (partes por caminos distintos)', async () => {
  const { pubkeyKey } = await import('../src/signature.js')
  const a = JSON.stringify({ kty: 'EC', crv: 'P-256', x: 'X', y: 'Y' })
  const b = JSON.stringify({ crv: 'P-256', x: 'X', y: 'Y', kty: 'EC', ext: true })
  assert.equal(pubkeyKey(a), pubkeyKey(b))
  assert.notEqual(pubkeyKey(a), pubkeyKey(JSON.stringify({ kty: 'EC', crv: 'P-256', x: 'X', y: 'Z' })))
})

test('el nodo presenta su firma al proxio que sabe recibirla (node-claim), y no al que no', async () => {
  const { WebSocketProxyClient: W } = await import('../src/client.js')
  const claim = { body: { aud: 'dotrino-node', node: 'n' }, signature: 's', publickey: 'p', chain: [] }
  const c = new W({ url: 'ws://x', autoReconnect: false, superpeer: true, nodeClaim: claim })
  const sent = []
  c._request = async (frame, type) => { sent.push([frame, type]); return { type } }
  c.caps = ['channels']
  await c._presentNodeClaim()
  assert.equal(sent.length, 0, 'un proxio anterior a 1.17.0 no lo entiende: no se le pide')
  c.caps = ['channels', 'node-claim']
  await c._presentNodeClaim()
  assert.deepEqual(sent, [[{ type: 'node-claim', claim }, 'node-claim']])
  // Un rechazo se avisa con su código, no se calla.
  const errors = []
  c.on('error', (e) => errors.push(e))
  c._request = async () => { throw Object.assign(new Error('bad'), { code: 'bad-claim' }) }
  await c._presentNodeClaim()
  assert.equal(errors[0]?.code, 'bad-claim')
  // Una firma nueva vuelve a anunciarse en el próximo tic.
  c._nodesPublishedAs = 'tok'
  c.setNodeClaim(claim)
  assert.equal(c._nodesPublishedAs, null)
  c.close()
})
