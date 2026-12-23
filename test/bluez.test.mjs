import test, { after, before } from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { fakeBluez, PEER, PHONE } from './_fake-bluez.mjs'

const skip = process.platform !== 'linux' || spawnSync('dbus-daemon', ['--version']).error ? 'needs Linux with dbus-daemon' : false
const server = { hello: () => new Uint8Array(8), beacon: () => new Uint8Array(0), onWrite () {}, onDisconnect () {} }

/** Otro programa de Dotrino: dice si se quedó con el Bluetooth, y lo tiene hasta que se le mata. */
const OTHER = `
  import { openBluez } from ${JSON.stringify(new URL('../src/ble/bluez.js', import.meta.url).href)}
  setInterval(() => {}, 1000)   // el bus no retiene el proceso
  const a = await openBluez()
  if (a) await a.start({ hello: () => new Uint8Array(8), beacon: () => new Uint8Array(0), onWrite () {}, onDisconnect () {} })
  console.log(a ? 'mine' : 'taken')`
async function other () {
  const p = spawn(process.execPath, ['--input-type=module', '-e', OTHER], { stdio: ['ignore', 'pipe', 'inherit'] })
  const [out] = await once(p.stdout, 'data')
  return { said: String(out).trim(), kill: async () => { p.kill('SIGKILL'); await once(p, 'exit') } }
}

/** @type {Awaited<ReturnType<typeof fakeBluez>>} */ let blue
/** @type {typeof import('../src/ble/bluez.js').openBluez} */ let openBluez
/** @type {ReturnType<typeof setInterval>} */ let alive
before(async () => {
  if (skip) return
  alive = setInterval(() => {}, 1000)   // el bus no retiene el proceso
  blue = await fakeBluez()
  process.env.DBUS_SYSTEM_BUS_ADDRESS = blue.address
  ;({ openBluez } = await import('../src/ble/bluez.js'))
})
after(() => { clearInterval(alive); blue?.close() })

test('dos programas: el segundo no registra nada, y lo tiene cuando el primero se va', { skip }, async () => {
  const first = await other()
  assert.equal(first.said, 'mine')
  assert.equal(await openBluez(), null)
  assert.deepEqual(blue.calls, ['gatt /com/dotrino/ble', 'adv /com/dotrino/ble/adv0'])
  await first.kill()   // de golpe: nadie soltó nada

  const mine = await openBluez()
  assert.ok(mine)
  await mine.start(server)
  const late = await other()
  assert.equal(late.said, 'taken')
  await late.kill()
  await mine.stop()
  const next = await other()
  assert.equal(next.said, 'mine')
  await next.kill()
})

test('si no se pudo anunciar, no se queda con el turno', { skip }, async () => {
  blue.state.failAdvertising = true
  const a = await openBluez()
  assert.ok(a)
  await assert.rejects(a.start(server))
  blue.state.failAdvertising = false
  const b = await other()
  assert.equal(b.said, 'mine')
  await b.kill()
})

test('a un aparato enlazado por el usuario no se le corta la conexión', { skip }, async () => {
  blue.calls.length = 0
  const a = await openBluez()
  assert.ok(a)
  await a.drop(PHONE)
  await a.drop(PEER)
  assert.deepEqual(blue.calls, ['disconnect ' + PEER])
  await a.stop()
})
