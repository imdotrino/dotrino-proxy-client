/**
 * EL SOCKET LOCAL (docs/socket-local.md): escalón 1 de la escalera, la otra punta en ESTA máquina.
 *
 *   1. Dos clientes en la misma máquina se hablan por el socket SIN PROXIO: lo sellado llega
 *      abierto, en los dos sentidos, con texto y con bytes.
 *   2. Alcanzar el socket no autoriza nada: quien escucha con el nombre de otra llave no pasa
 *      el saludo (no puede firmar como ella).
 *   3. La carpeta tiene que ser solo del usuario; abierta a otros, no se escucha.
 *   4. Un socket que dejó un proceso muerto se reemplaza; uno vivo no se pisa.
 *   5. La escalera dice «socket local» antes que cualquier otro canal.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { WebSocketProxyClient, makeEncKeypair } from '../src/index.js'
import { canonicalStringify } from '../src/canonical.js'
import { openLocalNode } from '../src/local/node.js'
import { LocalManager, localId } from '../src/local/manager.js'
import { verifyData, samePubkey } from '../src/signature.js'
import { bestChannel, decideRoute } from '../src/route.decision.js'

/** Una identidad de prueba: su JWK público y su `sign`. */
async function identity () {
  const kp = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify'])
  const jwk = await crypto.subtle.exportKey('jwk', kp.publicKey)
  const publickey = JSON.stringify({ kty: jwk.kty, crv: jwk.crv, x: jwk.x, y: jwk.y })
  const sign = async (data) => {
    const sig = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, kp.privateKey, new TextEncoder().encode(canonicalStringify(data)))
    return Buffer.from(sig).toString('base64')
  }
  return { publickey, sign }
}

function tmpDir () {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'dl-'))
  fs.chmodSync(d, 0o700)
  return d
}

async function client (dir) {
  const me = await identity()
  const enc = await makeEncKeypair()
  const c = new WebSocketProxyClient({ url: 'ws://127.0.0.1:1', autoReconnect: false, local: openLocalNode({ dir }), myEncPub: enc.encPub, myEncPrivateKey: enc.privateKey })
  await c.startLocal(me)
  /** @type {any[]} */
  const got = []
  c.on('message', (from, payload, meta) => got.push({ from, payload, meta }))
  return { c, me, got }
}

const until = async (fn, ms = 2000) => {
  const end = Date.now() + ms
  while (Date.now() < end) { if (fn()) return; await new Promise((r) => setTimeout(r, 10)) }
  throw new Error('timed out')
}

test('dos clientes de la misma máquina se hablan sellado por el socket, sin proxio', { skip: process.platform === 'win32' }, async () => {
  const dir = tmpDir()
  const a = await client(dir)
  const b = await client(dir)
  try {
    await a.c.sendSealed(b.me.publickey, { type: 'DM', text: 'hola' })
    await until(() => b.got.length === 1)
    assert.deepEqual(b.got[0].payload, { type: 'DM', text: 'hola' })
    assert.equal(b.got[0].meta.via, 'socket')
    assert.equal(b.got[0].meta.sealed, true)
    // Y de vuelta, por el mismo canal y con bytes.
    await b.c.sendSealedTo(b.got[0].from, { type: 'FILE', bytes: new Uint8Array([1, 2, 3]) })
    await until(() => a.got.length === 1)
    assert.deepEqual(Array.from(a.got[0].payload.bytes), [1, 2, 3])
    assert.equal(await a.c.routeToPubkey(b.me.publickey), 'offline', 'sin proxio routeToPubkey dice offline; el canal local sigue')
  } finally { a.c.close(); b.c.close() }
})

test('quien escucha con el nombre de otra llave no pasa el saludo', { skip: process.platform === 'win32' }, async () => {
  const dir = tmpDir()
  const victim = await identity()
  const thief = await identity()
  const adapter = openLocalNode({ dir })
  /** @param {{ publickey: string, sign: any }} me */
  const manager = (me) => new LocalManager({
    self: () => ({ publickey: me.publickey, sign: me.sign, hello: async () => ({ publickey: me.publickey, token: null }) }),
    verify: verifyData, samePubkey, onPeer: () => {}, deliverMessage: () => {}, emit: () => {},
  })
  // El ladrón escucha en el socket que lleva el nombre de la víctima.
  const fake = manager(thief)
  const id = await localId(victim.publickey)
  const server = await adapter.listen(id, (conn) => fake._serve(conn).catch(() => conn.close()))
  fake.adapter = adapter
  const caller = manager(await identity())
  const fails = []
  caller.o.emit = (ev, ...args) => { if (ev === 'local_fail') fails.push(args[1]) }
  await caller.start(adapter)
  try {
    assert.equal(await caller.open(victim.publickey), null)
    assert.match(String(fails[0]?.message), /did not answer as that key/)
  } finally { server.close(); await caller.stop() }
})

test('una carpeta abierta a otros usuarios no se usa', { skip: process.platform === 'win32' }, async () => {
  const dir = tmpDir()
  fs.chmodSync(dir, 0o755)
  const me = await identity()
  const c = new WebSocketProxyClient({ url: 'ws://127.0.0.1:1', autoReconnect: false, local: openLocalNode({ dir }) })
  c.on('error', () => {})
  await assert.rejects(c.startLocal(me), /open to other users/)
  c.close()
})

