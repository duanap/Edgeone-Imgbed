// Local-only smoke using the actual Express upload, Edge handler and in-memory KV.
// Only loopback is opened; all CNB and backup data are generated fixtures.
import assert from 'node:assert/strict'
import http from 'node:http'
import { once } from 'node:events'
import { readFile } from 'node:fs/promises'
import { join, basename } from 'node:path'
import { smokeBrowser } from './_headless-backup-smoke.mjs'
import { runPreflight, stagingTarget } from './staging-preflight.mjs'
import { createServer } from 'vite'
import { onRequest as edgeRecords } from '../functions/image-records/index.js'
import { onRequest as edgeAsset } from '../functions/_asset-entry.js'

const secret = 'only-local-drill-not-used-as-credentials'
const registrySecret = secret + '-registry'
const workerSecret = secret + '-worker'
const standbySecret = secret + '-standby'
const readSecret = secret + '-readonly'
const privateCnb = process.argv.includes('--private-cnb')
Object.assign(process.env, {
  SLUG_IMG: 'mock-owner/mock-repo', TOKEN_IMG: secret, AUTH_SECRET: secret,
  SITE_PASSWORD: secret, PICGO_TOKEN: secret, PUBLIC_IMAGE_LINKS: '1',
  IMAGE_REGISTRY_SECRET: registrySecret, BACKUP_SYNC_SECRET: workerSecret, BACKUP_WORKER_JOBS: '1',
  BACKUP_ORIGIN: 'https://backup.example.invalid', BACKUP_ORIGIN_SECRET: standbySecret,
  CNB_ASSET_READ_MODE: privateCnb ? 'private-api' : 'public', CNB_READ_TOKEN: privateCnb ? readSecret : '',
})
const kv = new Map()
globalThis.IMG_RECORDS_KV = {
  async get(key, o) {
    const val = kv.get(key)
    return val === undefined ? null : o?.type === 'json' ? JSON.parse(val) : val
  },
  async put(key, val) { kv.set(key, String(val)) },
  async delete(key) { kv.delete(key) },
  async list(o) { return { complete: true, keys: [...kv.keys()].filter(k => k.startsWith(o?.prefix || '')).map(key => ({ key })) } },
}
const uploads = new Map()
const standby = new Map()
let primaryFailed = false
let writes = 0
let primaryReads = 0
let backupReads = 0
const originalFetch = fetch
globalThis.fetch = async function wrapped(input, config) {
  const url = new URL(input instanceof Request ? input.url : input)
  if (url.hostname === 'api.cnb.cool' && url.pathname.endsWith('/-/upload/imgs')) {
    let { name } = JSON.parse(config.body)
    if (privateCnb) {
      assert.equal(config.headers.Authorization, 'Bearer ' + secret)
      name = 'qa_' + String(writes).padStart(4,'0') + '/opaque.png'
    }
    return Response.json({
      assets: { path: 'mock-owner/mock-repo/-/imgs/' + name },
      upload_url: 'https://upload.example.invalid/' + name,
    })
  }
  if (url.hostname === 'upload.example.invalid' && config?.method === 'PUT') {
    writes++
    uploads.set(url.pathname.slice(1), Uint8Array.from(config.body))
    return new Response(null, { status: 201 })
  }
  if (url.hostname === 'cnb.cool' || url.hostname === 'api.cnb.cool') {
    assert.equal(url.hostname, privateCnb ? 'api.cnb.cool' : 'cnb.cool')
    assert.equal(url.pathname.startsWith('/mock-owner/mock-repo/-/imgs/'), true)
    if (privateCnb) {
      assert.equal(config.headers.Authorization, 'Bearer ' + readSecret)
      assert.equal(config.redirect, 'manual')
    }
    primaryReads++
    if (primaryFailed) return new Response(null, { status: 503 })
    const bytes = uploads.get(url.pathname.split('/-/imgs/')[1])
    return bytes ? new Response(bytes, { headers: { 'content-type': 'image/png' } }) : new Response(null, { status: 404 })
  }
  if (url.hostname === 'backup.example.invalid') {
    backupReads++
    assert.equal(config.headers.Authorization, 'Bearer ' + standbySecret)
    const suffix = url.pathname.replace('/backup', '')
    for (const [key, value] of kv) {
      if (!key.startsWith('image_p_')) continue
      for (const asset of Object.values(JSON.parse(value).managed?.assets ?? {})) {
        if (asset.path === suffix) {
          const bytes = standby.get(asset.path)
          if (bytes) return new Response(bytes, { headers: { 'content-type': 'image/png' } })
        }
      }
    }
    return new Response(null, { status: 404 })
  }
  assert.equal(url.hostname, '127.0.0.1', 'no production requests are permitted')
  return originalFetch(input, config)
}
const vite = await createServer({ appType: 'custom', server: { middlewareMode: true, hmr: false }, optimizeDeps: { noDiscovery: true, include: [] } })
let nodeApp
const server = http.createServer(async (incoming, outgoing) => {
  try {
    if (incoming.url.startsWith('/api/')) {
      incoming.url = incoming.url.slice(4)
      return nodeApp(incoming, outgoing)
    }
    const pathname = new URL(incoming.url, 'http://127.0.0.1').pathname
    if (incoming.method === 'GET' && ((pathname === '/' || pathname === '/backup') || /^\/assets\/[\w.-]+$/.test(pathname))) {
      const isPage = (pathname === '/' || pathname === '/backup')
      const type = isPage ? 'text/html' : pathname.endsWith('.css') ? 'text/css' : 'text/javascript'
      const file = await readFile(isPage ? join('dist', 'index.html') : join('dist', 'assets', basename(pathname)))
      outgoing.writeHead(200, { 'content-type': type })
      outgoing.end(file)
      return
    }
    const from = []
    for await (const c of incoming) from.push(c)
    const body = Buffer.concat(from)
    const request = new Request(process.env.BASE_IMG_URL.replace(/\/$/, '') + incoming.url, {
      method: incoming.method, headers: incoming.headers, ...(body.length ? { body } : {}),
    })
    const onRequest = request.url.includes('/image-records') ? edgeRecords : edgeAsset
    const response = await onRequest({ request, env: process.env })
    outgoing.writeHead(response.status, Object.fromEntries(response.headers))
    outgoing.end(Buffer.from(await response.arrayBuffer()))
  } catch { outgoing.statusCode = 500; outgoing.end() }
})
server.listen(0, '127.0.0.1')
await once(server, 'listening')
process.env.BASE_IMG_URL = 'http://127.0.0.1:' + server.address().port + '/'
try {
  nodeApp = (await vite.ssrLoadModule('/node-functions/api/[[default]].ts')).default
  assert.throws(() => stagingTarget('https://custom.example.invalid/', { expectedHost: 'custom.example.invalid' }))
  assert.equal(stagingTarget('https://assets-staging-demo-test.edgeone.run/', { expectedHost: 'assets-staging-demo-test.edgeone.run' }).hostname, 'assets-staging-demo-test.edgeone.run')
  assert.throws(() => stagingTarget('https://edgeone.app/', { expectedHost: 'edgeone.app' }))
  assert.throws(() => stagingTarget('https://assets-staging-demo.edgeone.app/?secret=1',
    { expectedHost: 'assets-staging-demo.edgeone.app' }))
  assert.throws(() => stagingTarget('http://localhost:9876/', { local: true }))
  const localReadOnly = await runPreflight(process.env.BASE_IMG_URL, { local: true, fetcher: originalFetch })
  assert.equal(localReadOnly.pass, true, JSON.stringify(localReadOnly))
  console.log('Read-only staging preflight fixture: ' + localReadOnly.checks.length + ' checks passed')
  const api = (path, options) => fetch(new URL(path, process.env.BASE_IMG_URL), options)
  const auth = await api('/api/auth/verify', { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ password: secret }) }).then(res => res.json())
  assert.equal(auth.code, 0)
  const authHeader = { authorization: 'Bearer ' + auth.data.token }
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==', 'base64')
  const multi = () => {
    const form = new FormData()
    form.set('file', new Blob([png], { type: 'image/png' }), 'sample.png')
    form.set('thumbnail', new Blob([png], { type: 'image/png' }), 'thumb.png')
    form.set('original', new Blob([png], { type: 'image/png' }), 'original.png')
    return form
  }
  const web = await api('/api/upload/img', { method: 'POST',
    headers: { ...authHeader, 'idempotency-key': 'local-form-input-1234' }, body: multi() }).then(res => res.json())
  assert.equal(web.code, 0, JSON.stringify(web))
  assert.equal(writes, 3)
  const repeat = await api('/api/upload/img', { method: 'POST',
    headers: { ...authHeader, 'idempotency-key': 'local-form-input-1234' }, body: multi() }).then(res => res.json())
  assert.equal(repeat.data.url, web.data.url)
  assert.equal(writes, 3)
  const list = () => api('/image-records?limit=20', { headers: authHeader }).then(res => res.json())
  assert.equal((await list()).data.records.length, 1, 'browser never needs to post a record')
  const imageUrl = new URL(web.data.url)
  assert.match(imageUrl.pathname, /^\/i\/\d{4}\/\d\d\/p_/)
  assert.deepEqual(Buffer.from(await (await fetch(imageUrl)).arrayBuffer()), png)
  const picgo = new FormData()
  picgo.set('file', new Blob([png], { type: 'image/png' }), 'picgo.png')
  const picgoResult = await api('/api/upload/picgo', { method: 'POST',
    headers: { authorization: 'Basic ' + Buffer.from('api:' + secret).toString('base64') },
    body: picgo }).then(res => res.json())
  assert.equal(picgoResult.success, true)
  assert.equal((await list()).data.records.length, 2)
  const syncApi = '/image-records?backup-sync=1'
  primaryFailed = true
  assert.equal((await fetch(imageUrl)).status, 503)
  assert.equal(backupReads, 0)
  const syncHeaders = { authorization: 'Bearer ' + workerSecret, 'content-type': 'application/json' }
  const manifest = await api(syncApi, { headers: syncHeaders }).then(res => res.json())
  const matching = manifest.data.files.find(file => file.path === imageUrl.pathname)
  assert.ok(matching)
  standby.set(matching.path, Uint8Array.from(uploads.get(matching.source)))
  assert.equal((await api(syncApi, { method: 'POST', headers: syncHeaders,
    body: JSON.stringify({ path: matching.path, sha256: matching.sha256 }) })).status, 200)
  assert.deepEqual(Buffer.from(await (await fetch(imageUrl)).arrayBuffer()), png)
  assert.equal(backupReads, 1)
  primaryFailed = false
  assert.equal((await fetch(imageUrl)).status, 200)
  assert.equal(backupReads, 1)
  assert.ok(primaryReads > 1)
  // A missing single object has a durable, independently retained standby.
  uploads.delete(matching.source)
  if (privateCnb) {
    // A private-provider 404 can mask denied access and must not use backup.
    assert.equal((await fetch(imageUrl)).status, 404)
    assert.equal(backupReads, 1)
  } else {
    assert.deepEqual(Buffer.from(await (await fetch(imageUrl)).arrayBuffer()), png)
    assert.equal(backupReads, 2)
  }
  uploads.set(matching.source, Uint8Array.from(standby.get(matching.path)))
  assert.deepEqual(Buffer.from(await (await fetch(imageUrl)).arrayBuffer()), png)
  const backupReadsBeforeRemoval = privateCnb ? 1 : 2
  assert.equal(backupReads, backupReadsBeforeRemoval)
  assert.equal((await api('/image-records?id=' + web.data.recordId, { method: 'DELETE', headers: authHeader })).status, 200)
  primaryFailed = true
  assert.equal((await fetch(imageUrl)).status, 404)
  assert.equal(backupReads, backupReadsBeforeRemoval)
  assert.equal((await api('/api/img/' + matching.source)).status, 404)
  const erase = (target) => api('/api/file/delete-cnb', { method: 'POST',
    headers: { ...authHeader, 'content-type': 'application/json' },
    body: JSON.stringify({ paths: [target] }) })
  assert.equal((await erase(matching.path)).status, 409)
  if (privateCnb) {
    const outcome = await (await erase(matching.source)).json()
    assert.equal(outcome.data.ok.length, 0)
    assert.equal(uploads.has(matching.source), true)
  } else {
    assert.equal((await erase(matching.source)).status, 409)
  }
  assert.equal((await api('/image-records?id=' + web.data.recordId, { method: 'PUT', headers: authHeader })).status, 200)
  assert.equal((await fetch(imageUrl)).status, 200)
  assert.equal((await api('/image-records?backup-admin=1')).status, 401)
  const adminUrl = '/image-records?backup-admin=1'
  const jobUrl = syncApi + '&job=1'
  const queueUrl = adminUrl + '&job=verify'
  const postJob = (body, headers = syncHeaders) => api(jobUrl, { method: 'POST', headers, body: JSON.stringify(body) })
  assert.equal((await api(queueUrl, { method: 'POST', headers: syncHeaders })).status, 401)
  assert.equal((await api(queueUrl, { method: 'POST', headers: authHeader })).status, 409)
  assert.equal((await postJob({ action: 'take' }, authHeader)).status, 401)
  assert.equal((await postJob({ action: 'take' }).then(res => res.json())).data.job, null)
  assert.equal((await api(queueUrl, { method: 'POST', headers: authHeader })).status, 202)
  const admin = () => api(adminUrl, { headers: authHeader }).then(res => res.json())
  assert.equal((await admin()).data.job.state, 'queued')
  const { job } = (await postJob({ action: 'take' }).then(res => res.json())).data
  assert.equal(job.state, 'running')
  assert.equal((await postJob({ action: 'finish', id: 'invalid', issues: 0 })).status, 409)
  assert.equal((await requestExport()).data.records.length, 2)
  async function requestExport() {
    const payload = await api(adminUrl + '&export=1', { headers: authHeader }).then(res => res.json())
    assert.ok(payload.data.records.every(row => row.assets.every(a => !Object.hasOwn(a, 'origin'))))
    assert.ok(!JSON.stringify(payload).includes(workerSecret))
    return payload
  }
  assert.equal((await postJob({ action: 'finish', id: job.id, issues: 0 })).status, 200)
  assert.equal((await admin()).data.job.state, 'done')
  const registryHeaders = { ...syncHeaders, authorization: 'Bearer ' + registrySecret }
  const registryUrl = '/image-records?registry=1&id=' + web.data.recordId
  const snapshot = await api(registryUrl, { headers: registryHeaders }).then(res => res.json())
  assert.equal(snapshot.code, 0)
  assert.equal((await api(registryUrl, { method: 'PUT', headers: registryHeaders,
    body: JSON.stringify({ ...snapshot.data, public: false }) })).status, 409)
  const savedRecord = kv.get('image_' + web.data.recordId)
  kv.delete('image_' + web.data.recordId)
  assert.equal((await fetch(imageUrl)).status, 404)
  assert.equal((await api(registryUrl, { method: 'PUT', headers: registryHeaders,
    body: JSON.stringify({ ...snapshot.data, name: JSON.parse(savedRecord).name }) })).status, 201)
  primaryFailed = false
  assert.equal((await fetch(imageUrl)).status, 200)
  if (process.env.IMGBED_TEST_BROWSER) await smokeBrowser(process.env.IMGBED_TEST_BROWSER,
    process.env.BASE_IMG_URL, auth.data.token, originalFetch)
  console.log((privateCnb ? 'Private CNB' : 'Public CNB') + ' local app drill passed: web and PicGo, no browser registration, idempotency, same URL, verified standby, failback, tombstone, legacy guard, restore.')
} finally {
  globalThis.fetch = originalFetch
  await new Promise(resolve => {
    server.close(resolve)
    server.closeAllConnections()
  })
  await vite.close()
}
// This single-purpose CLI is complete; Chromium/Undici may retain idle handles on Windows.
process.exit(0)
