import { describe, expect, it, vi } from 'vitest'
import crypto from 'node:crypto'
import { cleanManagedRecord, maxAssetBytes, parseAssetPath, primaryPath } from '../functions/_assets.js'
import { serveAsset } from '../functions/_serve-asset.js'
import { deleteCnbImgFiles } from '../functions/image-records/_lib.js'
import { backupKey, backupRequest, registryRequest } from '../functions/image-records/_managed.js'
import { registerUpload } from '../node-functions/api/_catalog'

const id = 'p_' + 'a'.repeat(32)
const path = '/i/2026/12/' + id + '.png'
const image = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 0])
const hash = crypto.createHash('sha256').update(image).digest('hex')
const secret = 'test-only-123443211234432112344321'
const syncSecret = secret + '-sync'
const registrySecret = secret + '-registry'
const item = { path, source: '2026/test.png', mime: 'image/png', bytes: image.length, sha256: hash }
const input = { id, name: 'test', createdAt: 1764504000000, assets: [item] }
const picture = () => new Response(image, { headers: { 'content-type': 'image/png', 'content-length': String(image.length) } })
function store() {
  const entries = new Map()
  const kv = {
    get: async (key: string) => structuredClone(entries.get(key) ?? null),
    put: async (key: string, val: string) => entries.set(key, JSON.parse(val)),
    list: async () => ({ complete: true, keys: [...entries.keys()].map(key => ({ key })) }),
  }
  entries.set('image_' + id, cleanManagedRecord(input))
  return { kv, entries }
}
function common() {
  const { kv, entries } = store()
  const env = {
    SLUG_IMG: 'owner/repo', BACKUP_ORIGIN: 'https://backup.invalid', BACKUP_ORIGIN_SECRET: secret,
    BACKUP_SYNC_SECRET: syncSecret, IMAGE_REGISTRY_SECRET: registrySecret,
  }
  return { env, kv, entries }
}
const circuit = () => ({ failures: 0, since: 0, retryAt: 0, successes: 0, probing: false })
const req = (suffix = '', options?: RequestInit) => new Request('https://images.invalid' + path + suffix, options)