test('un socket muerto se reemplaza y uno vivo no se pisa', { skip: process.platform === 'win32' }, async () => {
  const dir = tmpDir()
  const adapter = openLocalNode({ dir })
  const file = path.join(dir, 'abc.sock')
  // Uno que dejó un proceso muerto: el archivo está, nadie contesta (lo mata SIGKILL, sin limpiar).
  const child = spawn(process.execPath, ['-e', `require('net').createServer().listen(${JSON.stringify(file)}, () => console.log('up'))`])
  await new Promise((r) => child.stdout.once('data', r))
  child.kill('SIGKILL')
  await new Promise((r) => child.once('exit', r))
  assert.equal(fs.existsSync(file), true, 'el socket muerto sigue en el disco')
  const one = await adapter.listen('abc', () => {})
  assert.equal(adapter.exists('abc'), true)
  await assert.rejects(adapter.listen('abc', () => {}), /already listens/)
  one.close()
  await until(() => !fs.existsSync(file))
})

test('la escalera prefiere el socket local a cualquier otro canal abierto', () => {
  assert.equal(bestChannel({ socket: true, rtcChannel: 'direct', ble: true }), 'socket')
  assert.equal(bestChannel({ socket: false, rtcChannel: 'direct', ble: true }), 'rtc-direct')
})

test('con un canal abierto, lo grande por llave sale por él aunque el proxio esté caído', () => {
  const s = { channel: 'socket', size: 'bigger', addressing: 'pubkey', proxyConnected: false, peerOnline: true, directArrives: false, mailbox: false, localAvailable: true, rtcAvailable: true, bleAvailable: false, turnConfigured: false }
  const r = decideRoute(/** @type {any} */ (s))
  assert.equal(r.error, 'none')
  assert.equal(r.route, 'socket')
  // Sin canal abierto sí hace falta el proxio para saber dónde está.
  assert.equal(decideRoute(/** @type {any} */ ({ ...s, channel: 'none' })).error, 'NOT_CONNECTED')
})

test('la llave de cifrado de quien está en esta máquina sale de su saludo, sin proxio', { skip: process.platform === 'win32' }, async () => {
  const dir = tmpDir()
  const a = await client(dir)
  const b = await client(dir)
  try {
    const enc = await a.c.encPubOf(b.me.publickey)
    assert.equal(typeof enc, 'string')
    assert.equal(enc, b.c.myEncPub)
  } finally { a.c.close(); b.c.close() }
})

test('isLocal dice si esa llave está en esta máquina', { skip: process.platform === 'win32' }, async () => {
  const dir = tmpDir()
  const a = await client(dir)
  const b = await client(dir)
  const far = await identity()
  try {
    assert.equal(await a.c.isLocal(b.me.publickey), true)
    assert.equal(await a.c.isLocal(far.publickey), false)
  } finally { a.c.close(); b.c.close() }
})

test('un canal que termina de abrirse después de stop() no queda registrado', { skip: process.platform === 'win32' }, async () => {
  const dir = tmpDir()
  const adapter = openLocalNode({ dir })
  /** @param {{ publickey: string, sign: any }} me @param {any[]} got */
  const manager = (me, got) => new LocalManager({
    self: () => ({ publickey: me.publickey, sign: me.sign, hello: async () => ({ publickey: me.publickey, token: null }) }),
    verify: verifyData, samePubkey, onPeer: () => {}, deliverMessage: (t, m) => got.push(m), emit: () => {},
  })
  // A tarda en firmar su saludo: lo paramos mientras B espera que conteste.
  const a = await identity()
  /** @type {() => void} */
  let release = () => {}
  const held = new Promise((resolve) => { release = () => resolve(undefined) })
  const slowA = { publickey: a.publickey, sign: async (/** @type {any} */ d) => { await held; return a.sign(d) } }
  const gotA = []
  const A = manager(slowA, gotA)
  const B = manager(await identity(), [])
  await A.start(adapter)
  await B.start(adapter)
  const opening = B.open(a.publickey)
  await until(() => A.handshaking.size === 1)
  await A.stop()
  release()
  assert.equal(await opening, null, 'B no se queda con un canal hacia un gestor parado')
  assert.equal(A.peers.size, 0)
  assert.equal(A.handshaking.size, 0)
  await B.stop()
})

test('escuchar y tener un canal abierto no mantienen vivo el proceso', { skip: process.platform === 'win32' }, async () => {
  const dir = tmpDir()
  const src = new URL('../src/', import.meta.url).href
  const code = `
    import { WebSocketProxyClient, makeEncKeypair } from '${src}index.js'
    import { openLocalNode } from '${src}local/node.js'
    import { canonicalStringify } from '${src}canonical.js'
    const mk = async () => {
      const kp = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify'])
      const jwk = await crypto.subtle.exportKey('jwk', kp.publicKey)
      const publickey = JSON.stringify({ kty: jwk.kty, crv: jwk.crv, x: jwk.x, y: jwk.y })
      const sign = async (d) => Buffer.from(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, kp.privateKey, new TextEncoder().encode(canonicalStringify(d)))).toString('base64')
      const enc = await makeEncKeypair()
      const c = new WebSocketProxyClient({ url: 'ws://127.0.0.1:1', autoReconnect: false, local: openLocalNode({ dir: ${JSON.stringify(dir)} }), myEncPub: enc.encPub, myEncPrivateKey: enc.privateKey })
      await c.startLocal({ publickey, sign })
      return { c, publickey }
    }
    const a = await mk(); const b = await mk()
    if (!(await a.c.isLocal(b.publickey))) throw new Error('no channel')
    console.log('open')
  `
  const child = spawn(process.execPath, ['--input-type=module', '-e', code], { stdio: ['ignore', 'pipe', 'inherit'] })
  let out = ''
  child.stdout.on('data', (d) => { out += d })
  const exit = await new Promise((resolve) => {
    const t = setTimeout(() => { child.kill('SIGKILL'); resolve('hung') }, 8000)
    child.on('exit', (c) => { clearTimeout(t); resolve(c) })
  })
  assert.equal(out.trim(), 'open')
  assert.equal(exit, 0, 'el proceso termina solo')
})
