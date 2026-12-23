import assert from 'node:assert/strict'
import { randomBytes, createHash } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { startStandalone, loadServerConfig } from './server.mjs'
import { openCatalog } from './kv.mjs'

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a9R4AAAAASUVORK5CYII=', 'base64')
const nonce = () => randomBytes(32).toString('hex')
const publicSite = 'https://imgbed.example.invalid'
const backupSite = 'https://spare.example.invalid'
const slug = 'fixture/assets'
const uploadSecret = nonce()
const readSecret = nonce()
const backupSecret = nonce()
const workerSecret = nonce()
const authSecret = nonce()
const sitePassword = nonce()
const picgoSecret = nonce()
const registrySecret = nonce()
function config(dir, port) {
  return {
    PORT:String(port), BASE_IMG_URL:publicSite, IMGBED_CATALOG_PATH:path.join(dir,'catalog.sqlite'),
    AUTH_SECRET:authSecret, SITE_PASSWORD:sitePassword, PICGO_TOKEN:picgoSecret, SLUG_IMG:slug,
    TOKEN_IMG:uploadSecret, CNB_READ_TOKEN:readSecret, IMAGE_REGISTRY_SECRET:registrySecret,
    BACKUP_ORIGIN:backupSite, BACKUP_ORIGIN_SECRET:backupSecret, BACKUP_SYNC_SECRET:workerSecret,
    CNB_ASSET_READ_MODE:'private-api', CNB_PRIVATE_ORIGIN_TRANSPORT:'direct', PUBLIC_IMAGE_LINKS:'1',
  }
}

async function portToUse() {
  const listener = net.createServer()
  await new Promise((resolve,reject) => listener.once('error',reject).listen(0,'127.0.0.1',resolve))
  const {port} = listener.address()
  await new Promise(resolve => listener.close(resolve))
  return port
}

test('SQLite pagination stays ordered and records survive reopen', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(),'imgbed-catalog-'))
  const filename = path.join(dir,'catalog.sqlite')
  try {
    let catalog = openCatalog(filename)
    try {
      await catalog.kv.put('image_beta','2')
      await catalog.kv.put('image_alpha','{"value":1}')
      await catalog.kv.put('other','3')
      assert.deepEqual(await catalog.kv.list({prefix:'image_',limit:1}),{
        cursor:'image_alpha',complete:false,keys:[{key:'image_alpha'}],
      })
      assert.deepEqual(await catalog.kv.list({prefix:'image_',cursor:'image_alpha',limit:1}),{
        cursor:'image_beta',complete:true,keys:[{key:'image_beta'}],
      })
    } finally { catalog.close() }
    catalog = openCatalog(filename)
    try {
      assert.deepEqual(await catalog.kv.get('image_alpha',{type:'json'}),{value:1})
      assert.equal(await catalog.kv.get('image_beta'),'2')
    } finally { catalog.close() }
  } finally { await rm(dir,{recursive:true,force:true}) }
})

