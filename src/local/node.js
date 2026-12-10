/**
 * EL ADAPTADOR DEL SOCKET LOCAL EN NODE (docs/socket-local.md): sockets Unix, y en Windows
 * tuberías con nombre.
 *
 * La carpeta es lo que separa a un usuario de otro: solo la abre su dueño (0700), y si no es
 * así no se usa (se dice, no se arregla en silencio). En Windows las tuberías viven en un
 * espacio de toda la máquina, así que el nombre es aleatorio y se apunta en un archivo de la
 * carpeta del usuario. No hace falta más llave: la identidad la prueba la firma (manager.js).
 */
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'

/** Lo más largo que admite la ruta de un socket Unix (macOS: 104 bytes con el nulo). */
const MAX_SOCKET_PATH = 103

/** @typedef {import('./manager.js').Conn} Conn */
/** @typedef {import('./manager.js').LocalAdapter} LocalAdapter */

/** @param {NodeJS.Platform} platform */
export function localDir (platform = process.platform) {
  if (process.env.DOTRINO_LOCAL_DIR) return process.env.DOTRINO_LOCAL_DIR
  if (platform === 'win32') return path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'dotrino', 'local')
  if (process.env.XDG_RUNTIME_DIR) return path.join(process.env.XDG_RUNTIME_DIR, 'dotrino-local')
  return path.join(os.tmpdir(), `dotrino-local-${process.getuid?.() ?? 'u'}`)
}

/** La carpeta, creada y comprobada: mía y cerrada a los demás. @param {string} dir @param {NodeJS.Platform} platform */
function ensureDir (dir, platform) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  if (platform === 'win32') return
  const st = fs.lstatSync(dir)
  if (!st.isDirectory() || st.isSymbolicLink()) throw Object.assign(new Error(`local: ${dir} is not a directory`), { code: 'ELOCALDIR' })
  if (typeof process.getuid === 'function' && st.uid !== process.getuid()) throw Object.assign(new Error(`local: ${dir} belongs to another user`), { code: 'ELOCALDIR' })
  if ((st.mode & 0o077) !== 0) throw Object.assign(new Error(`local: ${dir} is open to other users (mode ${(st.mode & 0o777).toString(8)})`), { code: 'ELOCALDIR' })
}

/** @param {net.Socket} s @returns {Conn} */
function wrap (s) {
  /** @type {((b: Uint8Array) => void)[]} */
  const data = []
  /** @type {(() => void)[]} */
  const closes = []
  s.on('data', (b) => { for (const cb of data) cb(new Uint8Array(b.buffer, b.byteOffset, b.length)) })
  s.on('close', () => { for (const cb of closes) cb() })
  s.on('error', () => s.destroy())
  return {
    write: (b) => { if (!s.destroyed) s.write(b) },
    onData: (cb) => { data.push(cb) },
    onClose: (cb) => { closes.push(cb) },
    close: () => s.destroy(),
    // UN CANAL YA ABIERTO NO MANTIENE VIVO EL PROCESO: no es trabajo pendiente. Mientras se
    // saluda sí (se está esperando una respuesta), y lo que se escribe cuenta hasta que sale.
    idle: () => { s.unref() },
    pending: () => s.writableLength,
  }
}

/** @param {string} where @param {number} [ms] @returns {Promise<net.Socket>} */
function dial (where, ms = 1000) {
  return new Promise((resolve, reject) => {
    const s = net.createConnection(where)
    const t = setTimeout(() => { s.destroy(); reject(Object.assign(new Error('local: the socket did not answer'), { code: 'ETIMEDOUT' })) }, ms)
    s.once('connect', () => { clearTimeout(t); resolve(s) })
    s.once('error', (e) => { clearTimeout(t); reject(e) })
  })
}

/**
 * @param {{ dir?: string, platform?: NodeJS.Platform }} [o]
 * @returns {LocalAdapter}
 */
export function openLocalNode ({ dir, platform = process.platform } = {}) {
  const base = dir || localDir(platform)
  const win = platform === 'win32'
  /** @param {string} id */
  const sockPath = (id) => {
    const p = path.join(base, `${id}.sock`)
    if (Buffer.byteLength(p) > MAX_SOCKET_PATH) throw Object.assign(new Error(`local: socket path too long (${p}); set a shorter DOTRINO_LOCAL_DIR`), { code: 'ESOCKPATH' })
    return p
  }
  /** @param {string} id */
  const pipeFile = (id) => path.join(base, `${id}.pipe`)
  /** Dónde se marca para hablarle a `id`. @param {string} id */
  const where = (id) => win ? fs.readFileSync(pipeFile(id), 'utf8').trim() : sockPath(id)

  return {
    exists (id) {
      try {
        if (win) return fs.statSync(pipeFile(id)).isFile()
        return fs.statSync(sockPath(id)).isSocket()
      } catch (_) { return false }
    },

    async connect (id) { return wrap(await dial(where(id))) },

    async listen (id, onConn) {
      ensureDir(base, platform)
      const server = net.createServer((s) => onConn(wrap(s)))
      // Escuchar por si alguien de esta máquina llama no es razón para no terminar.
      server.unref()
      if (win) {
        const name = `\\\\.\\pipe\\dotrino-local-${crypto.randomBytes(16).toString('hex')}`
        await new Promise((resolve, reject) => { server.once('error', reject); server.listen(name, () => resolve(undefined)) })
        fs.writeFileSync(pipeFile(id), name, { mode: 0o600 })
        return {
          close: () => {
            server.close()
            try { if (fs.readFileSync(pipeFile(id), 'utf8').trim() === name) fs.unlinkSync(pipeFile(id)) } catch (_) {}
          },
        }
      }
      const file = sockPath(id)
      // UN SOCKET QUE YA ESTÁ: si contesta, es de otro proceso vivo con la misma llave y no se le
      // quita; si no contesta, lo dejó uno que murió y se borra.
      if (fs.existsSync(file)) {
        const alive = await dial(file, 300).then((s) => { s.destroy(); return true }, () => false)
        if (alive) throw Object.assign(new Error(`local: another process of this key already listens at ${file}`), { code: 'EADDRINUSE' })
        fs.unlinkSync(file)
      }
      await new Promise((resolve, reject) => { server.once('error', reject); server.listen(file, () => resolve(undefined)) })
      fs.chmodSync(file, 0o600)
      const ino = fs.statSync(file).ino
      return {
        close: () => {
          server.close()
          try { if (fs.statSync(file).ino === ino) fs.unlinkSync(file) } catch (_) {}
        },
      }
    },
  }
}
