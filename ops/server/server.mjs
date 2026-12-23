import express from 'express'
import { constants, existsSync, lstatSync, mkdirSync, accessSync, readFileSync } from 'node:fs'
import http from 'node:http'
import { isIP } from 'node:net'
import * as path from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { fileURLToPath } from 'node:url'
import { openCatalog } from './kv.mjs'
import { onRequest as records } from '../../functions/image-records/index.js'
import { onRequest as asset } from '../../functions/_asset-entry.js'

const root = fileURLToPath(new URL('../../', import.meta.url))
const { version } = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'))
const BODY_LIMIT = 2 * 1024 * 1024
const gate = (res, code) => {
  res.statusCode = code
  res.setHeader('cache-control', 'no-store')
  res.end()
}

function minimumSecret(env, name, length) {
  if (!env[name] || env[name].length < length || /^replace[_-]/i.test(env[name])) {
    throw new Error('Missing or invalid ' + name)
  }
}

export function loadServerConfig(env) {
  const raw = String(env.BASE_IMG_URL || '')
  if (!raw) throw new Error('BASE_IMG_URL must be the canonical HTTPS root')
  const site = new URL(raw)
  if (site.protocol !== 'https:' || site.username || site.password || site.pathname !== '/' || site.search || site.hash) {
    throw new Error('BASE_IMG_URL must be the canonical HTTPS root')
  }
  minimumSecret(env, 'SITE_PASSWORD', 12)
  minimumSecret(env, 'AUTH_SECRET', 32)
  if (env.PUBLIC_IMAGE_LINKS === '1') minimumSecret(env, 'IMAGE_REGISTRY_SECRET', 32)
  if (env.PUBLIC_IMAGE_LINKS === '1' && (!env.SLUG_IMG || !env.TOKEN_IMG)) throw new Error('Managed CNB assets need a configured repository')
  if (env.CNB_ASSET_READ_MODE === 'private-api') {
    minimumSecret(env, 'CNB_READ_TOKEN', 32)
    if (env.PUBLIC_IMAGE_LINKS !== '1') throw new Error('Private CNB requires managed public links')
  }
  if (env.CNB_PRIVATE_ORIGIN_TRANSPORT === 'cloud') throw new Error('Self-hosted mode must use a direct CNB origin')
  if (env.BACKUP_ORIGIN) {
    const backup = new URL(env.BACKUP_ORIGIN)
    if (backup.protocol !== 'https:' || backup.origin === site.origin ||
        backup.username || backup.password || backup.pathname !== '/' || backup.search || backup.hash || (backup.port && backup.port !== '443')) {
      throw new Error('BACKUP_ORIGIN must be an independent HTTPS root')
    }
    minimumSecret(env, 'BACKUP_ORIGIN_SECRET', 32)
    minimumSecret(env, 'BACKUP_SYNC_SECRET', 32)
  }
  const port = Number(env.PORT || 8789)
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('Invalid listen port')
  const dbPath = String(env.IMGBED_CATALOG_PATH || '')
  if (!path.isAbsolute(dbPath) || path.extname(dbPath) !== '.sqlite') throw new Error('An absolute IMGBED_CATALOG_PATH is required')
  return {site, port, dbPath}
}

function normalizeClient(req) {
  const proxy = req.headers['x-imgbed-client-ip']
  const ip = typeof proxy === 'string' && isIP(proxy) ? proxy : req.socket.remoteAddress || '127.0.0.1'
  delete req.headers['eo-client-ip']
  delete req.headers['x-forwarded-for']
  delete req.headers.forwarded
  delete req.headers['x-imgbed-client-ip']
  req.headers['eo-client-ip'] = ip
}

async function asRequest(req, url) {
  const headers = new Headers()
  for (const [name, raw] of Object.entries(req.headers)) {
    if (typeof raw === 'string') headers.set(name, raw)
    else if (Array.isArray(raw)) headers.set(name, raw.join(','))
  }
  const method = req.method || 'GET'
  if (method === 'GET' || method === 'HEAD') return new Request(url,{method,headers})
  const chunks = []
  let bytes = 0
  for await (const chunk of req.iterator({destroyOnReturn:false})) {
    bytes += chunk.length
    if (bytes > BODY_LIMIT) { req.resume(); return null }
    chunks.push(chunk)
  }
  return new Request(url,{method,headers,body:bytes ? Buffer.concat(chunks) : undefined})
}

async function answer(res, output, method) {
  res.statusCode = output.status
  for (const [name, value] of output.headers) res.setHeader(name,value)
  if (!output.body || method === 'HEAD') { res.end(); return }
  await pipeline(Readable.fromWeb(output.body),res)
}

