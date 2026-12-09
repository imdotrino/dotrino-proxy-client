/**
 * El protocolo pedido/respuesta contra un WebSocket falso.
 *
 * El test que importa es el primero, y sale de un fallo real: la 0.9.1 arregló
 * que «las respuestas de pair-code y pair-redeem no resolvían». La causa es
 * estructural: `_request(frame, expectedType)` deja la promesa colgada hasta que
 * llega un frame de ESE tipo, y los tipos que se despachan viven en un `switch`
 * de casos escritos a mano. Añadir una operación nueva y olvidar su `case` no
 * rompe nada visible — la promesa se queda esperando y muere de timeout a los
 * 10 s. Aquí se cruzan las dos listas para que no vuelva a pasar.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { FakeWebSocket } from './_env.mjs'

const SOURCE = readFileSync(new URL('../src/client.js', import.meta.url), 'utf8')

test('todo expectedType de _request tiene su case en el despacho', () => {
  // Los tipos que alguien ESPERA: `_request(..., 'algo')`.
  const expected = new Set(
    [...SOURCE.matchAll(/_request\([^)]*?,\s*'([^']+)'/gs)].map((m) => m[1])
  )
  // Los tipos que el switch SABE resolver.
  const body = SOURCE.slice(SOURCE.indexOf('_handleFrame'))
  const dispatched = new Set(
    [...body.matchAll(/case '([^']+)':/g)].map((m) => m[1])
  )
  assert.ok(expected.size >= 10, `se esperaban muchos tipos, se leyeron ${expected.size}`)
  const orphans = [...expected].filter((t) => !dispatched.has(t))
  assert.deepEqual(
    orphans, [],
    `estas peticiones esperan una respuesta que el switch de _handleFrame no despacha, ` +
    `asi que su promesa nunca resuelve y muere de timeout a los 10 s: ${orphans.join(', ')}`
  )
})


const { WebSocketProxyClient } = await import('../src/client.js')

const tick = () => new Promise((r) => setTimeout(r, 0))

/**
 * Espera a que el cliente haya mandado un frame de este tipo, y lo devuelve.
 *
 * Un tick fijo no vale: publish/list/watch firman el canal antes de mandarlo, y
 * la PRIMERA firma ademas genera el par de llaves. Eso son varios turnos y algo
 * de criptografia de verdad, asi que el frame puede tardar. Un `await tick()` a
 * secas hacia que el test fallara solo la primera vez de cada proceso.
 */
async function waitFrame (ws, kind, ms = 3000) {
  const limit = Date.now() + ms
  while (Date.now() < limit) {
    const f = [...ws.sent].reverse().find((x) => x.type === kind)
    if (f) return f
    await tick()
  }
  throw new Error(`the client never sent a '${kind}' frame (it sent: ${ws.sent.map((x) => x.type).join(', ') || 'nothing'})`)
}

/** Espera a que se hayan mandado `n` frames de un tipo, y los devuelve todos. */
async function waitFrames (ws, kind, n, ms = 3000) {
  const limit = Date.now() + ms
  while (Date.now() < limit) {
    const fs = ws.sent.filter((x) => x.type === kind)
    if (fs.length >= n) return fs
    await tick()
  }
  throw new Error(`expected ${n} '${kind}' frames and ${ws.sent.filter((x) => x.type === kind).length} were sent`)
}

/** Cliente conectado a un socket falso, sin WebRTC ni heartbeat de por medio. */
async function connected (extra = {}) {
  const c = new WebSocketProxyClient({
    url: 'wss://falso',
    enableWebRTC: false,
    enableHeartbeat: false,
    autoReconnect: false,
    ...extra
  })
  const p = c.connect()
  await new Promise((r) => setTimeout(r, 0))
  FakeWebSocket.last.reply({ type: 'connected', token: 'TOK1' })
  await p
  return { c, ws: FakeWebSocket.last }
}

test('connect resuelve con el token que da el proxy', async () => {
  const { c } = await connected()
  assert.equal(c.token, 'TOK1')
  assert.equal(c.isConnected, true)
  c.close()
})

test('cada peticion lleva su id y la respuesta resuelve por ese id', async () => {
  const { c, ws } = await connected()
  const p = c.publish('sala-1', { nickname: 'ana' })
  const sentMsg = await waitFrame(ws, 'publish')
  assert.equal(sentMsg.type, 'publish')
  assert.ok(sentMsg.id, 'sin id, la respuesta no se puede emparejar')
  ws.reply({ type: 'published', id: sentMsg.id })
  await p
  c.close()
})

