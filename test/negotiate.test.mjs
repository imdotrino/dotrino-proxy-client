import test from 'node:test'
import assert from 'node:assert/strict'
import { decideNegotiate } from '../src/negotiate.decision.js'

const base = { asks: 'send', peer: 'none', failedAgo: 'recent', iceChanged: false, pcAvailable: true, creates: 'me' }

test('without a peer, the bigger token creates the channel and the smaller one asks for it', () => {
  assert.deepEqual(decideNegotiate(base), { now: 'proxy', start: 'offer', fresh: false })
  assert.deepEqual(decideNegotiate({ ...base, creates: 'other' }), { now: 'proxy', start: 'ask', fresh: false })
  assert.equal(decideNegotiate({ ...base, asks: 'connect' }).now, 'wait')
})

test('a failure is retried after 2 min or with new ICE servers, not before', () => {
  assert.deepEqual(decideNegotiate({ ...base, peer: 'failed' }), { now: 'proxy', start: 'none', fresh: false })
  assert.equal(decideNegotiate({ ...base, peer: 'failed', asks: 'connect' }).now, 'fail')
  assert.deepEqual(decideNegotiate({ ...base, peer: 'failed', failedAgo: 'old' }), { now: 'proxy', start: 'offer', fresh: true })
  assert.deepEqual(decideNegotiate({ ...base, peer: 'failed', iceChanged: true }), { now: 'proxy', start: 'offer', fresh: true })
})

test('without WebRTC or without an own token nothing starts', () => {
  assert.deepEqual(decideNegotiate({ ...base, pcAvailable: false }), { now: 'proxy', start: 'none', fresh: false })
  assert.equal(decideNegotiate({ ...base, creates: 'unknown', asks: 'connect' }).now, 'fail')
})

test('an open channel is used; one being negotiated is not started twice', () => {
  assert.equal(decideNegotiate({ ...base, peer: 'open' }).now, 'direct')
  assert.deepEqual(decideNegotiate({ ...base, peer: 'negotiating' }), { now: 'proxy', start: 'none', fresh: false })
})
