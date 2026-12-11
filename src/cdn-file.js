/**
 * EL CDN DE LA CUENTA EN DISCO (Node). Lo usa todo aparato Node (dueño, 2026-12-11: la bóveda, la
 * terminal): lo que guarda tiene que sobrevivir a un reinicio, porque reiniciar el agente era una
 * de las formas de perder un mensaje.
 *
 * Un archivo por sobre y destinatario: `<dir>/<id del destinatario>/<huella>`. Dentro, 4 bytes con
 * el largo de la cabecera, la cabecera en JSON (`to`, `app`, `ts`, `bin` y `from` si lo guardó por recibirlo) y el cable tal cual. Lo
 * guardado son SOBRES SELLADOS: no hay nada en claro que leer, pero la carpeta es solo del usuario
 * igual (0700 / 0600), como el resto de lo del agente.
 *
 * Contrato del almacén: `CdnStore` en cdn.js.
 */
import fs from 'node:fs/promises'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { CDN_KEEP_MS, CDN_MAX_BYTES } from './cdn.js'

/** @param {string} to */
const dirId = (to) => createHash('sha256').update(to).digest('hex').slice(0, 32)

/** @param {string} h */
const isHash = (h) => /^[0-9a-f]{32}$/.test(h)

/**
 * @param {string} dir carpeta propia del CDN (se crea si no existe)
 * @param {{ keepMs?: number, maxBytes?: number }} [opts]
 * @returns {import('./cdn.js').CdnStore}
 */
export function fileCdnStore (dir, { keepMs = CDN_KEEP_MS, maxBytes = CDN_MAX_BYTES } = {}) {
  if (typeof dir !== 'string' || !path.isAbsolute(dir)) throw new Error('fileCdnStore: dir must be an absolute path')
  const fileOf = (/** @type {string} */ to, /** @type {string} */ h) => path.join(dir, dirId(to), h)

  /** @param {string} file @returns {Promise<import('./cdn.js').CdnItem>} */
  const read = async (file) => {
    const buf = await fs.readFile(file)
    const n = buf.readUInt32BE(0)
    const head = JSON.parse(buf.subarray(4, 4 + n).toString('utf8'))
    const body = buf.subarray(4 + n)
    return { h: path.basename(file), to: head.to, app: head.app ?? null, ts: head.ts, wire: head.bin ? new Uint8Array(body) : body.toString('utf8'), ...(head.from ? { from: head.from } : {}) }
  }

  /** Todos los archivos, con su fecha y tamaño. */
  const all = async () => {
    /** @type {Array<{ file: string, ts: number, size: number }>} */
    const out = []
    let subs = []
    try { subs = await fs.readdir(dir) } catch (e) { if (/** @type {any} */ (e).code === 'ENOENT') return out; throw e }
    for (const s of subs) {
      for (const h of await fs.readdir(path.join(dir, s))) {
        if (!isHash(h)) continue
        const file = path.join(dir, s, h)
        const st = await fs.stat(file)
        out.push({ file, ts: st.mtimeMs, size: st.size })
      }
    }
    return out
  }

  return {
    async put (item) {
      const file = fileOf(item.to, item.h)
      await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 })
      const bin = typeof item.wire !== 'string'
      const head = Buffer.from(JSON.stringify({ to: item.to, app: item.app ?? null, ts: item.ts, bin, ...(item.from ? { from: item.from } : {}) }), 'utf8')
      const len = Buffer.alloc(4)
      len.writeUInt32BE(head.length, 0)
      const body = bin ? Buffer.from(/** @type {Uint8Array} */ (item.wire)) : Buffer.from(/** @type {string} */ (item.wire), 'utf8')
      // A un temporal y renombrar: un archivo a medio escribir no se ofrece nunca.
      const tmp = file + '.tmp'
      await fs.writeFile(tmp, Buffer.concat([len, head, body]), { mode: 0o600 })
      await fs.rename(tmp, file)
      // La fecha del archivo es la del sobre: es lo que mira `prune` sin abrirlo.
      await fs.utimes(file, new Date(item.ts), new Date(item.ts))
    },
    async list (to, app, now = Date.now()) {
      const sub = path.join(dir, dirId(to))
      let names = []
      try { names = await fs.readdir(sub) } catch (e) { if (/** @type {any} */ (e).code === 'ENOENT') return []; throw e }
      const out = []
      for (const h of names) {
        if (!isHash(h)) continue
        const it = await read(path.join(sub, h))
        if (it.to === to && (app === null || it.app === app) && now - it.ts < keepMs) out.push({ h, ts: it.ts })
      }
      return out.sort((a, b) => a.ts - b.ts)
    },
    async get (to, h) {
      if (!isHash(h)) return null
      try {
        const it = await read(fileOf(to, h))
        return it.to === to && Date.now() - it.ts < keepMs ? it : null
      } catch (e) { if (/** @type {any} */ (e).code === 'ENOENT') return null; throw e }
    },
    async drop (to, hashes) {
      for (const h of hashes) {
        if (!isHash(h)) continue
        await fs.rm(fileOf(to, h), { force: true })
      }
    },
    async prune (now = Date.now()) {
      const files = (await all()).sort((a, b) => a.ts - b.ts)
      let total = files.reduce((s, f) => s + f.size, 0)
      for (const f of files) {
        if (now - f.ts < keepMs && total <= maxBytes) continue
        await fs.rm(f.file, { force: true })
        total -= f.size
      }
    }
  }
}
