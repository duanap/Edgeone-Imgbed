import { DatabaseSync } from 'node:sqlite'

const MAX_VALUE_BYTES = 2 * 1024 * 1024
const MAX_KEY_BYTES = 512
const KEY = /^[A-Za-z0-9_.:-]+$/

function checked(key) {
  if (typeof key !== 'string' || !KEY.test(key) || Buffer.byteLength(key) > MAX_KEY_BYTES) {
    throw new TypeError('Invalid catalog key')
  }
  return key
}

export function openCatalog(path) {
  const db = new DatabaseSync(path)
  db.exec(
    'PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; ' +
    'CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY NOT NULL, v TEXT NOT NULL) WITHOUT ROWID;',
  )
  const get = db.prepare('SELECT v FROM kv WHERE k = ?')
  const put = db.prepare('INSERT INTO kv (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v')
  const remove = db.prepare('DELETE FROM kv WHERE k = ?')
  const range = db.prepare('SELECT k FROM kv WHERE k > ? AND substr(k, 1, length(?)) = ? ORDER BY k LIMIT ?')
  const check = db.prepare('PRAGMA quick_check')
  const ping = db.prepare('SELECT 1 AS ok')
  let writes = 0
  const prune = db.prepare(
    "DELETE FROM kv WHERE k IN (SELECT k FROM kv WHERE k GLOB 'rl*' AND length(k) >= 10 " +
    "AND substr(k,-8) NOT GLOB '*[^0-9]*' AND CAST(substr(k,-8) AS INTEGER) < ? LIMIT 256)",
  )
  if (check.get().quick_check !== 'ok') {
    db.close()
    throw new Error('Catalog integrity check failed')
  }
  const kv = {
    async get(key, opts) {
      const raw = get.get(checked(key))?.v
      if (raw === undefined) return null
      return opts?.type === 'json' ? JSON.parse(raw) : raw
    },
    async put(key, value) {
      const raw = String(value)
      if (Buffer.byteLength(raw) > MAX_VALUE_BYTES) throw new RangeError('Catalog value is too large')
      put.run(checked(key), raw)
      if (++writes % 256 === 0) prune.run(Math.floor(Date.now() / 60_000) - 1440)
    },
    async delete(key) {
      remove.run(checked(key))
    },
    async list({ prefix = '', cursor = '', limit = 100 } = {}) {
      if (cursor !== '') checked(cursor)
      if (prefix !== '') checked(prefix)
      const count = Math.min(1000, Math.max(1, Number.isInteger(limit) ? limit : 100))
      const data = range.all(cursor, prefix, prefix, count + 1)
      const keys = data.slice(0, count).map(({k}) => ({key:k}))
      return { keys, cursor: keys.at(-1)?.key || cursor, complete: data.length <= count }
    },
  }
  return {
    kv,
    health: () => ping.get().ok === 1,
    close: () => db.close(),
  }
}