test('una respuesta con OTRO id no resuelve la peticion', async () => {
  const { c, ws } = await connected()
  let resolved = false
  c.publish('sala-1').then(() => { resolved = true }, () => {})
  await waitFrame(ws, 'publish')
  ws.reply({ type: 'published', id: 'req_9999' })
  await new Promise((r) => setTimeout(r, 10))
  assert.equal(resolved, false, 'emparejar por tipo y no por id mezclaria peticiones concurrentes')
  c.close()
})

test('dos peticiones a la vez resuelven cada una la suya', async () => {
  const { c, ws } = await connected()
  const a = c.publish('sala-a')
  const b = c.publish('sala-b')
  // Se espera a que estén LOS DOS frames, no un `tick` a ver si llega el segundo: en una
  // máquina más lenta (CI) no había llegado, se leía el primero dos veces y el test caía
  // diciendo que los ids eran iguales — un fallo del test, no del cliente.
  const frames = await waitFrames(ws, 'publish', 2)
  // Cada frame se busca por SU canal (`channel.data.name`), no por la posición: lanzadas a
  // la vez, el orden en que salen no tiene por qué ser el orden en que se pidieron.
  const idA = frames.find((f) => f.channel?.data?.name === 'sala-a').id
  const idB = frames.find((f) => f.channel?.data?.name === 'sala-b').id
  assert.notEqual(idA, idB)
  ws.reply({ type: 'published', id: idB, channel: 'sala-b' })
  ws.reply({ type: 'published', id: idA, channel: 'sala-a' })
  assert.equal((await a).channel, 'sala-a')
  assert.equal((await b).channel, 'sala-b')
  c.close()
})

test('pair-code y pair-redeem resuelven (el fallo de la 0.9.1)', async () => {
  const { c, ws } = await connected()
  const p1 = c.requestPairingCode({ ttlMs: 60000 })
  assert.equal(ws.lastSent.type, 'pair-code')
  assert.equal(ws.lastSent.ttlMs, 60000)
  ws.reply({ type: 'pair-code', id: ws.lastSent.id, code: 'C5AB12', expiresAt: 1, node: 'C5' })
  assert.equal((await p1).code, 'C5AB12')

  const p2 = c.redeemPairingCode('c5ab12')
  assert.equal(ws.lastSent.type, 'pair-redeem')
  ws.reply({ type: 'pair-redeem', id: ws.lastSent.id, ok: true, instance: 'X' })
  assert.equal((await p2).ok, true)
  c.close()
})

test('un frame de error rechaza la peticion, no la deja colgada', async () => {
  const { c, ws } = await connected()
  const p = c.publish('sala-1')
  const sentMsg = await waitFrame(ws, 'publish')
  ws.reply({ type: 'error', id: sentMsg.id, error: 'no autorizado' })
  await assert.rejects(p, /no autorizado/)
  c.close()
})

test('identify exige el sobre firmado', async () => {
  const { c, ws } = await connected()
  assert.throws(() => c.identify({ data: { op: 'x' } }), /identify requires/)
  const p = c.identify({ data: { op: 'identify' }, signature: 'firma', cert: 'C', acta: 'A' })
  const m = ws.lastSent
  assert.equal(m.type, 'identify')
  assert.equal(m.cert, 'C')
  assert.equal(m.acta, 'A')
  ws.reply({ type: 'identified', id: m.id, queued_delivered: 3 })
  assert.equal((await p).queued_delivered, 3)
  c.close()
})

test('inbox: false se dice al identificarse (una conexión de consulta no es un buzón); sin él no va nada', async () => {
  const a = await connected({ inbox: false })
  a.c.identify({ data: { op: 'identify' }, signature: 'firma' }).catch(() => {})
  assert.equal(a.ws.lastSent.inbox, false)
  a.c.close()
  const b = await connected()
  b.c.identify({ data: { op: 'identify' }, signature: 'firma' }).catch(() => {})
  assert.equal('inbox' in b.ws.lastSent, false)
  b.c.close()
})

test('sendByPubkey solo marca ephemeral cuando se pide', async () => {
  const { c, ws } = await connected()
  // Marcar de más manda a la cola offline de 24 h lo que caduca (una jugada,
  // una señalización WebRTC); marcar de menos descarta un chat que sí esperaba.
  c.sendByPubkey('PUB1', { hello: 1 })
  assert.equal(ws.lastSent.ephemeral, undefined)
  assert.deepEqual(ws.lastSent.to_publickey, ['PUB1'], 'una sola pubkey se normaliza a lista')

  c.sendByPubkey(['PUB1', 'PUB2'], { move: 'e4' }, { ephemeral: true })
  assert.equal(ws.lastSent.ephemeral, true)
  assert.deepEqual(ws.lastSent.to_publickey, ['PUB1', 'PUB2'])
  c.close()
})

