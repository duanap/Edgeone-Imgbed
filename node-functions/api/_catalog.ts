import crypto from 'node:crypto'
import { serviceOrigin } from '../../functions/_self-hosted.js'
import { ALLOWED_MIMES, detectImageMime } from './_utils'

export type ManagedFile = { kind: 'i' | 't' | 'o'; file: Express.Multer.File }
type Descriptor = { path: string; source: string; mime: string; bytes: number; sha256: string }
type Catalog = { id: string; name: string; createdAt: number; assets: Descriptor[]; width?: number; height?: number }
type AssetReply = { recordId: string; url: string; thumbnailUrl: string | null; originalUrl: string | null }
type Upload = (file: Express.Multer.File, backend?: string) => Promise<{ assets: Record<string, string> }>
type Registry = (id: string, input?: Catalog) => Promise<Catalog | null>
const extensions: Record<string, string> = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/gif': 'gif', 'image/webp': 'webp' }
const inFlight = new Map<string, { fingerprint: string; uploaded: Promise<AssetReply> }>()
const cnbLimit = 5 * 1024 * 1024
const keyPattern = /^[a-zA-Z0-9_-]{16,64}$/

export class CatalogConflict extends Error {}
export class CatalogInput extends Error {}

export function protectedCatalogTarget(value: string) {
  try {
    let resolved = value
    for (let i = 0; i < 3 && /%[a-f0-9]{2}/i.test(resolved); i++) resolved = decodeURIComponent(resolved)
    if (/%[a-f0-9]{2}/i.test(resolved)) return true
    return resolved.toLowerCase().includes('imgbed-managed-') || /\/[ito]\/20\d{2}\/\d{2}\/p_[a-f0-9]{32}\./i.test(resolved)
  } catch { return true }
}

export function canUseCatalog(backend: string) {
  return process.env.PUBLIC_IMAGE_LINKS === '1' && backend === 'cnb'
}

function configuredRegistry(base: URL, secret: string): Registry {
  return async (id, input) => {
    const url = new URL('/image-records', base)
    url.searchParams.set('registry', '1')
    url.searchParams.set('id', id)
    const response = await fetch(url, {
      method: input ? 'PUT' : 'GET', redirect: 'error', signal: AbortSignal.timeout(10_000),
      headers: { authorization: 'Bearer ' + secret, 'content-type': 'application/json' },
      body: input ? JSON.stringify(input) : undefined,
    })
    if (response.status === 404 && !input) return null
    if (response.status === 409) throw new CatalogConflict('重复请求内容不一致或记录已删除')
    if (!response.ok) throw new Error('图片记录未确认保存，请重试同一个上传请求')
    const result = (await response.json()) as { data?: Catalog }
    if (result.data?.id !== id || !Array.isArray(result.data?.assets)) throw new Error('图片登记结果异常')
    return result.data as Catalog
  }
}

function catalogBase(value: unknown): URL {
  const base = new URL(String(value))
  const valid = base.protocol === 'https:' ||
    (base.protocol === 'http:' && ['127.0.0.1', 'localhost'].includes(base.hostname))
  if (!valid || base.username || base.password || base.pathname !== '/' || base.search || base.hash) {
    throw new Error('BASE_IMG_URL 必须是图床自己的 HTTPS 根地址')
  }
  return base
}

function datePath(timestamp: number) {
  return new Date(timestamp).toISOString().slice(0, 7).replace('-', '/')
}

function pathOf(file: 'i' | 't' | 'o', mime: string, id: string, timestamp: number) {
  const ext = extensions[mime]
  if (!ext) throw new CatalogInput('不支持的图像格式')
  return '/' + file + '/' + datePath(timestamp) + '/' + id + '.' + ext
}

