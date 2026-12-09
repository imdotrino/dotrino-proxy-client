/**
 * UNA NEGOCIACIÓN SIN RESPUESTA NO DURA PARA SIEMPRE (dueño, 2026-12-06: «¿qué tanto negocia?»).
 *
 * Si la otra punta no contesta (no reconoce el token, no tiene WebRTC, o sin TURN no hay camino),
 * el par se quedaba «negociando WebRTC» indefinidamente. Ahora, pasado el plazo, se da por
 * fallido y se avisa; y más tarde se vuelve a probar, porque la otra punta pudo cambiar.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { WebRTCManager, setPeerConnection, NEGOTIATE_TIMEOUT_MS, RETRY_AFTER_FAIL_MS, RTC_TAG } from '../src/webrtc.js'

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

test('falló sin el TURN y el TURN llega después: se reintenta ya, no dentro de 2 min', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 })
  setPeerConnection(SilentPC)
  const events = []
  let signals = 0
  const m = new WebRTCManager({
    getSelfToken: () => 'a-menor',
    signalSend: () => { signals++ },
    deliverMessage: () => {},
    emit: (ev, e) => { if (ev === 'error') throw e.error; events.push(ev) }
  })
  m.trySend('b-mayor', '{}')
  await Promise.resolve()
  m.setIceServers([{ urls: 'turn:relevo:3478', username: 'u', credential: 'c' }])
  t.mock.timers.tick(NEGOTIATE_TIMEOUT_MS + 1)
  assert.ok(events.includes('webrtc_stale_fail'), 'avisa de que falló con la lista vieja')
  assert.deepEqual(m.takeStaleFailed(), ['b-mayor'])
  m.trySend('b-mayor', '{}')
  await Promise.resolve()
  assert.equal(signals, 2, 'negocia otra vez sin esperar RETRY_AFTER_FAIL_MS')

  // Con la misma lista, un fallo sí espera.
  t.mock.timers.tick(NEGOTIATE_TIMEOUT_MS + 1)
  m.setIceServers([{ urls: 'turn:relevo:3478', username: 'u', credential: 'c' }])
  assert.deepEqual(m.takeStaleFailed(), [])
  m.trySend('b-mayor', '{}')
  await Promise.resolve()
  assert.equal(signals, 2)
  m.closeAll()
})

test('la otra punta empieza un intento nuevo (otro sid): la conexión vieja se cierra, no se reutiliza', async () => {
  setPeerConnection(SilentPC)
  const sent = []
  const m = new WebRTCManager({
    getSelfToken: () => 'b-mayor',
    signalSend: (to, body) => { sent.push(body) },
    deliverMessage: () => {},
    emit: (ev, e) => { if (ev === 'error') throw e.error }
  })
  const offer = { type: 'offer', sdp: 'v=0' }
  m.handleIncoming('a-menor', { t: RTC_TAG, sid: 'uno', kind: 'sdp', sdp: offer })
  await new Promise((r) => setTimeout(r, 0))
  const first = m.peers.get('a-menor')
  assert.ok(first.pc, 'contesta en una conexión')
  assert.equal(first.remoteSid, 'uno')
  assert.ok(sent.every((b) => typeof b.sid === 'string' && b.sid === first.sid), 'lo que manda lleva su sid')

  // Restos del intento viejo después de saber del nuevo: se tiran.
  m.handleIncoming('a-menor', { t: RTC_TAG, sid: 'dos', kind: 'sdp', sdp: offer })
  await new Promise((r) => setTimeout(r, 0))
  const second = m.peers.get('a-menor')
  assert.notEqual(second, first, 'un par nuevo')
  assert.equal(first.pc.closed, true, 'la conexión vieja se cerró')
  assert.equal(second.remoteSid, 'dos')
  m.handleIncoming('a-menor', { t: RTC_TAG, sid: 'uno', kind: 'ice', candidate: { candidate: 'x' } })
  assert.equal(second.pendingCandidates.length, 0)
  m.closeAll()
})