test('sendByPubkey solo marca quiet cuando se pide', async () => {
  const { c, ws } = await connected()
  // Sin la marca el proxio toca el timbre push, que es lo que quiere un chat. Con ella
  // se encola igual, pero no despierta al teléfono por un aviso que puede esperar.
  c.sendByPubkey('PUB1', { hello: 1 })
  assert.equal(ws.lastSent.quiet, undefined)
  c.sendByPubkey('PUB1', { ev: 'vars' }, { quiet: true })
  assert.equal(ws.lastSent.quiet, true)
  assert.equal(ws.lastSent.ephemeral, undefined, 'callar no es descartar')
  c.close()
})

test('sendByPubkey serializa el payload a texto, y no re-serializa una cadena', async () => {
  const { c, ws } = await connected()
  c.sendByPubkey('PUB1', { a: 1 })
  assert.equal(ws.lastSent.message, '{"a":1}')
  c.sendByPubkey('PUB1', 'ya-es-texto')
  assert.equal(ws.lastSent.message, 'ya-es-texto')
  c.close()
})

test('sin conexion, una peticion rechaza en vez de quedarse esperando', async () => {
  const c = new WebSocketProxyClient({ url: 'wss://falso', enableWebRTC: false, enableHeartbeat: false, autoReconnect: false })
  await assert.rejects(c.publish('sala'), /not connected/i)
})

test('list devuelve los tokens, y una lista vacia si el proxy no manda ninguno', async () => {
  const { c, ws } = await connected()
  const p = c.list('salas')
  const sentMsg = await waitFrame(ws, 'list')
  assert.equal(sentMsg.channel.data.name, 'salas', 'el canal va firmado, no en claro')
  ws.reply({ type: 'channel_list', id: sentMsg.id, tokens: ['T1', 'T2'] })
  assert.deepEqual(await p, ['T1', 'T2'])

  // Un canal sin nadie debe dar [], no undefined: quien llama hace .map/.length
  // encima sin preguntar.
  const p2 = c.list('vacio')
  // `esperaFrames`, no un `tick()` suelto: firmar el canal es criptografia de verdad y
  // tarda mas de un turno. Con el tick, en una maquina cargada —CI— el segundo `list`
  // aun no habia salido, se contestaba al id del PRIMERO y la peticion moria de timeout
  // a los 10 s. El test no medía nada de eso: medía la velocidad del runner.
  const listed = await waitFrames(ws, 'list', 2)
  ws.reply({ type: 'channel_list', id: listed.at(-1).id })
  assert.deepEqual(await p2, [])
  c.close()
})

test('los handlers de on() no se pisan entre si ni rompen el cliente', async () => {
  const { c, ws } = await connected()
  const seen = []
  c.on('message', () => { throw new Error('an app handler that blows up') })
  c.on('message', (from, msg) => seen.push([from, msg]))
  ws.reply({ type: 'message', from: 'T9', message: JSON.stringify({ hello: 1 }) })
  await tick()
  assert.equal(seen.length, 1, 'que un handler lance no puede dejar sin evento a los demas')
  assert.equal(seen[0][0], 'T9')
  c.close()
})

test('close corta en seco lo que estaba en vuelo (no lo deja 10 s colgado)', async () => {
  const { c, ws } = await connected()
  const p = c.publish('sala-1')
  await waitFrame(ws, 'publish')
  c.close()
  // Sin esto, quien esperaba se comia los 10 s completos del timeout para
  // enterarse de algo que ya se sabia al cerrar; y en Node el temporizador
  // mantenia vivo el proceso ese rato.
  const e = await p.then(() => null, (err) => err)
  assert.ok(e, 'la promesa tiene que rechazar, no quedarse pendiente')
  assert.equal(e.code, 'CONNECTION_CLOSED')
})

test('los errores llevan `code`, que es por donde se comprueban', async () => {
  // Emparejar por la frase cruza procesos y se rompe en silencio al traducirla
  // o al reescribirla. El contrato es el `code`.
  const loose = new WebSocketProxyClient({ url: 'wss://falso', enableWebRTC: false, enableHeartbeat: false, autoReconnect: false })
  const e1 = await loose.publish('x').then(() => null, (err) => err)
  assert.equal(e1.code, 'NOT_CONNECTED')

  const { c, ws } = await connected()
  const p = c.publish('sala-lenta')
  await waitFrame(ws, 'publish')
  c.close()
  assert.equal((await p.then(() => null, (err) => err)).code, 'CONNECTION_CLOSED')
})
