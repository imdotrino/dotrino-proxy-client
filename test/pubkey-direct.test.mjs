/**
 * LO QUE VA POR PUBKEY TAMBIÉN TOMA EL CAMINO MÁS DIRECTO (smoke:messenger-ladder, 2026-12-09).
 *
 * La terminal le escribe al messenger por pubkey (`sendSealed`), y el messenger contesta igual.
 * Hasta 0.57 eso salía SIEMPRE por el proxio, aunque los dos tuvieran un canal directo abierto, y
 * nada lo subía de escalón: mientras solo hubiera texto, se hablaban por internet para siempre.
 *
 *   1. Con un canal directo abierto con el único token de esa llave para esa app, sale por él.
 *   2. Sin canal, sale por el proxio y se pide el canal por detrás (sin esperar).
 *   3. Si no se sabe de qué app es el token (saludo viejo), o hay dos, va por pubkey: el proxio
 *      se lo daría a otra conexión que aquí no se ve.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { WebSocketProxyClient } from '../src/client.js'

const PK = JSON.stringify({ kty: 'EC', crv: 'P-256', x: 'a', y: 'b' })

function client () {
  const c = new WebSocketProxyClient({ url: 'ws://x', enableWebRTC: true, autoReconnect: false })
  const viaProxy = []
  const viaDirect = []
  const attempts = []
  const opened = new Set()
  c._sendRaw = (env) => viaProxy.push(env)
  c._proxyOpen = () => true   // el proxio de mentira está «conectado»
  c._rtc = {
    trySend: (t, w) => { if (!opened.has(t)) return false; viaDirect.push(t); return true },
    isOpen: (t) => opened.has(t),
    connect: async (t) => { attempts.push(t) },
    peers: new Map(),
    closeAll () {}
  }
  c._prepareWebRTC = async () => {}
  // Sellar no es lo que se prueba aquí.
  c._sealerFor = async () => async (piece) => ({ sealed: piece })
  c.encPubOf = async () => 'enc'
  c._sendToTokenOrQueue = (t, env) => { if (!c._tryDirect(t, JSON.stringify(env))) viaProxy.push({ to: [t] }) }
  return { c, viaProxy, viaDirect, attempts, opened }
}
const hello = (c, token, app) => c._onHello(token, { publickey: PK, speaks: [], ...(app === undefined ? {} : { app }) })

test('con canal directo abierto, lo que va por pubkey sale por él', async () => {
  const { c, viaProxy, viaDirect, opened } = client()
  hello(c, 'tok-1', 'messenger')
  opened.add('tok-1')
  await c.sendSealed([PK], { type: 'DM', text: 'hola' }, { peerEncPub: 'enc', app: 'messenger' })
  assert.deepEqual(viaDirect, ['tok-1'])
  assert.equal(viaProxy.filter((e) => e.to_publickey).length, 0, 'nada por pubkey')
})

test('sin canal, sale por el proxio y pide el canal por detrás', async () => {
  const { c, viaProxy, attempts } = client()
  hello(c, 'tok-1', 'messenger')
  await c.sendSealed([PK], { type: 'DM', text: 'hola' }, { peerEncPub: 'enc', app: 'messenger' })
  assert.equal(viaProxy.filter((e) => e.to_publickey).length, 1, 'salió por pubkey, sin esperar')
  await new Promise((r) => setImmediate(r))
  await new Promise((r) => setImmediate(r))
  assert.deepEqual(attempts, ['tok-1'], 'y se pidió el canal directo')
})

test('un token de otra app, de app desconocida, o dos tokens: por pubkey', async () => {
  for (const setup of [
    (c, o) => { hello(c, 'tok-1', 'chat'); o.add('tok-1') },
    (c, o) => { hello(c, 'tok-1'); o.add('tok-1') },
    (c, o) => { hello(c, 'tok-1', 'messenger'); hello(c, 'tok-2', 'messenger'); o.add('tok-1') }
  ]) {
    const { c, viaProxy, viaDirect, opened } = client()
    setup(c, opened)
    await c.sendSealed([PK], { type: 'DM', text: 'hola' }, { peerEncPub: 'enc', app: 'messenger' })
    assert.deepEqual(viaDirect, [])
    assert.equal(viaProxy.filter((e) => e.to_publickey).length, 1)
  }
})

test('un token sin app (todas las de su llave) vale para cualquier app', async () => {
  const { c, viaDirect, opened } = client()
  hello(c, 'tok-1', null)
  opened.add('tok-1')
  await c.sendSealed([PK], { type: 'DM', text: 'hola' }, { peerEncPub: 'enc', app: 'messenger' })
  assert.deepEqual(viaDirect, ['tok-1'])
})

test('a un token que no dijo su app se le pregunta una vez, y se sube de escalón hacia él', async () => {
  const { c, viaProxy, attempts } = client()
  c.myPublickey = 'PK-MIA'
  // Lo conocido por `from_publickey` de un mensaje del proxio: la llave sin la app.
  c._tokenPubkeys.set('tok-1', PK)
  c._proxySendOne = (t, p) => viaProxy.push({ to: [t], hello: p })
  await c.sendSealed([PK], { type: 'DM', text: 'a' }, { peerEncPub: 'enc', app: 'messenger' })
  await c.sendSealed([PK], { type: 'DM', text: 'b' }, { peerEncPub: 'enc', app: 'messenger' })
  const asks = viaProxy.filter((e) => e.hello?.ask)
  assert.equal(asks.length, 1, 'una sola pregunta')
  await new Promise((r) => setImmediate(r)); await new Promise((r) => setImmediate(r))
  assert.deepEqual(attempts, ['tok-1'])
})

test('el saludo dice de qué app es esta conexión', () => {
  const c = new WebSocketProxyClient({ url: 'ws://x', app: 'messenger', autoReconnect: false })
  const sent = []
  c.myPublickey = PK
  c._proxySendOne = (t, p) => sent.push(p)
  c.helloTo('tok-9')
  assert.equal(sent[0].app, 'messenger')
})

test('routeToPubkey: el mejor camino de los tokens de esa llave, y proxy si no se conoce ninguno', async () => {
  const { c, opened } = client()
  c._connected = true
  assert.equal(await c.routeToPubkey(PK), 'proxy')
  hello(c, 'tok-1', 'messenger')
  hello(c, 'tok-2', 'chat')
  opened.add('tok-2')
  c._rtc.probeRoute = async () => 'direct'
  c._rtc.peers.set('tok-2', {})
  assert.equal(await c.routeToPubkey(PK), 'direct')
})
