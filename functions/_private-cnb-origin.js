import { assetPrefix, imageSignature, maxAssetBytes, parseAssetPath, primaryUrl, selectManagedAsset } from './_assets.js'

const hex64 = /^[0-9a-f]{64}$/
const capability = /^[0-9a-f]{64}$/
const headers = { 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' }
const status = (code) => new Response(null, { status: code, headers })
const json = (data) => Response.json(data, { headers })
const hash = async (data) => Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', data)), x => x.toString(16).padStart(2, '0')).join('')
const reject = (a, b) => {
  let diff = a.length ^ b.length
  for (let i = 0; i < 64; i++) diff |= (a.charCodeAt(i) ^ b.charCodeAt(i))
  return Boolean(diff)
}

function inputPath(request, lookup = false) {
  const url = new URL(request.url)
  if (Array.from(url.searchParams).length !== (lookup ? 2 : 1) || url.searchParams.getAll('image').length !== 1 ||
      (lookup && url.searchParams.get('private-origin-lookup') !== '1')) return null
  return parseAssetPath(url.searchParams.get('image'))
}

const good = (item) => !!item && Number.isSafeInteger(item.bytes) && item.bytes >= 12 &&
  item.bytes <= maxAssetBytes && hex64.test(item.sha256)
const descriptor = (item) => ({ path: item.path, source: item.source, bytes: item.bytes, sha256: item.sha256, mime: item.mime })
const consistent = (a, b) => ['path', 'source', 'bytes', 'sha256', 'mime'].every(key => a?.[key] === b?.[key])

// This is a separate no-cache operation. Access is restricted to the Cloud-held
// random capability; Edge stores only its non-secret SHA-256 fingerprint.
export async function privateLookup(request, kv, fingerprint, allowPrimary = () => true) {
  if (request.method !== 'POST') return status(405)
  const supplied = (request.headers.get('authorization') || '').slice(7)
  if (!hex64.test(fingerprint || '') || !capability.test(supplied) ||
      request.headers.get('authorization') !== 'Bearer ' + supplied ||
      reject(await hash(new TextEncoder().encode(supplied)), fingerprint)) return status(403)
  const parsed = inputPath(request, true)
  if (!parsed) return status(400)
  let wanted
  try {
    if (!(await allowPrimary())) return status(403)
    wanted = selectManagedAsset(await kv.get(assetPrefix + parsed.id, { type: 'json' }), parsed)
  }
  catch { return status(503) }
  if (!wanted) return status(404)
  if (!good(wanted)) return status(409)
  return json(descriptor(wanted))
}

async function verifiedBody(r, item) {
  if (r.status !== 200 || !r.body) return null
  const declared = r.headers.get('content-length')
  const mime = (r.headers.get('content-type') || '').split(';')[0].trim().toLowerCase()
  if (!([item.mime, 'application/octet-stream'].includes(mime)) ||
      (declared !== null && !r.headers.has('content-encoding') && Number(declared) !== item.bytes)) {
    await r.body.cancel()
    return null
  }
  const out = new Uint8Array(item.bytes)
  const reader = r.body.getReader()
  let written = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      const part = ArrayBuffer.isView(value) ? new Uint8Array(value.buffer, value.byteOffset, value.byteLength) :
        value instanceof ArrayBuffer ? new Uint8Array(value) : null
      if (!part || part.byteLength > out.byteLength - written) return null
      out.set(part, written)
      written += part.byteLength
    }
  } finally {
    await reader.cancel().catch(() => {})
    reader.releaseLock()
  }
  if (written !== out.byteLength || !imageSignature(out, item.mime) || await hash(out) !== item.sha256) return null
  return out
}

// Inputs are deployment configuration, never Host or origin supplied by caller.
// No caller-supplied CNB path, repo, redirect or URL is accepted.
export async function privateCloudOrigin(request, { site, approvedSlug, runtimeSlug, token, lookupSecret, fetcher = fetch }) {
  if (request.method !== 'GET') return status(405)
  const parsed = inputPath(request)
  if (!parsed) return status(400)
  let origin
  try {
    origin = new URL(site)
    if (origin.protocol !== 'https:' || origin.port || origin.username || origin.password || origin.search ||
        origin.hash || origin.pathname !== '/' || new URL(request.url).origin !== origin.origin) return status(403)
  } catch { return status(403) }
  if (!approvedSlug || runtimeSlug !== approvedSlug || !capability.test(lookupSecret || '') ||
      !/^[!-~]{32,512}$/.test(token || '')) return status(403)
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 3000)
  const bounded = { redirect: 'manual', signal: controller.signal }
  async function resolve() {
    const lookup = new URL('/image-records', origin)
    lookup.searchParams.set('private-origin-lookup', '1')
    lookup.searchParams.set('image', parsed.path)
    try {
      const result = await fetcher(lookup, { ...bounded, method: 'POST', headers: { authorization: 'Bearer ' + lookupSecret } })
      if (result.status !== 200) {
        await result.body?.cancel()
        return { denial: result.status === 404 ? 404 : 403 }
      }
      const body = result.body?.getReader()
      if (!body) return { denial: 403 }
      const chunks = []
      let bytes = 0
      try {
        for (;;) {
          const {done, value} = await body.read()
          if (done) break
          const chunk = ArrayBuffer.isView(value) ? new Uint8Array(value.buffer, value.byteOffset, value.byteLength) :
            value instanceof ArrayBuffer ? new Uint8Array(value) : null
          if (!chunk || (bytes += chunk.byteLength) > 2048) return { denial: 403 }
          chunks.push(chunk)
        }
      } finally { await body.cancel().catch(() => {}); body.releaseLock() }
      const descriptor = new Uint8Array(bytes)
      let offset = 0
      for (const chunk of chunks) { descriptor.set(chunk, offset); offset += chunk.byteLength }
      const item = JSON.parse(new TextDecoder('utf8', { fatal: true }).decode(descriptor))
      const uri = good(item) && item.path === parsed.path && item.mime === parsed.mime ?
        primaryUrl(approvedSlug, item.source, true) : null
      return uri ? { uri, item } : { denial: 403 }
    } catch { return { denial: 403 } }
  }
  try {
    const first = await resolve()
    if (first.denial) return status(first.denial)
    let upstream
    try { upstream = await fetcher(first.uri, { ...bounded, headers: { authorization: 'Bearer ' + token } }) }
    catch { return status(503) }
    if (upstream.status !== 200) {
      await upstream.body?.cancel()
      if (upstream.status === 404) return status(404)
      if ([408, 429, 500, 502, 503, 504].includes(upstream.status)) return status(503)
      return status(403)
    }
    let body
    try { body = await verifiedBody(upstream, first.item) } catch { return status(502) }
    if (!body) return status(502)
    const second = await resolve()
    if (second.denial) return status(second.denial)
    if (!consistent(second.item, first.item)) return status(409)
    return new Response(body, { headers: { ...headers, 'content-type': first.item.mime, 'content-length': String(body.byteLength) } })
  } catch { return status(403) }
  finally { clearTimeout(timer) }
}
