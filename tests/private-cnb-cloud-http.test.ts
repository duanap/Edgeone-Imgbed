import { createHash } from 'node:crypto'
import { createServer } from 'node:http'
import { describe, expect, it, vi } from 'vitest'

describe('Cloud bridge through the actual Express route', () => {
  it('is dark by default and serves the one verified public image when explicitly enabled', async () => {
    const canonical='https://app.example.test/'
    const id='p_'+'b2'.repeat(16)
    const image='/i/2026/12/'+id+'.png'
    const object='opaque/pixel.png'
    const repo='example/testing-fixture'
    const secret='c'.repeat(64)
    const readToken='d'.repeat(40)
    const body=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==','base64')
    const sha256=createHash('sha256').update(body).digest('hex')
    for(const [key,value] of Object.entries({
      AUTH_SECRET:'unused-local-runtime-fixture',
      SLUG_IMG:repo,TOKEN_IMG:'unused-local-upload-fixture',BASE_IMG_URL:canonical,
      CNB_ASSET_READ_MODE:'private-api',CNB_BRIDGE_ORIGIN:canonical,
      CNB_BRIDGE_APPROVED_SLUG:repo,CNB_READ_TOKEN:readToken,CNB_BRIDGE_LOOKUP_SECRET:secret,
      CNB_PRIVATE_ORIGIN_TRANSPORT:'',
    })) vi.stubEnv(key,value)
    const {default:app}=await import('../node-functions/api/[[default]]')
    const server=createServer(app)
    const loopbackFetch=fetch
    try {
      await new Promise<void>((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',resolve)})
      const address=server.address()
      if(!address||typeof address==='string')throw new Error('Loopback address unavailable')
      const local='http://127.0.0.1:'+address.port+'/private-cnb-origin?image='+encodeURIComponent(image)
      expect((await loopbackFetch(local)).status).toBe(404)
      let requests=0
      const fake=vi.fn(async (target: RequestInfo | URL, options?: RequestInit)=>{
        requests++
        const remote=new URL(String(target))
        expect(options?.redirect).toBe('manual')
        const bearer=new Headers(options?.headers).get('authorization')
        if(remote.origin==='https://app.example.test'){
          expect(bearer).toBe('Bearer '+secret)
          expect(remote.pathname).toBe('/image-records')
          expect(remote.searchParams.get('image')).toBe(image)
          return Response.json({path:image,source:object,bytes:body.length,sha256,mime:'image/png'})
        }
        expect(remote.href).toBe('https://api.cnb.cool/'+repo+'/-/imgs/'+object)
        expect(bearer).toBe('Bearer '+readToken)
        return new Response(body,{headers:{'content-type':'image/png'}})
      })
      vi.stubGlobal('fetch',fake)
      vi.stubEnv('CNB_PRIVATE_ORIGIN_TRANSPORT','cloud')
      const response=await loopbackFetch(local)
      expect(response.status).toBe(200)
      expect(response.headers.get('cache-control')).toBe('no-store')
      expect(response.headers.get('authorization')).toBeNull()
      expect(Buffer.from(await response.arrayBuffer())).toEqual(body)
      expect(requests).toBe(3)
      expect((await loopbackFetch(local,{method:'HEAD'})).status).toBe(405)
      expect(requests).toBe(3)
    } finally {
      vi.unstubAllGlobals()
      vi.unstubAllEnvs()
      if(server.listening) await new Promise<void>((resolve,reject)=>server.close(err=>err?reject(err):resolve()))
    }
  })
})
