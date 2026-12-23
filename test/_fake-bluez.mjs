// Un BlueZ de mentira en un bus aparte: lo justo para registrar el servicio y anunciarlo. El
// Bluetooth de la máquina donde corren las pruebas no se toca.
import { spawn } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { once } from 'node:events'
import { openBus, variant } from '../src/ble/dbus.js'

const HCI = '/org/bluez/hci0'
export const PHONE = HCI + '/dev_AA_BB_CC_DD_EE_01'   // enlazado: el teléfono de alguien
export const PEER = HCI + '/dev_AA_BB_CC_DD_EE_02'    // un aparato de Dotrino que pasaba

export async function fakeBluez () {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'dotrino-bluez-'))
  const address = `unix:path=${dir}/bus`
  const daemon = spawn('dbus-daemon', ['--session', '--nofork', '--print-address=1', `--address=${address}`], { stdio: ['ignore', 'pipe', 'ignore'] })
  await once(daemon.stdout, 'data')
  const bus = await openBus(address)
  await bus.call({ destination: 'org.freedesktop.DBus', path: '/org/freedesktop/DBus', iface: 'org.freedesktop.DBus', member: 'RequestName', signature: 'su', body: ['org.bluez', 0] })
  const calls = []
  const seen = (name, fail) => ([app]) => { calls.push(name + ' ' + (app ?? '')); if (fail?.()) throw new Error('no'); return {} }
  const state = { failAdvertising: false }
  const device = (paired) => ({ Paired: variant('b', paired), Connected: variant('b', true) })
  bus.export('/', { 'org.freedesktop.DBus.ObjectManager': { GetManagedObjects: () => ({ signature: 'a{oa{sa{sv}}}', body: [{
    [HCI]: { 'org.bluez.Adapter1': { Powered: variant('b', true) }, 'org.bluez.GattManager1': {}, 'org.bluez.LEAdvertisingManager1': {} }
  }] }) } })
  bus.export(HCI, {
    'org.bluez.GattManager1': { RegisterApplication: seen('gatt'), UnregisterApplication: seen('-gatt') },
    'org.bluez.LEAdvertisingManager1': { RegisterAdvertisement: seen('adv', () => state.failAdvertising), UnregisterAdvertisement: seen('-adv') }
  })
  for (const [p, paired] of [[PHONE, true], [PEER, false]]) {
    bus.export(p, {
      'org.freedesktop.DBus.Properties': { Get: ([, name]) => ({ signature: 'v', body: [device(paired)[name]] }) },
      'org.bluez.Device1': { Disconnect: () => { calls.push('disconnect ' + p); return {} } }
    })
  }
  return { address, calls, state, close () { bus.close(); daemon.kill(); rmSync(dir, { recursive: true, force: true }) } }
}
