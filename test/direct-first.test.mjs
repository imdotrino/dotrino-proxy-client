/**
 * SIEMPRE EL CAMINO MÁS DIRECTO, PERO SIN PAGAR POR ÉL (dueño, 2026-09-03).
 *
 * El enrutado ya prefería el canal directo cuando estaba abierto; lo que faltaba era
 * ABRIRLO SOLO. Ahora el primer mensaje a alguien sale por el proxio —que es lo que hay en
 * ese momento— y en paralelo se intenta subir a directo; del segundo en adelante el propio
 * `trySend` lo prefiere.
 *
 * Las dos propiedades que esto fija, y que son fáciles de romper sin querer:
 *
 *   1. **El primer mensaje NO espera** a la negociación. Bloquearlo haría más lento justo
 *      el arranque, que es lo que se quería arreglar.
 *   2. **Un intento por destinatario**, no uno por mensaje. No poder ir directo es el caso
 *      NORMAL en internet (dos NAT que no se dejan), y reintentarlo en cada mensaje sería
 *      quemar señalización para nada.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { WebSocketProxyClient } from '../src/client.js'

/** Un cliente con el transporte y el WebRTC falsos: se mira a quién se le manda qué. */
function client () {
  const c = new WebSocketProxyClient({ url: 'ws://x', enableWebRTC: true, autoReconnect: false })
  const viaProxy = []
  const attempts = []
  const opened = new Set()
  c._sendRaw = (env) => viaProxy.push(env)
  c._proxyOpen = () => true   // el proxio de mentira está «conectado»
  c._rtc = {
    trySend: (t) => opened.has(t),
    isOpen: (t) => opened.has(t),
    connect: async (t) => { attempts.push(t); opened.add(t) },
    closeAll () {}
  }
  return { c, viaProxy, attempts, opened }
}

test('el primer mensaje sale por el proxio y NO espera al canal directo', async () => {
  const { c, viaProxy, attempts } = client()
  c.send('peer-1', { hello: 1 })
  // Ya salió, sin haber esperado nada.
  assert.equal(viaProxy.length, 1)
  assert.deepEqual(viaProxy[0].to, ['peer-1'])
  await new Promise((r) => setImmediate(r))
  assert.deepEqual(attempts, ['peer-1'], 'y de paso se pidió el canal directo, por detrás')
})

test('del segundo en adelante va directo, sin tocar el proxio', async () => {
  const { c, viaProxy, attempts } = client()
  c.send('peer-1', { n: 1 })
  await new Promise((r) => setImmediate(r))
  c.send('peer-1', { n: 2 })
  assert.equal(viaProxy.length, 1, 'el segundo ya no pasó por el proxio')
  assert.equal(attempts.length, 1, 'y no se volvió a negociar')
})

test('si no se puede ir directo, se intenta UNA vez y se sigue por el proxio', async () => {
  const { c, viaProxy, attempts } = client()
  c._rtc.connect = async (t) => { attempts.push(t); throw new Error('two NATs that will not let it through') }
  for (let i = 0; i < 5; i++) { c.send('peer-1', { n: i }); await new Promise((r) => setImmediate(r)) }
  assert.equal(viaProxy.length, 5, 'los cinco llegaron')
  assert.equal(attempts.length, 1, 'y solo se intentó negociar una vez')
})

test('si el canal se cae, se vuelve a intentar: el intento único no es una condena', async () => {
  const { c, attempts, opened } = client()
  c.send('peer-1', { n: 1 })
  await new Promise((r) => setImmediate(r))
  assert.equal(attempts.length, 1)

  opened.delete('peer-1')
  c._emit = () => {}                     // el cliente real ya lo tiene; aquí solo importa el efecto
  c._rtcTried.delete('peer-1')           // lo que hace el manejador de `webrtc_close`
  c.send('peer-1', { n: 2 })
  await new Promise((r) => setImmediate(r))
  assert.equal(attempts.length, 2, 'una desconexión no puede dejarlo en el proxio para siempre')
})

/**
 * QUIÉN PUEDE HACERTE NEGOCIAR UN CANAL DIRECTO.
 *
 * Aceptar una señal arranca DTLS, ICE y SCTP: código que parsea red NO CONFIABLE. Antes lo
 * podía disparar cualquiera que supiera alcanzarte por el proxio, sin conocerte de nada. En
 * un navegador se vivía con ello; en un proceso que guarda llaves, no.
 *
 * Quien monta el cliente decide (`acceptDirectFrom`). La bóveda solo acepta a miembros de
 * su acta, y **sin acta no acepta a nadie**: en la duda no se arranca a parsear.
 */
import { WebRTCManager, RTC_TAG } from '../src/webrtc.js'

const manager = (acceptFrom) => {
  const m = new WebRTCManager({
    getSelfToken: () => 'yo',
    signalSend: () => {},
    deliverMessage: () => {},
    emit: () => {}
  })
  m.acceptFrom = acceptFrom
  return m
}

test('sin política se acepta a cualquiera: es lo de antes, y no se rompe a quien dependía', () => {
  const m = manager(null)
  assert.equal(m.handleIncoming('desconocido', { t: RTC_TAG, kind: 'offer' }), true)
})

test('con política, un desconocido NO hace arrancar la negociación', () => {
  const known = new Set(['un-miembro'])
  const m = manager((from) => known.has(from))
  assert.equal(m.handleIncoming('desconocido', { t: RTC_TAG, kind: 'offer' }), false,
    'nadie que no esté en el acta puede hacerte parsear su DTLS')
  assert.equal(m.handleIncoming('un-miembro', { t: RTC_TAG, kind: 'offer' }), true)
})

test('una política que dice que no a todo deja el proxio como único camino, sin romper nada', () => {
  const m = manager(() => false)
  assert.equal(m.handleIncoming('quien-sea', { t: RTC_TAG, kind: 'offer' }), false)
})
