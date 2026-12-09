/**
 * EMPAREJAR EN LA RED LOCAL SIN EL PROXIO (src/lan/invite.js), sobre una red UDP de mentira: el
 * aparato con la invitación encuentra a la bóveda y se pasan mensajes en los dos sentidos; quien
 * no tiene la invitación no ve nada; en el cable no va nada legible.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { LanInvite } from '../src/lan/invite.js'
import { WebSocketProxyClient } from '../src/client.js'

/** Una red: cada socket tiene una IP; multicast llega a todos los del grupo (también a uno mismo). */
function fakeNet ({ drop = () => false, delay = () => 0 } = {}) {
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
        bind (port, cb) { s.port = port; socks.push(s); cb() },
        setMulticastTTL () {}, setMulticastLoopback () {}, setMulticastInterface () {},
        addMembership (g) { s.groups.add(g) },
        unref () {},
        close () { socks.splice(socks.indexOf(s), 1) },
        send (bytes, port, addr, cb) {
          const copy = new Uint8Array(bytes)
          wire.push(copy)
          for (const t of socks) {
            if (t.port !== port) continue
            if (!(t.groups.has(addr) || t.address === addr) || drop(copy)) continue
            const d = delay()
            const go = () => t.deliver(copy, { address: s.address, port: s.port })
            d ? setTimeout(go, d) : setImmediate(go)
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

const until = async (fn, ms = 2000) => {
  const end = Date.now() + ms
  while (!fn()) {
    if (Date.now() > end) throw new Error('timed out')
    await new Promise((r) => setTimeout(r, 5))
  }
}

test('el aparato con la invitación encuentra a la bóveda y hablan en los dos sentidos, sin proxio', async () => {
  const net = fakeNet()
  const atHost = []
  const atGuest = []
  const host = new LanInvite({ secret: 'sn-1234', role: 'host', dgram: net.dgram, os: net.os, onMessage: (f, p) => { atHost.push({ f, p }); host.send(f, { type: 'vault.hello-ok', echo: p.n }) } })
  await host.start()
  const guest = new LanInvite({ secret: 'sn-1234', role: 'guest', dgram: net.dgram, os: net.os, onMessage: (f, p) => atGuest.push({ f, p }) })
  await guest.start()
  const hostId = await guest.waitHost(2000)
  assert.ok(hostId)
  // Un mensaje grande (el acta va en la respuesta del alta): va en trozos.
  const big = 'x'.repeat(5000)
  assert.equal(await guest.send(hostId, { type: 'vault.hello', n: 7, big }), true)
  await until(() => atGuest.length === 1)
  assert.equal(atHost[0].p.big.length, 5000)
  assert.equal(atGuest[0].p.echo, 7)
  host.stop(); guest.stop()
})

test('sin la invitación no se encuentra a la bóveda ni se lee nada', async () => {
  const net = fakeNet()
  const atHost = []
  const host = new LanInvite({ secret: 'sn-real', role: 'host', dgram: net.dgram, os: net.os, onMessage: (f, p) => atHost.push(p) })
  await host.start()
  const other = new LanInvite({ secret: 'sn-otra', role: 'guest', dgram: net.dgram, os: net.os, onMessage: () => {} })
  await other.start()
  assert.equal(await other.waitHost(300), null)
  assert.equal(atHost.length, 0)
  const guest = new LanInvite({ secret: 'sn-real', role: 'guest', dgram: net.dgram, os: net.os, onMessage: () => {} })
  await guest.start()
  const id = await guest.waitHost(2000)
  await guest.send(id, { type: 'vault.enroll', secret: 'NADA-LEGIBLE' })
  await until(() => atHost.length === 1)
  const all = Buffer.concat(net.wire.map((b) => Buffer.from(b))).toString('latin1')
  assert.ok(!all.includes('NADA-LEGIBLE') && !all.includes('vault.enroll') && !all.includes('sn-real'))
  host.stop(); other.stop(); guest.stop()
})

test('en el cliente: lo que llega sale por message desde lan:<id> y send(lan:<id>) contesta; sin conectar al proxio', async () => {
  const net = fakeNet()
  const vault = new WebSocketProxyClient({ url: 'ws://127.0.0.1:1', autoReconnect: false })
  const device = new WebSocketProxyClient({ url: 'ws://127.0.0.1:1', autoReconnect: false })
  vault.on('message', (from, p) => { if (p?.type === 'hello') vault.send(from, { type: 'hello-ok', sn: p.sn }) })
  const got = []
  device.on('message', (from, p) => got.push({ from, p }))
  const h = await vault.openLocalPairing('sn-xyz', 'host', { dgram: net.dgram, os: net.os })
  const g = await device.openLocalPairing('sn-xyz', 'guest', { dgram: net.dgram, os: net.os })
  const to = await g.waitHost(2000)
  assert.match(String(to), /^lan:/)
  device.send(/** @type {string} */ (to), { type: 'hello', sn: 'sn-xyz' })
  await until(() => got.length === 1)
  assert.deepEqual(got[0].p, { type: 'hello-ok', sn: 'sn-xyz' })
  assert.equal(got[0].from, to)
  h.stop(); g.stop(); vault.close(); device.close()
})

test('cerrar el canal justo después de contestar no corta la respuesta (el alta cierra la invitación al contestar)', async () => {
  const net = fakeNet()
  const atGuest = []
  const host = new LanInvite({ secret: 'sn-cierre', role: 'host', dgram: net.dgram, os: net.os, onMessage: (f) => { host.send(f, { type: 'vault.enrolled', acta: 'a'.repeat(9000) }); host.stop() } })
  await host.start()
  const guest = new LanInvite({ secret: 'sn-cierre', role: 'guest', dgram: net.dgram, os: net.os, onMessage: (f, p) => atGuest.push(p) })
  await guest.start()
  await guest.send(await guest.waitHost(2000), { type: 'vault.enroll' })
  await until(() => atGuest.length === 1)
  assert.equal(atGuest[0].acta.length, 9000)
  guest.stop()
})

test('una red que pierde y desordena paquetes: el mensaje llega entero y una sola vez (acuse y reenvío)', async () => {
  let k = 0
  // Se pierde uno de cada tres paquetes, y llegan con retrasos distintos (desordenados).
  const net = fakeNet({ drop: () => (++k % 3) === 0, delay: () => Math.floor(Math.random() * 15) })
  const atHost = []
  const atGuest = []
  const host = new LanInvite({ secret: 'sn-pierde', role: 'host', dgram: net.dgram, os: net.os, onMessage: (f, p) => { atHost.push(p); host.send(f, { type: 'vault.enrolled', acta: 'b'.repeat(12000) }) } })
  await host.start()
  const guest = new LanInvite({ secret: 'sn-pierde', role: 'guest', dgram: net.dgram, os: net.os, onMessage: (f, p) => atGuest.push(p) })
  await guest.start()
  const id = await guest.waitHost(3000)
  assert.ok(id)
  assert.equal(await guest.send(id, { type: 'vault.enroll', big: 'e'.repeat(6000) }), true, 'llegó el acuse')
  await until(() => atGuest.length === 1, 8000)
  await new Promise((r) => setTimeout(r, 1500))
  assert.equal(atHost.length, 1, 'entregado una sola vez')
  assert.equal(atHost[0].big.length, 6000)
  assert.equal(atGuest.length, 1)
  assert.equal(atGuest[0].acta.length, 12000)
  host.stop(); guest.stop()
})