describe('永久图片路径与访问', () => {
  it('校验固定的路径、文件类型与 5 MiB 上限', () => {
    expect(parseAssetPath(path)?.mime).toBe('image/png')
    expect(parseAssetPath('/i/2026/13/' + id + '.png')).toBeNull()
    expect(parseAssetPath(path + '/x')).toBeNull()
    expect(primaryPath('2026/测试.png')).toBe('2026/%E6%B5%8B%E8%AF%95.png')
    expect(cleanManagedRecord({ ...input, assets: [{ ...item, bytes: maxAssetBytes + 1 }] })).toBeNull()
  })
  it('缓存只按规范路径和校验值，HEAD/条件请求保持同一身份', async () => {
    const { env, kv } = common()
    const fetcher = vi.fn(async () => picture())
    const cached = new Map()
    const cache = { put: async (key: Request, response: Response) => cached.set(key.url, response),
      match: async (key: Request) => cached.get(key.url)?.clone() }
    const options = { env, kv, fetcher, cache, circuit: circuit() }
    const first = await serveAsset({ ...options, request: req('?unused=first') })
    expect(await first.arrayBuffer()).toEqual(image.buffer)
    const conditional = await serveAsset({ ...options, request: req('?unused=second', {
      headers: { 'if-none-match': first.headers.get('etag')! },
    }) })
    expect(conditional.status).toBe(304)
    const head = await serveAsset({ ...options, request: req('', { method: 'HEAD' }) })
    expect(head.headers.get('content-length')).toBe(String(image.length))
    expect(head.body).toBeNull()
    expect(fetcher).toHaveBeenCalledTimes(1)
  })
  it('删除与非公开状态永远先于缓存、主备请求', async () => {
    const { env, kv, entries } = common()
    const fetcher = vi.fn()
    const cache = { match: vi.fn(), put: vi.fn() }
    const options = { env, kv, fetcher, cache, circuit: circuit(), request: req() }
    entries.get('image_' + id).deletedAt = Date.now()
    expect((await serveAsset(options)).status).toBe(404)
    delete entries.get('image_' + id).deletedAt
    entries.get('image_' + id).managed.public = false
    expect((await serveAsset(options)).status).toBe(404)
    expect(fetcher).not.toHaveBeenCalled()
    expect(cache.match).not.toHaveBeenCalled()
  })
  it('主源 5xx 只在确认副本后回退，不把密钥发给主源或客户端', async () => {
    const { env, kv, entries } = common()
    const fetcher = vi.fn(async (url: string, _options: RequestInit) =>
      url.startsWith('https://cnb.cool') ? new Response(null, { status: 503 }) : picture())
    const options = { env, kv, fetcher, circuit: circuit(), request: req() }
    expect((await serveAsset(options)).status).toBe(503)
    expect(fetcher).toHaveBeenCalledTimes(1)
    entries.set(backupKey(id, 'i', hash), { at: 1 })
    const out = await serveAsset(options)
    expect(out.status).toBe(200)
    expect(fetcher.mock.calls.at(-1)).toEqual([env.BACKUP_ORIGIN + '/backup' + path,
      expect.objectContaining({ headers: { Authorization: 'Bearer ' + secret }, redirect: 'manual' })])
    expect(out.headers.has('authorization')).toBe(false)
    expect(out.headers.has('location')).toBe(false)
    expect(fetcher.mock.calls[0]?.[1]?.headers).toBeUndefined()
  })
  it('错误 HTML 或不完整内容回退，主源权限拒绝不会被备用绕过', async () => {
    const { kv, env, entries } = common()
    entries.set(backupKey(id, 'i', hash), { at: 1 })
    for (const upstream of [() => new Response('<html/>', { headers: { 'content-type': 'text/html' } }),
      () => new Response(image.slice(0, 9), { headers: { 'content-type': 'image/png' } })]) {
      const fetcher = vi.fn(async (url: string) => url.startsWith('https://cnb.cool') ? upstream() : picture())
      expect((await serveAsset({ kv, env, fetcher, request: req(), circuit: circuit() })).status).toBe(200)
      expect(fetcher).toHaveBeenCalledTimes(2)
    }
    const fetcher = vi.fn(async () => new Response(null, { status: 403 }))
    expect((await serveAsset({ kv, env, fetcher, request: req(), circuit: circuit() })).status).toBe(503)
    expect(fetcher).toHaveBeenCalledTimes(1)
  })
  it('节点短期冷却不因单张 404 触发，主源探测恢复后回切', async () => {
    const { env, kv, entries } = common()
    entries.set(backupKey(id, 'i', hash), { at: 1 })
    const health = circuit()
    let current = 1_000_000
    let status = 404
    const fetcher = vi.fn(async (url: string) => url.startsWith('https://cnb.cool') && status !== 200
      ? new Response(null, { status }) : picture())
    const options = { env, kv, fetcher, request: req(), circuit: health, now: () => current }
    for (let i = 0; i < 3; i++) await serveAsset(options)
    expect(health.retryAt).toBe(0)
    status = 502
    for (let i = 0; i < 3; i++) await serveAsset(options)
    expect(health.retryAt).toBeGreaterThan(current)
    fetcher.mockClear()
    await serveAsset(options)
    expect(fetcher.mock.calls[0]?.[0]).toBe(env.BACKUP_ORIGIN + '/backup' + path)
    current += 61_000
    status = 200
    for (let i = 0; i < 3; i++) await serveAsset(options)
    expect(health.retryAt).toBe(0)
  })
  it('does not physically delete opaque CNB paths through the edge legacy and purge helper', async () => {
    const request = vi.fn()
    vi.stubGlobal('fetch', request)
    try {
      const result = await deleteCnbImgFiles({
        CNB_ASSET_READ_MODE: 'private-api', SLUG_IMG: 'owner/staging', TOKEN_IMG: secret,
      }, ['opaque/object.png'])
      expect(result.ok).toEqual([])
      expect(result.failed).toEqual(['opaque/object.png'])
      expect(request).not.toHaveBeenCalled()
    } finally { vi.unstubAllGlobals() }
  })

  it('uses the fixed CNB OpenAPI only in private mode and fails closed on missing or denied authorization', async () => {
    const { env, kv, entries } = common()
    entries.set(backupKey(id, 'i', hash), { at: 1 })
    const token = 'short-lived-private-fixture-only-for-openapi'
    const privateEnv = { ...env, CNB_ASSET_READ_MODE: 'private-api', CNB_READ_TOKEN: token }
    const options = { kv, env: privateEnv, request: req(), circuit: circuit() }
    const fetcher = vi.fn(async (_url: string, _config: RequestInit) => picture())
    const result = await serveAsset({ ...options, fetcher })
    expect(result.status).toBe(200)
    expect(fetcher.mock.calls[0]).toEqual(['https://api.cnb.cool/owner/repo/-/imgs/2026/test.png',
      expect.objectContaining({ redirect: 'manual', headers: { Authorization: 'Bearer ' + token } })])
    expect(result.headers.has('authorization')).toBe(false)
    expect(result.headers.has('location')).toBe(false)
    for (const status of [302, 401, 403, 404]) {
      const denied = vi.fn(async () => new Response(null, { status, headers: { location: 'https://example.invalid/' } }))
      expect((await serveAsset({ ...options, fetcher: denied })).ok).toBe(false)
      expect(denied).toHaveBeenCalledTimes(1)
    }
    fetcher.mockClear()
    expect((await serveAsset({ ...options, env: { ...privateEnv, CNB_READ_TOKEN: '' }, fetcher })).status).toBe(503)
    expect(fetcher).not.toHaveBeenCalled()
  })

  it('does not publish same-size corrupted origin or previously acknowledged standby bytes', async () => {
    const { env, kv, entries } = common()
    entries.set(backupKey(id, 'i', hash), { at: 1 })
    const wrong = image.slice()
    wrong[wrong.length - 1] = 1
    const corrupt = () => new Response(wrong, { headers: { 'content-type': 'image/png' } })
    const corruptPrimary = vi.fn(async (url: string) => url.startsWith('https://cnb.cool') ? corrupt() : picture())
    const options = { request: req(), env, kv, circuit: circuit() }
    expect(Buffer.from(await (await serveAsset({ ...options, fetcher: corruptPrimary })).arrayBuffer()))
      .toEqual(Buffer.from(image))
    expect(corruptPrimary).toHaveBeenCalledTimes(2)
    const cache = { match: vi.fn(), put: vi.fn() }
    const bothCorrupt = await serveAsset({ ...options, cache, fetcher: async () => corrupt() })
    expect(bothCorrupt.status).toBe(503)
    expect(cache.put).not.toHaveBeenCalled()
  })
})