function sourceOf(value: string, privateSlug?: string): string {
  if (privateSlug !== undefined) {
    if (!/^[\w.-]+(?:\/[\w.-]+){1,3}$/.test(privateSlug) ||
        privateSlug.split('/').some(part => part === '.' || part === '..')) {
      throw new Error('专用私仓未配置有效 CNB 仓库路径')
    }
    const prefix = privateSlug + '/-/imgs/'
    const relative = value.startsWith('/') ? value.slice(1) : value
    const source = relative.startsWith(prefix) ? relative.slice(prefix.length) : ''
    if (!/^[A-Za-z0-9_-]+\/[A-Za-z0-9_.-]+\.(?:jpg|jpeg|png|gif|webp)$/i.test(source) || source.includes('..')) {
      throw new Error('CNB 上传回执不是该专用仓库的有效图片路径')
    }
    return source
  }
  if (!value) throw new Error('CNB 未给出图片存储路径')
  const prefix = '/-/imgs/'
  const tail = value.includes(prefix) ? value.split(prefix).at(-1)! : value
  if (tail.startsWith('/') || /[\x00-\x1f?#\\]/.test(tail)) throw new Error('CNB 返回了无效存储路径')
  return tail
}

export async function registerUpload(input: {
  files: ManagedFile[]; backend: string; requestKey?: string; name?: string; width?: number; height?: number;
}, upload: Upload, deps?: {
  registry: Registry; base: string; now?: () => number;
}): Promise<AssetReply> {
  const base = catalogBase(deps?.base ?? process.env.BASE_IMG_URL)
  const privateSlug = process.env.CNB_ASSET_READ_MODE === 'private-api' ? (process.env.SLUG_IMG ?? '') : undefined
  const secret = process.env.IMAGE_REGISTRY_SECRET ?? ''
  if (!deps && secret.length < 32) throw new Error('启用永久链接前请在两端配置 IMAGE_REGISTRY_SECRET')
  const registry = deps?.registry ?? configuredRegistry(catalogBase(serviceOrigin(process.env)), secret)
  const registeredAt = (deps?.now ?? Date.now)()
  if (input.backend !== 'cnb' || input.files.length < 1 || input.files.length > 3 ||
      !input.files.some((item) => item.kind === 'i') ||
      new Set(input.files.map((item) => item.kind)).size !== input.files.length)
    throw new CatalogInput('无效的图片组')
  if (input.requestKey && !keyPattern.test(input.requestKey)) throw new CatalogInput('无效的幂等请求标识')
  const files = input.files.map(({ kind, file }) => {
    const mime = detectImageMime(file.buffer)
    if (!mime || !ALLOWED_MIMES.includes(mime) || mime !== file.mimetype ||
        file.buffer.length < 1 || file.buffer.length > cnbLimit)
      throw new CatalogInput('图像类型不匹配或单文件超过 5 MiB')
    return { kind, file, mime, sha256: crypto.createHash('sha256').update(file.buffer).digest('hex') }
  })
  const fingerprint = files.map(({ kind, sha256 }) => kind + ':' + sha256).sort().join(',')
  // Without a supplied idempotency key, PicGo and other clients can safely
  // retransmit the same content after a response transport failure.
  const id = 'p_' + crypto.createHash('sha256').update(input.requestKey ? 'request:' + input.requestKey : 'content:' + fingerprint)
    .digest('hex').slice(0, 32)
  const key = base.origin + '/' + id
  const running = inFlight.get(key)
  if (running) {
    if (running.fingerprint !== fingerprint) throw new CatalogConflict('重复请求内容不一致')
    return running.uploaded
  }
  const run = (async () => {
    const existing = await registry(id)
    if (existing) {
      const stored = existing.assets.map((a) => a.path.split('/')[1] + ':' + a.sha256).sort().join(',')
      if (stored !== fingerprint) throw new CatalogConflict('重复请求内容不一致')
    }
    const assets: Descriptor[] = []
    if (!existing) {
      for (const { kind, file, mime, sha256 } of files) {
        // Compute extension from validated bytes. CNB's result—not the client
        // filename—determines the provider path persisted alongside the URL.
        const name = 'imgbed-managed-' + id + '-' + kind + '.' + extensions[mime]
        const remote = await upload({ ...file, originalname: name }, input.backend)
        assets.push({ path: pathOf(kind, mime, id, registeredAt), mime, sha256,
          bytes: file.buffer.length, source: sourceOf(remote.assets.path ?? '', privateSlug) })
        if (privateSlug === undefined && !decodeURIComponent(assets.at(-1)!.source).split('/').at(-1)?.includes('imgbed-managed-' + id + '-' + kind)) {
          throw new Error('CNB 未保留受保护的对象名称，已停止登记')
        }
      }
    }
    const saved = existing ?? await registry(id, {
      id, name: (input.name || files[0]!.file.originalname).slice(0, 200),
      createdAt: registeredAt, assets, width: input.width, height: input.height,
    })
    if (!saved) throw new Error('图片记录未确认保存')
    const link = (kind: 'i' | 't' | 'o') => {
      const path = saved.assets.find((item) => item.path.startsWith('/' + kind + '/'))?.path
      return path ? new URL(path, base).href : null
    }
    const url = link('i')
    if (!url) throw new Error('图片登记缺少主图')
    return { recordId: saved.id, url, thumbnailUrl: link('t'), originalUrl: link('o') }
  })()
  inFlight.set(key, { fingerprint, uploaded: run })
  try { return await run } finally { inFlight.delete(key) }
}