export async function startStandalone(env = process.env) {
  const {site, port, dbPath} = loadServerConfig(env)
  const publicRoot = path.join(root,'dist')
  accessSync(path.join(publicRoot,'index.html'),constants.R_OK)
  if (!existsSync(dbPath) && env.IMGBED_ALLOW_EMPTY_CATALOG !== '1') throw new Error('Catalog missing; explicitly initialize an empty isolated instance or restore its database first')
  mkdirSync(path.dirname(dbPath),{recursive:true,mode:0o700})
  if (existsSync(dbPath) && !lstatSync(dbPath).isFile()) throw new Error('Catalog must be a regular file')
  const catalog = openCatalog(dbPath)
  const internal = 'http://127.0.0.1:' + port
  const runtimeEnv = {
    ...env, IMGBED_SELF_HOSTED:'1', IMGBED_INTERNAL_ORIGIN:internal, ALLOW_LOCAL_S3:'0',
    BASE_IMG_URL:site.origin, DEBUG_LOG:'',
  }
  Object.assign(process.env,runtimeEnv)
  globalThis.IMG_RECORDS_KV = catalog.kv
  let api
  try { api = (await import('../../dist-server/api.mjs')).default } catch (error) { catalog.close(); throw error }
  const app = express()
  app.disable('x-powered-by')
  app.use((req,res,next) => {
    const host = req.headers.host
    if (host !== site.host && host !== '127.0.0.1:' + port) return gate(res,421)
    if (!req.url?.startsWith('/') || req.url.startsWith('//')) return gate(res,400)
    normalizeClient(req)
    res.setHeader('x-content-type-options','nosniff')
    res.setHeader('x-frame-options','DENY')
    next()
  })
  app.get('/healthz', (_req,res) => {
    try {
      const ok = catalog.health()
      res.set('cache-control','no-store').status(ok ? 200 : 503).json({ok,version})
    } catch { gate(res,503) }
  })
  app.use('/api', (_req,res,next) => { res.set('cache-control','no-store'); next() },api)

  // Preserve the old KV operations while serializing the catalog mutations in this single process.
  // The signed internal read must be allowed during a purge that calls back into the Node API.
  let catalogTail = Promise.resolve()
  app.use(async (req,res,next) => {
    const url = new URL(req.url,site)
    const isRecords = url.pathname === '/image-records'
    const isAsset = /^\/[ito]\//.test(url.pathname)
    if (!isRecords && !isAsset) return next()
    try {
      const request = await asRequest(req,url)
      if (!request) return gate(res,413)
      const run = () => (isRecords ? records : asset)({request,env:runtimeEnv})
      const internalRead = isRecords && request.method === 'GET' && url.searchParams.get('storage-internal') === '1'
      const ordered = isRecords && !internalRead
      const result = ordered ? catalogTail.then(run) : run()
      if (ordered) catalogTail = result.catch(() => {})
      await answer(res,await result,request.method)
    } catch {
      if (!res.headersSent) gate(res,500)
      else if (!res.destroyed) res.destroy()
    }
  })
  app.use(express.static(publicRoot,{
    dotfiles:'deny', redirect:false, fallthrough:true,
    setHeaders(res,filename) {
      res.setHeader('cache-control',filename.includes(path.sep + 'assets' + path.sep) && /-[A-Za-z0-9_-]{8,}\.[^.]+$/.test(path.basename(filename))
        ? 'public, max-age=31536000, immutable' : 'no-cache')
    },
  }))
  app.get(/^\/(?:upload|login|admin(?:\/(?:settings|backup|storage))?|settings|backup|storage|gallery|orphan)?\/?$/, (_req,res) => {
    res.set('cache-control','no-cache').sendFile(path.join(publicRoot,'index.html'))
  })
  app.use((_req,res) => gate(res,404))
  const server = http.createServer({headersTimeout:15000, requestTimeout:90000},app)
  try {
    await new Promise((resolve,reject) => {
      server.once('error',reject)
      server.listen(port,'127.0.0.1',() => { server.off('error',reject); resolve() })
    })
  } catch (error) {
    catalog.close()
    throw error
  }
  return {
    server,
    close: async () => {
      await new Promise((resolve,reject) => server.close(error => error ? reject(error) : resolve()))
      await catalogTail
      catalog.close()
      if (globalThis.IMG_RECORDS_KV === catalog.kv) delete globalThis.IMG_RECORDS_KV
    },
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.umask(0o077)
  try {
    const service = await startStandalone()
    console.log('Imgbed standalone listening on loopback')
    let closing = false
    const close = () => {
      if (closing) return
      closing = true
      service.close().then(() => {process.exitCode = 0},() => {process.exitCode = 1})
    }
    process.once('SIGINT',close)
    process.once('SIGTERM',close)
  } catch (error) {
    const defined = /^(Missing or invalid [A-Z_]+|BASE_IMG_URL must be the canonical HTTPS root|An absolute IMGBED_CATALOG_PATH is required|Catalog missing; .+|Catalog integrity check failed|Imgbed .+)$/
    console.error(defined.test(error.message) ? error.message : 'Imgbed startup failed; check built artifacts, catalog, listen port and service configuration.')
    process.exitCode = 1
  }
}
