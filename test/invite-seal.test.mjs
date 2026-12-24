/**
 * EL SALUDO DEL EMPAREJAMIENTO CIFRADO (`src/invite-seal.js`) y ABRIR CON MÁS DE UNA LLAVE
 * (`openWith`): lo que un servicio necesita para leer los avisos sellados a su llave fija
 * mientras espera respuestas selladas a una de un solo uso.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { WebSocketProxyClient, sealInvite, openInvite, isInviteSealed, inviteKeys, seal, makeEncKeypair, setSealingPrimitives } from '../src/index.js'
import { inviteKeys as lanKeys } from '../src/lan/invite.js'
import * as content from '@dotrino/identity/content'

setSealingPrimitives?.(content)
const SN = 'a1b2c3d4e5f60718'
const hello = { type: 'vault.hello', sn: SN, rek: 'R' }

test('el saludo cierra con la invitación: ni el secreto ni el tipo se ven, y lo abre quien la tiene', async () => {
  const env = await sealInvite(SN, 'guest', hello)
  assert.ok(isInviteSealed(env))
  assert.ok(!JSON.stringify(env).includes(SN) && !JSON.stringify(env).includes('vault.hello'))
  assert.deepEqual(await openInvite(SN, 'guest', env), hello)
})

test('con otra invitación, del otro sentido o tocado, no abre', async () => {
  const env = await sealInvite(SN, 'guest', hello)
  assert.equal(await openInvite('otra-invitacion', 'guest', env), null)
  assert.equal(await openInvite(SN, 'host', env), null, 'lo que dijo el aparato no vale como dicho por la bóveda')
  const ct = env.invite.ct.slice(0, -4) + (env.invite.ct.endsWith('AAA=') ? 'BBB=' : 'AAA=')
  assert.equal(await openInvite(SN, 'guest', { ...env, invite: { ...env.invite, ct } }), null)
  assert.equal(await openInvite(SN, 'guest', { type: 'vault.hello' }), null)
})

test('son las mismas llaves del canal de la red local: una sola derivación', () => {
  assert.equal(inviteKeys, lanKeys)
})

test('openWith: abre lo sellado a la llave de un solo uso y a la fija, y deja de abrir al soltarla', async () => {
  const once = await makeEncKeypair(); const fixed = await makeEncKeypair(); const other = await makeEncKeypair()
  const c = new WebSocketProxyClient({ url: 'ws://127.0.0.1:1', autoReconnect: false, enableWebRTC: false, myEncPrivateKey: once.privateKey, openWith: [fixed.privateKey] })
  const got = []; const errors = []
  c.on('message', (_f, p, meta) => got.push([p, meta.sealed]))
  c.on('error', (e) => errors.push(e.type))
  await c._deliver('T', await seal({ a: 1 }, once.encPub), {})
  await c._deliver('T', await seal({ a: 2 }, fixed.encPub), {})
  await c._deliver('T', await seal({ a: 3 }, other.encPub), {})
  assert.deepEqual(got, [[{ a: 1 }, true], [{ a: 2 }, true]])
  assert.deepEqual(errors, ['undecipherable'])
  const off = c.openWith(other.privateKey)
  await c._deliver('T', await seal({ a: 4 }, other.encPub), {})
  assert.deepEqual(got.at(-1), [{ a: 4 }, true])
  off()
  await c._deliver('T', await seal({ a: 5 }, other.encPub), {})
  assert.equal(got.length, 3)
})

test('el asunto del timbre va al lado del sobre, no dentro', async () => {
  const k = await makeEncKeypair()
  const c = new WebSocketProxyClient({ url: 'ws://127.0.0.1:1', autoReconnect: false, enableWebRTC: false })
  const frames = []
  c._sendRaw = (m) => frames.push(m)
  c._routeFacts = () => ({})
  const ring = { wrap: { ct: 'x' }, envelope: { ct: 'y' } }
  await c._sendSealedByPubkey(['PK'], { type: 'vault.admin.event', body: { ns: 'mi-cajon' } }, c._measure({ a: 1 }), { peerEncPub: k.encPub, app: 'vault', ring })
  assert.equal(frames.length, 1)
  assert.deepEqual(frames[0].ring, ring)
  assert.ok(!JSON.stringify(frames[0]).includes('mi-cajon'))
})