describe('受保护的永久登记与回报', () => {
  it('权限分离，重复登记不写第二条，删除不复活', async () => {
    const { env, kv, entries } = common()
    entries.clear()
    const register = (method: string, headers: Record<string, string>, body?: object) => registryRequest(
      new Request('https://images.invalid/image-records?id=' + id, {
        method, headers, body: body && JSON.stringify(body),
      }), env, kv, async (value: unknown) => kv.put('image_' + id, JSON.stringify(value)))
    expect((await register('GET', {})).status).toBe(401)
    expect((await register('GET', { authorization: 'Bearer ' + syncSecret })).status).toBe(401)
    const auth = { authorization: 'Bearer ' + registrySecret }
    expect((await register('PUT', auth, input)).status).toBe(201)
    expect((await register('PUT', auth, input)).status).toBe(200)
    expect(entries.size).toBe(1)
    entries.get('image_' + id).deletedAt = 100
    expect((await register('PUT', auth, input)).status).toBe(409)
  })
  it('回报仅能确认真实路径与摘要，不凭伪造结果切换', async () => {
    const { env, kv, entries } = common()
    const report = (sha256: string, supplied: string) => backupRequest(
      new Request('https://images.invalid/image-records?backup-sync=1', {
        method: 'POST', headers: { authorization: 'Bearer ' + supplied },
        body: JSON.stringify({ path, sha256 }),
      }), env, kv)
    expect((await report(hash, 'invalid')).status).toBe(401)
    expect((await report(hash, registrySecret)).status).toBe(401)
    expect((await report('f'.repeat(64), syncSecret)).status).toBe(409)
    expect(entries.has(backupKey(id, 'i', hash))).toBe(false)
    expect((await report(hash, syncSecret)).status).toBe(200)
    entries.get('image_' + id).deletedAt = 100
    expect((await report(hash, syncSecret)).status).toBe(410)
  })
  it('网页和 PicGo 共用上传核心，重复请求复用永久路径', async () => {
    const file = { buffer: Buffer.from(image), mimetype: 'image/png', originalname: 'ex.png' } as Express.Multer.File
    const saved = new Map()
    const registry = async (key: string, input?: Parameters<typeof saved.set>[1]) => {
      if (input) saved.set(key, input)
      return saved.get(key) || null
    }
    const upload = vi.fn(async (value: Express.Multer.File) => ({ assets: { path: 'sample/-/imgs/' + value.originalname } }))
    const request = { backend: 'cnb', requestKey: 'test-upload-operation', files: [{ kind: 'i' as const, file }] }
    const options = { base: 'https://images.invalid', now: () => Date.UTC(2026, 11, 12), registry }
    const first = await registerUpload(request, upload, options)
    const next = await registerUpload(request, upload, options)
    expect(first.url).toMatch(/^https:\/\/images\.invalid\/i\/2026\/12\/p_[a-f0-9]{32}\.png$/)
    expect(first).toEqual(next)
    expect(upload).toHaveBeenCalledTimes(1)
  })
  it('accepts only opaque provider receipts from the same dedicated private repository', async () => {
    vi.stubEnv('CNB_ASSET_READ_MODE', 'private-api')
    vi.stubEnv('SLUG_IMG', 'fixture-owner/staging-repo')
    try {
      const file = { buffer: Buffer.from(image), mimetype: 'image/png', originalname: 'client-supplied.png' } as Express.Multer.File
      const upload = vi.fn()
      const saved = new Map()
      const registry = async (key: string, input?: Parameters<typeof saved.set>[1]) => {
        if (input) saved.set(key, input)
        return saved.get(key) || null
      }
      const request = { backend: 'cnb', requestKey: 'same-private-fixture', files: [{ kind: 'i' as const, file }] }
      const options = { base: 'https://images.invalid', now: () => Date.UTC(2026, 11, 12), registry }
      upload.mockResolvedValueOnce({ assets: { path: 'not-our-repo/staging-repo/-/imgs/opaque/object.png' } })
      await expect(registerUpload(request, upload, options)).rejects.toThrow()
      expect(saved.size).toBe(0)
      upload.mockResolvedValueOnce({ assets: { path: 'fixture-owner/staging-repo/-/imgs/opaque/object.png' } })
      const registered = await registerUpload(request, upload, options)
      expect(registered.url).toMatch(/^https:\/\/images\.invalid\/i\//)
      expect(registered.url).not.toContain('opaque')
      expect([...saved.values()][0].assets[0].source).toEqual('opaque/object.png')
    } finally {
      vi.unstubAllEnvs()
    }
  })
})

describe('Edge origin timeout compatibility', () => {
  it('bounds an origin read and uses a verified backup without AbortSignal.timeout', async () => {
    const { env, kv, entries } = common()
    entries.set(backupKey(id, 'i', hash), { at: 1 })
    const request = req()
    const fetcher = vi.fn(async (url: string, options: RequestInit) => {
      if (url.startsWith('https://backup.invalid')) return picture()
      const { signal } = options
      return await new Promise<Response>((_resolve, reject) => {
        if (!signal) return reject(new Error('missing request signal'))
        signal.addEventListener('abort', () => reject(new Error('deadline')), { once: true })
      })
    })
    vi.stubGlobal('AbortSignal', {})
    try {
      const response = await serveAsset({ env, kv, request, fetcher, circuit: circuit(),
        primaryTimeoutMs: 10, backupTimeoutMs: 500 })
      expect(response.status).toBe(200)
      expect(await response.arrayBuffer()).toEqual(image.buffer)
      expect(fetcher).toHaveBeenCalledTimes(2)
    } finally {
      vi.unstubAllGlobals()
    }
  })
})

describe('Edge binary fetch chunk compatibility', () => {
  function chunked(...chunks: unknown[]) {
    return new Response(new ReadableStream({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(chunk)
        controller.close()
      },
    }), { headers: { 'content-type': 'image/png' } })
  }

  it('keeps exact bytes from mixed ArrayBuffer and offset DataView chunks', async () => {
    const { env, kv } = common()
    const padded = new Uint8Array([252, 253, ...image.slice(5), 254])
    const fetcher = vi.fn(async () => chunked(image.slice(0, 5).buffer,
      new DataView(padded.buffer, 2, image.length - 5)))
    const response = await serveAsset({ env, kv, fetcher, request: req(), circuit: circuit() })
    expect(response.status).toBe(200)
    expect(await response.arrayBuffer()).toEqual(image.buffer)
  })

  it('rejects unsupported textual and oversized binary chunks', async () => {
    const { env, kv } = common()
    for (const value of ['not binary', new ArrayBuffer(image.length + 1), image.slice(0, -1).buffer]) {
      const response = await serveAsset({ env: { ...env, IMAGE_READ_MODE: 'primary' }, kv,
        fetcher: async () => chunked(value), request: req(), circuit: circuit() })
      expect(response.status).toBe(503)
      expect(response.headers.get('cache-control')).toBe('no-store')
    }
  })
})
