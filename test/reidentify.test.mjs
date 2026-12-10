/**
 * SE VUELVE A IDENTIFICAR SOLO AL RECONECTAR.
 *
 * Cada reconexión es un token nuevo, y el proxio no sabe de quién es hasta que se identifica
 * otra vez. Cada app tenía que acordarse de escuchar `token` y volver a firmar; la extensión
 * de contraseñas no lo hacía, y tras un reinicio del proxio (2026-12-09) sus pedidos llegaban
 * a la bóveda sin remitente: la bóveda los descartaba y del otro lado se veía «no respondió».
 */
import './_env.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import { WebSocketProxyClient } from '../src/client.js'

/** Un cliente sin red: se mira qué `identify` manda y se simula la llegada de un token. */
function client () {
  const c = new WebSocketProxyClient({ url: 'wss://proxy.dotrino.com', autoReconnect: false })
  const sent = []
  c.token = 'TOK1'
  c._request = (msg) => { sent.push(msg); return Promise.resolve({ type: 'identified' }) }
  /** Lo que hace el pilar al recibir `connected` de una conexión nueva. */
  c.newToken = (t) => { c.token = t; c._reidentify(); c._emit('token', t) }
  return { c, sent }
}
const tick = () => new Promise((r) => setTimeout(r, 0))

test('tras reconectar se identifica con el token nuevo, sin que la app haga nada', async () => {
  const { c, sent } = client()
  await c.identifyAs({ publickey: 'PK', sign: async () => 'firma' })
  const re = new Promise((r) => c.on('reidentified', r))
  c.newToken('TOK2')
  assert.equal(await re, 'TOK2')
  assert.equal(sent.length, 2)
  assert.equal(sent[1].data.token, 'TOK2', 'firma el reto de la conexión nueva')
  assert.equal(sent[1].data.publickey, 'PK')
})

test('si la app también se identifica al oír `token`, no firma dos veces', async () => {
  const { c, sent } = client()
  const sign = async () => 'firma'
  await c.identifyAs({ publickey: 'PK', sign })
  c.on('token', () => { c.identifyAs({ publickey: 'PK', sign }) })
  c.newToken('TOK2')
  await tick()
  assert.equal(sent.length, 2, 'una al conectar y UNA al reconectar')
})

test('sin identifyAs previo no se identifica sola', async () => {
  const { c, sent } = client()
  c.newToken('TOK2')
  await tick()
  assert.equal(sent.length, 0)
})

test('un fallo se dice y no se reutiliza: el siguiente intento firma otra vez', async () => {
  const { c, sent } = client()
  await c.identifyAs({ publickey: 'PK', sign: async () => 'firma' })
  let fail = true
  c._request = (msg) => { sent.push(msg); return fail ? Promise.reject(Object.assign(new Error('no'), { code: 'x' })) : Promise.resolve({}) }
  const err = new Promise((r) => c.on('error', r))
  c.newToken('TOK2')
  assert.equal((await err).type, 'reidentify_failed')
  fail = false
  await c.identifyAs({ publickey: 'PK', sign: async () => 'firma' })
  assert.equal(sent.length, 3)
})

test('cerrar olvida cómo identificarse', async () => {
  const { c, sent } = client()
  await c.identifyAs({ publickey: 'PK', sign: async () => 'firma' })
  c.close()
  c.newToken('TOK2')
  await tick()
  assert.equal(sent.length, 1)
})
