import { test } from 'node:test'
import assert from 'node:assert/strict'
import { iceServersFrom, mailboxUrlsFrom, transportStatus, turnProvider, mailboxConfig } from '../src/profileTransport.js'

const NOW = 1796569200000 // 2026-12-06T15:00:00Z
const S3 = { MAILBOX_BUCKET: 'my-box', MAILBOX_ACCESS_KEY_ID: 'AKIDEXAMPLE', MAILBOX_SECRET_ACCESS_KEY: 'wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY' }
const sig = (u) => new URL(u).searchParams.get('X-Amz-Signature')

test('status says what is set up, without values', () => {
  assert.deepEqual(transportStatus({}), { turn: false, mailbox: false })
  assert.deepEqual(transportStatus({ TURN_PROVIDER: 'coturn', TURN_URLS: 'turn:x', TURN_SECRET: 's', ...S3 }), { turn: true, mailbox: true })
})

test('half a configuration is an error, not a silent "no"', () => {
  assert.throws(() => turnProvider({ TURN_PROVIDER: 'cloudflare', TURN_KEY_ID: 'k' }), { code: 'transport-incomplete' })
  assert.throws(() => turnProvider({ TURN_PROVIDER: 'twilio' }), { code: 'transport-unknown-provider' })
  assert.throws(() => mailboxConfig({ MAILBOX_BUCKET: 'b' }), { code: 'transport-incomplete' })
  assert.throws(() => mailboxConfig({ ...S3, MAILBOX_TTL_HOURS: '200' }), { code: 'transport-incomplete' })
})

test('coturn: REST-API credential (HMAC-SHA1 of <expiry>:<who>)', async () => {
  const r = await iceServersFrom({ TURN_PROVIDER: 'coturn', TURN_URLS: 'turn:t.example.com:3478, turns:t.example.com:5349', TURN_SECRET: 's3cret' }, { who: 'ABCD-1234', ttl: 0, now: NOW })
  assert.deepEqual(r.iceServers, [{ urls: ['turn:t.example.com:3478', 'turns:t.example.com:5349'], username: '1796569200:ABCD-1234', credential: 'yE+g2Rzq9+fWzmmdKkv6Vk6W7iM=' }])
  assert.equal(r.expires, NOW)
})

test('cloudflare: asks generate-ice-servers with the key token', async () => {
  let asked = null
  const fetchImpl = async (url, init) => {
    asked = { url, init }
    return { ok: true, json: async () => ({ iceServers: [{ urls: ['turn:turn.cloudflare.com:3478'], username: 'u', credential: 'c' }] }) }
  }
  const r = await iceServersFrom({ TURN_PROVIDER: 'cloudflare', TURN_KEY_ID: 'kid', TURN_KEY_API_TOKEN: 'tok' }, { now: NOW, fetchImpl })
  assert.equal(asked.url, 'https://rtc.live.cloudflare.com/v1/turn/keys/kid/credentials/generate-ice-servers')
  assert.equal(asked.init.headers.Authorization, 'Bearer tok')
  assert.deepEqual(JSON.parse(asked.init.body), { ttl: 600 })
  assert.equal(r.iceServers[0].credential, 'c')
  assert.equal(r.expires, NOW + 600000)
})

test('cloudflare: an error answer is an error', async () => {
  const fetchImpl = async () => ({ ok: false, status: 401 })
  await assert.rejects(iceServersFrom({ TURN_PROVIDER: 'cloudflare', TURN_KEY_ID: 'k', TURN_KEY_API_TOKEN: 't' }, { fetchImpl }), { code: 'turn-provider-error' })
})

test('no TURN / no mailbox say so with a code', async () => {
  await assert.rejects(iceServersFrom({}), { code: 'no-turn' })
  await assert.rejects(mailboxUrlsFrom({}), { code: 'no-mailbox' })
})

// Vectores de botocore 1.40 (path style, s3v4, ExpiresIn 86400).
test('mailbox: SigV4 presigned URLs match botocore (AWS)', async () => {
  const r = await mailboxUrlsFrom(S3, { now: NOW, key: 'dotrino/abc' })
  assert.ok(r.put.startsWith('https://s3.us-east-1.amazonaws.com/my-box/dotrino/abc?'))
  assert.equal(sig(r.put), 'b2169e1005240d74d23357acbed413204f00423ee0a3b0a3e6e5be20a942c01c')
  assert.equal(sig(r.get), 'aa7d4f78659044d15945aaf05ef078251af7d770993592f2be69c70b9897dbd1')
  assert.equal(r.expires, NOW + 24 * 3600 * 1000)
})

test('mailbox: SigV4 presigned URLs match botocore (R2 endpoint)', async () => {
  const r = await mailboxUrlsFrom({ ...S3, MAILBOX_ENDPOINT: 'https://acc123.r2.cloudflarestorage.com', MAILBOX_REGION: 'auto' }, { now: NOW, key: 'dotrino/abc' })
  assert.ok(r.get.startsWith('https://acc123.r2.cloudflarestorage.com/my-box/dotrino/abc?'))
  assert.equal(sig(r.put), '905ff738dcdea5c28d51f0985ca48c01d1b70f2547c461a511f29703931bfc47')
  assert.equal(sig(r.get), '4bcf3a86b5ba4a9642f16e8d105afb8756f6120a0c3e53d270c5836a6cd7925d')
})

test('mailbox: a fresh random name per object', async () => {
  const a = await mailboxUrlsFrom(S3)
  const b = await mailboxUrlsFrom(S3)
  assert.match(a.key, /^dotrino\/[0-9a-f]{32}$/)
  assert.notEqual(a.key, b.key)
})
