/**
 * SEÑALES POR LA RED LOCAL ENTRE MIEMBROS DEL ACTA (docs/senales-locales.md §1), sobre una red UDP
 * de mentira en memoria: dos miembros se encuentran y se pasan una señal; uno de fuera del acta ve
 * basura; un paquete repetido no entra dos veces.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { LanSignals, unpack, pairKeys } from '../src/lan/signals.js'
import { makeEncKeypair } from '../src/sealing.js'

const same = (a, b) => a === b

/** Una red: cada socket tiene una IP; multicast llega a todos los del grupo (también a uno mismo). */
function fakeNet () {
  const socks = []
  const wire = []
  let ip = 10
  const dgram = {
    createSocket () {
      const handlers = {}
      const s = {
        address: `192.168.1.${ip++}`,
        groups: new Set(),
        on (ev, cb) { handlers[ev] = cb; return s },
        once (ev, cb) { return s },
        off () { return s },
        bind (port, cb) { s.port = port || 50000 + socks.length; socks.push(s); cb() },  // 0 = uno efímero, como el sistema
        setMulticastTTL () {}, setMulticastLoopback () {}, setMulticastInterface () {},
        addMembership (g) { s.groups.add(g) },
        unref () {},
        close () { socks.splice(socks.indexOf(s), 1) },
        send (bytes, port, addr, cb) {
          const copy = new Uint8Array(bytes)
          wire.push(copy)
          for (const t of socks) {
            if (t.port !== port) continue
            if (t.groups.has(addr) || t.address === addr) handlers === null || setImmediate(() => t.deliver(copy, { address: s.address, port: s.port }))
          }
          cb && cb()
        },
        deliver (buf, rinfo) { handlers.message?.(buf, rinfo) }
      }
      return s
    }
  }
  const os = { networkInterfaces: () => ({}) }
  return { dgram, os, wire, socks }
}

async function member (pub) {
  const k = await makeEncKeypair()
  return { pub, encPub: k.encPub, privateKey: k.privateKey }
}

const until = async (fn, ms = 2000) => {
  const end = Date.now() + ms
  while (!fn()) {
    if (Date.now() > end) throw new Error('timed out')
    await new Promise((r) => setTimeout(r, 5))
  }
}

test('dos miembros se encuentran y se pasan una señal grande; uno de fuera ve basura', async () => {
  const net = fakeNet()
  const a = await member('PUB-A')
  const b = await member('PUB-B')
  const x = await member('PUB-X')        // no está en el acta
  const acta = [a, b]
  const got = []
  const mk = (me, token, members) => new LanSignals({
    myPub: me.pub, myEncPrivateKey: me.privateKey, members: () => members, myToken: () => token, app: 'messenger',
    samePubkey: same, dgram: net.dgram, os: net.os,
    onSignal: (pub, tok, body) => got.push({ to: me.pub, pub, tok, body })
  })
  const la = mk(a, 'TOK-A', acta)
  const lb = mk(b, 'TOK-B', acta)
  const lx = mk(x, 'TOK-X', [x, a, b])   // aunque crea conocerlos, ellos no lo tienen en su acta
  await la.start(); await lb.start(); await lx.start()

  await until(() => la.peerByToken('TOK-B') && lb.peerByToken('TOK-A'))
  assert.equal(la.peerByToken('TOK-X'), null, 'el de fuera no aparece')
  assert.equal(lx.peerByToken('TOK-A'), null, 'el de fuera no ve a nadie')

  // Nada en claro por el cable: ni tokens, ni llaves, ni la palabra hi.
  const all = Buffer.concat(net.wire.map((w) => Buffer.from(w))).toString('latin1')
  for (const s of ['TOK-A', 'TOK-B', 'PUB-A', 'messenger', '"hi"', 'sig']) assert.ok(!all.includes(s), `no se ve ${s}`)

  const big = { t: '__cc_rtc__', kind: 'sdp', sdp: { type: 'offer', sdp: 'v=0\r\n' + 'a=x'.repeat(1500) } }
  assert.equal(await la.sendSignal('TOK-B', big), true)
  await until(() => got.some((g) => g.to === 'PUB-B'))
  const g = got.find((g) => g.to === 'PUB-B')
  assert.equal(g.pub, 'PUB-A')
  assert.equal(g.tok, 'TOK-A')
  assert.deepEqual(g.body, big)
  assert.equal(got.filter((g) => g.to === 'PUB-X').length, 0)
  assert.equal(await la.sendSignal('TOK-X', big), false, 'a uno de fuera no se le manda por aquí')

  // Repetir un paquete visto no lo vuelve a entregar.
  const n = got.length
  const before = lb.stats.dropped
  const last = net.wire[net.wire.length - 1]
  lb.sock.deliver(last, { address: la.sock.address, port: 47768 })
  await new Promise((r) => setTimeout(r, 30))
  assert.equal(got.length, n)
  assert.ok(lb.stats.dropped > before)
  assert.ok(unpack(last).length >= 1)

  la.stop(); lb.stop(); lx.stop()
})

test('con la llave de cifrado en otro programa (Dotrino Identity) salen las mismas llaves de pareja', async () => {
  const { subtle } = globalThis.crypto
  const [me, peer] = [await makeEncKeypair(), await makeEncKeypair()]
  const handle = {
    external: true,
    deriveBits: async (pub) => subtle.deriveBits({ name: 'ECDH', public: await subtle.importKey('jwk', JSON.parse(pub), { name: 'ECDH', namedCurve: 'P-256' }, false, []) }, me.privateKey, 256)
  }
  const mine = await pairKeys(handle, peer.encPub, 'me', 'peer')
  const theirs = await pairKeys(peer.privateKey, me.encPub, 'peer', 'me')
  const iv = new Uint8Array(12)
  const ct = await subtle.encrypt({ name: 'AES-GCM', iv }, mine.send.aes, new Uint8Array([7]))
  assert.deepEqual(new Uint8Array(await subtle.decrypt({ name: 'AES-GCM', iv }, theirs.recv.aes, ct)), new Uint8Array([7]))
})