test('isolated production entry: protected Web and PicGo, failover, recovery and restart', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(),'imgbed-server-'))
  const port = await portToUse()
  const env = config(dir, port)
  const originalFetch = globalThis.fetch
  const incoming = new Map()
  const standby = new Map()
  let metaWrites = 0
  let failPrimary = false
  let backupReads = 0
  const api = (route, opts) => originalFetch('http://127.0.0.1:' + port + route,{...opts,headers:{...opts?.headers,connection:'close'}})
  let runtime
  try {
    assert.throws(() => loadServerConfig({...env,SITE_PASSWORD:''}),/SITE_PASSWORD/)
    await assert.rejects(startStandalone(env),/Catalog missing/)
    globalThis.fetch = async (input,opts) => {
      const u = new URL(typeof input === 'object' && 'url' in input ? input.url : input)
      const headers = new Headers(opts?.headers)
      if (u.origin === 'http://127.0.0.1:' + port) return originalFetch(input,opts)
      if (u.hostname === 'api.cnb.cool' && u.pathname === '/' + slug + '/-/upload/imgs') {
        assert.equal(headers.get('authorization'),'Bearer ' + uploadSecret)
        const {name} = JSON.parse(opts.body)
        const object = 'fixture_' + ++metaWrites + '/' + name
        return Response.json({assets:{path:slug + '/-/imgs/' + object},upload_url:'https://upload.example.invalid/' + object})
      }
      if (u.hostname === 'upload.example.invalid' && opts?.method === 'PUT') {
        incoming.set(u.pathname.slice(1),Buffer.from(opts.body))
        return new Response(null,{status:200})
      }
      if (u.hostname === 'api.cnb.cool' && u.pathname.startsWith('/' + slug + '/-/imgs/')) {
        assert.equal(headers.get('authorization'),'Bearer ' + readSecret)
        if (failPrimary) return new Response(null,{status:503})
        const data = incoming.get(u.pathname.split('/-/imgs/')[1])
        return data ? new Response(data,{headers:{'content-type':'image/png'}}) : new Response(null,{status:404})
      }
      if (u.origin === backupSite) {
        assert.equal(headers.get('authorization'),'Bearer ' + backupSecret)
        backupReads++
        const data = standby.get(u.pathname)
        return data ? new Response(data,{headers:{'content-type':'image/png'}}) : new Response(null,{status:404})
      }
      throw new Error('Unexpected non-fixture network request')
    }
    runtime = await startStandalone({...env,IMGBED_ALLOW_EMPTY_CATALOG:'1'})
    assert.equal(runtime.server.address().address,'127.0.0.1')
    assert.equal((await api('/healthz')).status,200)
    assert.equal((await api('/orphan')).status,200)
    assert.equal((await api('/outside.js')).status,404)
    assert.equal((await api('/image-records')).status,401)
    assert.equal((await api('/api/upload/picgo',{method:'POST'})).status,401)
    const session = await api('/api/auth/verify',{
      method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({password:sitePassword}),
    })
    assert.equal(session.status,200)
    assert.equal(session.headers.get('cache-control'),'no-store')
    const auth = {authorization:'Bearer ' + (await session.json()).data.token}
    const form = () => {
      const data = new FormData()
      data.set('file',new Blob([png],{type:'image/png'}),'fixture.png')
      return data
    }
    const web = await api('/api/upload/img',{
      method:'POST',headers:{...auth,'idempotency-key':'test-standalone-web-0001'},body:form(),
    }).then(x => x.json())
    assert.equal(web.code,0,JSON.stringify(web))
    const picgo = await api('/api/upload/picgo',{
      method:'POST',headers:{authorization:'Basic ' + Buffer.from('api:' + picgoSecret).toString('base64'),
        'idempotency-key':'test-standalone-picgo-0001'},body:form(),
    }).then(x => x.json())
    assert.equal(picgo.success,true,JSON.stringify(picgo))
    assert.equal(metaWrites,2)
    const img = new URL(web.data.url)
    assert.equal(img.origin,publicSite)
    assert.equal(new URL(picgo.result[0]).origin,publicSite)
    assert.deepEqual(Buffer.from(await (await api(img.pathname)).arrayBuffer()),png)
    assert.equal(backupReads,0)
    const manifest = await api('/image-records?backup-sync=1',{
      headers:{authorization:'Bearer ' + workerSecret},
    }).then(x => x.json())
    const file = manifest.data.files.find(x => x.path === img.pathname)
    assert.ok(file)
    assert.equal(file.sha256,createHash('sha256').update(png).digest('hex'))
    standby.set('/backup' + img.pathname,png)
    assert.equal((await api('/image-records?backup-sync=1',{
      method:'POST',headers:{authorization:'Bearer ' + workerSecret,'content-type':'application/json'},
      body:JSON.stringify({path:img.pathname,sha256:file.sha256}),
    })).status,200)
    failPrimary = true
    assert.deepEqual(Buffer.from(await (await api(img.pathname)).arrayBuffer()),png)
    assert.equal(backupReads,1)
    failPrimary = false
    assert.deepEqual(Buffer.from(await (await api(img.pathname)).arrayBuffer()),png)
    assert.equal(backupReads,1)
    assert.equal((await api('/image-records?id=' + web.data.recordId,{method:'DELETE',headers:auth})).status,200)
    assert.equal((await api(img.pathname)).status,404)
    await runtime.close()
    runtime = null
    runtime = await startStandalone(env)
    assert.equal((await api(img.pathname)).status,404)
    assert.deepEqual(Buffer.from(await (await api(new URL(picgo.result[0]).pathname)).arrayBuffer()),png)
    assert.equal((await api('/image-records?id=' + web.data.recordId,{method:'PUT',headers:auth})).status,200)
    assert.deepEqual(Buffer.from(await (await api(img.pathname)).arrayBuffer()),png)
  } finally {
    if (runtime) await runtime.close()
    globalThis.fetch = originalFetch
    await rm(dir,{recursive:true,force:true})
  }
})
