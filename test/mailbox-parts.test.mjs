import './_env.mjs'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { postToMailbox, fetchFromMailbox, MAILBOX_PART_BYTES } from '../src/mailbox.js'

// EL BUZÓN EN PARTES (dueño, 2026-12-15: pasar de 512 MB). Hasta MAILBOX_PART_BYTES, un objeto;
// más, una URL firmada y un cifrado por parte.

function bucket () {
  const store = new Map()
  let n = 0
  const transport = { mailbox: async () => { const k = `o${n++}`; return { put: `https://box.example/put/${k}`, get: `https://box.example/${k}`, expires: 1000 + n } } }
  const fetchImpl = async (url, init) => {
    const k = String(url).split('/').pop()
    if (init?.method === 'PUT') { store.set(k, new Uint8Array(init.body)); return { ok: true, status: 200 } }
    const b = store.get(k)
    return b ? { ok: true, status: 200, arrayBuffer: async () => b.slice().buffer } : { ok: false, status: 404 }
  }
  return { store, transport, fetchImpl }
}
const unpack = (b) => b

test('hasta una parte, un solo objeto como siempre', async () => {
  const { store, transport, fetchImpl } = bucket()
  const data = new Uint8Array(1000).fill(7)
  const notice = await postToMailbox(transport, data, { fetchImpl })
  assert.equal(store.size, 1)
  assert.equal(typeof notice.get, 'string')
  assert.equal(notice.parts, undefined)
  assert.deepEqual(await fetchFromMailbox(notice, { fetchImpl, unpack }), data)
})

test('más de una parte: un objeto por parte, y se rearma entero', async () => {
  const { store, transport, fetchImpl } = bucket()
  const data = new Uint8Array(MAILBOX_PART_BYTES * 2 + 5)
  for (let i = 0; i < data.length; i += 4096) data[i] = i & 0xff
  const notice = await postToMailbox(transport, data, { fetchImpl, id: 'm1' })
  assert.equal(store.size, 3)
  assert.equal(notice.parts.length, 3)
  assert.equal(notice.id, 'm1')
  assert.equal(notice.expires, 1001, 'caduca con la primera parte que caduque')
  const seen = []
  const got = await fetchFromMailbox(notice, { fetchImpl, unpack, onProgress: (g, of) => seen.push([g, of]) })
  assert.equal(got.length, data.length)
  assert.ok(Buffer.from(got).equals(Buffer.from(data)))
  assert.equal(seen.at(-1)[0], notice.size, 'el progreso cuenta todas las partes')
})

test('partes cambiadas de sitio o una de menos: no abre', async () => {
  const { transport, fetchImpl } = bucket()
  const data = new Uint8Array(MAILBOX_PART_BYTES * 2 + 5)
  const notice = await postToMailbox(transport, data, { fetchImpl })
  const swapped = { ...notice, parts: [notice.parts[1], notice.parts[0], notice.parts[2]] }
  await assert.rejects(fetchFromMailbox(swapped, { fetchImpl, unpack }), (e) => e.code === 'mailbox-bad-content')
  const short = { ...notice, parts: notice.parts.slice(0, 2), size: notice.parts[0].size + notice.parts[1].size }
  await assert.rejects(fetchFromMailbox(short, { fetchImpl, unpack }), (e) => e.code === 'mailbox-bad-content')
  await assert.rejects(fetchFromMailbox({ ...notice, size: notice.size + 1 }, { fetchImpl, unpack }), (e) => e.code === 'mailbox-bad-notice')
})
