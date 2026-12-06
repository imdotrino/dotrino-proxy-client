/**
 * UNA NEGOCIACIÓN SIN RESPUESTA NO DURA PARA SIEMPRE (dueño, 2026-12-06: «¿qué tanto negocia?»).
 *
 * Si la otra punta no contesta (no reconoce el token, no tiene WebRTC, o sin TURN no hay camino),
 * el par se quedaba «negociando WebRTC» indefinidamente. Ahora, pasado el plazo, se da por
 * fallido y se avisa; y más tarde se vuelve a probar, porque la otra punta pudo cambiar.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { WebRTCManager, setPeerConnection, NEGOTIATE_TIMEOUT_MS, RETRY_AFTER_FAIL_MS } from '../src/webrtc.js'

class SilentPC {
  constructor () { this.signalingState = 'stable'; this.connectionState = 'new' }
  createDataChannel () { return { readyState: 'connecting', close () {}, send () {} } }
  async setLocalDescription () {}
  async setRemoteDescription () {}
  async addIceCandidate () {}
  close () { this.closed = true }
}

test('nadie contesta: pasado el plazo se da por fallido, se avisa, y más tarde se reintenta', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 })
  setPeerConnection(SilentPC)
  const events = []
  let signals = 0
  const m = new WebRTCManager({
    getSelfToken: () => 'a-menor',
    signalSend: () => { signals++ },          // el otro no contesta nunca
    deliverMessage: () => {},
    emit: (ev, e) => { if (ev === 'error') throw e.error; events.push(ev) }
  })
  m.trySend('b-mayor', '{}')
  await Promise.resolve()
  assert.equal((await m.describe()).get('b-mayor'), 'connecting')
  assert.equal(signals, 1, 'pide al otro que arranque')

  t.mock.timers.tick(NEGOTIATE_TIMEOUT_MS + 1)
  assert.ok(events.includes('webrtc_timeout'))
  assert.equal((await m.describe()).get('b-mayor'), 'failed', 'ya no dice «negociando»')

  // Mientras dura el fallo, mandar no vuelve a negociar en cada mensaje.
  m.trySend('b-mayor', '{}')
  await Promise.resolve()
  assert.equal(signals, 1)

  // Pasado el tiempo de reintento, se vuelve a probar.
  t.mock.timers.tick(RETRY_AFTER_FAIL_MS)
  m.trySend('b-mayor', '{}')
  await Promise.resolve()
  assert.equal(signals, 2)
  assert.equal((await m.describe()).get('b-mayor'), 'connecting')
  m.closeAll()
})
