import { test } from 'vitest'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { privateLookup, privateCloudOrigin } from '../functions/_private-cnb-origin.js'
import { serveAsset } from '../functions/_serve-asset.js'
import { backupKey } from '../functions/image-records/_managed.js'
import { onRequest as recordsRoute } from '../functions/image-records/index.js'
import { cleanManagedRecord } from '../functions/_assets.js'
import { compiledCredentialNames } from '../scripts/check-deploy-artifact.mjs'
const bytes = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==','base64')
const sha256 = createHash('sha256').update(bytes).digest('hex')
const secret = 'a'.repeat(64), token = 'b'.repeat(40)
const fingerprint = createHash('sha256').update(secret).digest('hex')
const id = 'p_' + 'a1'.repeat(16)
const path = '/i/2026/12/' + id + '.png', source='opaque/synthetic.png'
const site='https://imgbed-staging.example.test/'
const approvedSlug = 'example/isolated-images'
const row = () => cleanManagedRecord({ id,createdAt:1,assets:[{path,source,mime:'image/png',bytes:bytes.length,sha256}] })
const req = (p=path, base=site)=>new Request(new URL('api/private-cnb-origin?image='+encodeURIComponent(p),base))
const lookupUrl=site+'image-records?private-origin-lookup=1&image='+encodeURIComponent(path)
const readOpts = { CNB_ASSET_READ_MODE:'private-api', CNB_PRIVATE_ORIGIN_TRANSPORT:'cloud', CNB_BRIDGE_ORIGIN:site }
function fake(options = {}) {
  let kvReads=0, lookupCount=0, upstream=0
  const current=row()
  const kv={get(key){ kvReads++; assert.equal(key,'image_'+id);return options.pick?.(current,kvReads) ?? (options.pick ? null : current)}}
  const cloudConfig={site,approvedSlug,runtimeSlug:approvedSlug,token,lookupSecret:secret,fetcher: async (u,init) => {
    const uri=new URL(u), auth=init.headers.authorization
    assert.equal(init.redirect,'manual')
    if(uri.origin===new URL(site).origin){
      lookupCount++
      assert.equal(uri.pathname,'/image-records')
      assert.equal(uri.searchParams.get('private-origin-lookup'),'1')
      assert.equal(uri.searchParams.get('image'),path)
      assert.equal(auth,'Bearer '+secret)
      if(options.lookupFail) throw Error('authority unavailable')
      return privateLookup(new Request(uri,{method:init.method,headers:init.headers}),kv,fingerprint)
    }
    upstream++
    assert.equal(uri.href,'https://api.cnb.cool/example/isolated-images/-/imgs/opaque/synthetic.png')
    assert.equal(auth,'Bearer '+token)
    return new Response(options.data??bytes,{status:options.code??200,headers:{'content-type':'image/png'}})
  }}
  return {kv, cloudConfig, stats:()=>[kvReads,lookupCount,upstream]}
}
test('one canonical ID resolves exactly one private provider source without exposing it',async()=>{
  const f=fake()
  const r=await privateCloudOrigin(req(),f.cloudConfig)
  assert.equal(r.status,200)
  assert.deepEqual(Buffer.from(await r.arrayBuffer()),bytes)
  assert.equal(r.headers.get('cache-control'),'no-store')
  assert.equal(r.headers.get('authorization'),null)
  assert.equal(r.headers.get('location'),null)
  assert.deepEqual(f.stats(),[2,2,1])
})
test('catalog lookup rejects unauthenticated/non-POST requests before reading KV',async()=>{
  const f=fake()
  for(const auth of ['','Bearer '+token,'Bearer '+'0'.repeat(64), 'Basic '+secret]){
    const r=await privateLookup(new Request(lookupUrl,{method:'POST',headers:{authorization:auth}}),f.kv,fingerprint)
    assert.equal(r.status,403)
  }
  assert.equal((await privateLookup(new Request(lookupUrl),f.kv,fingerprint)).status,405)
  assert.deepEqual(f.stats(),[0,0,0])
})
test('strict canonical file ID, same site, controlled repo and exact queries',async()=>{
  const f=fake()
  for(const u of [req('https://example.test/private.png'),req('/i/../private.png'),new Request(req().url+'&source=other')])
    assert.equal((await privateCloudOrigin(u,f.cloudConfig)).status,400)
  assert.equal((await privateCloudOrigin(req(path,'https://other.example.test/'),f.cloudConfig)).status,403)
  assert.equal((await privateCloudOrigin(req(),{...f.cloudConfig,runtimeSlug:'example/existing'})).status,403)
  assert.deepEqual(f.stats(),[0,0,0])
})
test('missing, private and deleted catalog records deny without touching CNB',async()=>{
  for(const pick of [()=>null,(r)=>({...r,deletedAt:99}),(r)=>({...r,managed:{...r.managed,public:false}})]) {
    const f=fake({pick})
    assert.equal((await privateCloudOrigin(req(),f.cloudConfig)).status,404)
    assert.deepEqual(f.stats(),[1,1,0])
  }
})
test('revocation or descriptor changes during I/O discard buffered bytes',async()=>{
  const removed=fake({pick:(r,n)=>n===1?r:{...r,deletedAt:1}})
  const gone=await privateCloudOrigin(req(),removed.cloudConfig)
  assert.equal(gone.status,404);assert.equal(gone.body,null)
  const changed=fake({pick:(r,n)=>{if(n===1)return r;const next=structuredClone(r);next.managed.assets.i.sha256='0'.repeat(64);return next}})
  const different=await privateCloudOrigin(req(),changed.cloudConfig)
  assert.equal(different.status,409);assert.equal(different.body,null)
})
test('content integrity, CNB missing, access denial and service error are separate',async()=>{
  const corrupt=Buffer.from(bytes);corrupt[25]^=1
  for(const [options,code] of [[{data:corrupt},502],[{code:404},404],[{code:403},403],[{code:302},403],[{code:503},503],[{lookupFail:true},403]]){
    const f=fake(options)
    const r=await privateCloudOrigin(req(),f.cloudConfig)
    assert.equal(r.status,code)
    assert.equal(r.body,null)
    assert(f.stats()[2]<=1)
  }
})
test('actual Edge catalog opt-in gate, authorizes exact mode and respects forced backup',async()=>{
  const f=fake()
  const request=new Request(lookupUrl,{method:'POST',headers:{authorization:'Bearer '+secret}})
  const env={IMG_RECORDS_KV:f.kv,CNB_ASSET_READ_MODE:'private-api',CNB_BRIDGE_LOOKUP_FINGERPRINT:fingerprint}
  assert.equal((await recordsRoute({request,env})).status,404)
  assert.equal((await recordsRoute({request,env:{...env,CNB_PRIVATE_ORIGIN_TRANSPORT:'cloud',IMAGE_READ_MODE:'backup'}})).status,403)
  assert.deepEqual(f.stats(),[0,0,0])
  const allowed=await recordsRoute({request,env:{...env,CNB_PRIVATE_ORIGIN_TRANSPORT:'cloud',IMAGE_READ_MODE:'primary'}})
  assert.equal(allowed.status,200)
  assert.equal((await allowed.json()).sha256,sha256)
})
test('actual fixed image route uses no Edge credential and rechecks catalog before cache or network',async()=>{
  const f=fake()
  let fetchCalls=0
  let current=row()
  const kv={async get(key){return key==='image_'+id?current:null}}
  const env={...readOpts,IMAGE_READ_MODE:'primary'}
  const fetcher=async (target, options)=>{
    fetchCalls++
    const cloudUrl=new URL(target)
    assert.equal(cloudUrl.pathname,'/api/private-cnb-origin')
    assert.equal(cloudUrl.origin,new URL(site).origin)
    assert.equal(new Headers(options.headers).has('authorization'),false)
    assert.equal(options.redirect,'manual')
    return privateCloudOrigin(new Request(cloudUrl),f.cloudConfig)
  }
  const request=new Request(new URL(path,site))
  const first=await serveAsset({request,env,kv,fetcher})
  assert.equal(first.status,200)
  assert.equal(first.headers.get('etag'),'\"sha256-'+sha256+'\"')
  assert.deepEqual(Buffer.from(await first.arrayBuffer()),bytes)
  assert.equal(fetchCalls,1)
  current={...current,deletedAt:7}
  assert.equal((await serveAsset({request,env,kv,fetcher})).status,404)
  assert.equal(fetchCalls,1)
  assert.equal((await serveAsset({request,env:{...env,CNB_BRIDGE_ORIGIN:'https://other.example.test/'},kv:{get:async()=>row()},fetcher})).status,503)
  assert.equal(fetchCalls,1)
})
test('Cloud authority denial and CNB 404/409 never fall back; transient errors require a verified backup',async()=>{
  const request=new Request(new URL(path,site))
  const env={...readOpts,BACKUP_ORIGIN:'https://standby.example.test/',BACKUP_ORIGIN_SECRET:'s'.repeat(48)}
  for(const [failure,allowBackup,answer,wantedCalls] of [[403,true,503,0],[404,true,404,0],[409,true,503,0],[503,false,503,0],[503,true,200,1]] as const){
    let backup=0
    const kv={get:async (key:string)=>key==='image_'+id ? row(): key===backupKey(id,'i',sha256)&&allowBackup ? {at:1}:null}
    const fetcher=async(target:string)=>{if(new URL(target).origin===new URL(site).origin)return new Response(null,{status:failure})
      backup++;assert.equal(new URL(target).origin,'https://standby.example.test')
      return new Response(bytes,{headers:{'content-type':'image/png'}})}
    const r=await serveAsset({request,env,kv,fetcher,circuit:{failures:0,since:0,retryAt:0,successes:0,probing:false}})
    assert.equal(r.status,answer);assert.equal(backup,wantedCalls)
  }
})
test('literal Cloud credential triggers artifact guard; public fingerprint does not',()=>{
  assert.deepEqual(compiledCredentialNames('CNB_BRIDGE_LOOKUP_SECRET=\"'+secret+'\"'),['CNB_BRIDGE_LOOKUP_SECRET'])
  assert.deepEqual(compiledCredentialNames('CNB_BRIDGE_LOOKUP_FINGERPRINT=\"'+fingerprint+'\"'),[])
})
