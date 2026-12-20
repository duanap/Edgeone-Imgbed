import { assetPrefix, imageSignature, maxAssetBytes, parseAssetPath, primaryUrl, selectManagedAsset, usePrivateCnbApi } from './_assets.js'

import { backupKey, readPolicy } from './image-records/_managed.js'

const failed = (status) => new Response(null, { status, headers: { 'cache-control': 'no-store' } })
const statuses = new Set([404, 408, 429, 500, 502, 503, 504])
const healthyPrimary = { failures: 0, since: 0, retryAt: 0, successes: 0, probing: false }
const allowedMethods = new Set(['GET', 'HEAD', 'OPTIONS'])

async function fetchAsset(fetcher, uri, item, signal, secret, allowMissingFallback = true) {
  let response
  try {
    response = await fetcher(uri, {
      signal, redirect: (secret || !allowMissingFallback) ? 'manual' : 'follow',
      headers: secret ? { Authorization: 'Bearer ' + secret } : undefined,
    })
    if (response.status !== 200) {
      await response.body?.cancel()
      return { fallback: statuses.has(response.status) && (response.status !== 404 || allowMissingFallback), upstream: response.status }
    }
    if (!response.body) return { fallback: true }
    const mime = (response.headers.get('content-type') || '').split(';')[0].trim().toLowerCase()
    const length = response.headers.get('content-length')
    const checkDeclaredLength = !response.headers.has('content-encoding')
    if ((mime !== item.mime && mime !== 'application/octet-stream') ||
        (checkDeclaredLength && length !== null && Number(length) !== item.bytes)) {
      await response.body.cancel()
      return { fallback: true }
    }
    // Buffer at most the catalogued 5 MiB before sending headers: a truncated
    // object can still switch sources. Never clone the buffered stream.
    const reader = response.body.getReader()
    const bytes = new Uint8Array(item.bytes)
    let offset = 0
    try {
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        // EdgeOne readers can yield ArrayBuffer or an offset view, not only Uint8Array.
        const chunk = ArrayBuffer.isView(value)
          ? new Uint8Array(value.buffer, value.byteOffset, value.byteLength)
          : value instanceof ArrayBuffer ? new Uint8Array(value) : null
        if (!chunk || chunk.byteLength > item.bytes - offset) return { fallback: true }
        bytes.set(chunk, offset)
        offset += chunk.byteLength
      }
    } finally {
      await reader.cancel().catch(() => {})
      reader.releaseLock()
    }
    if (offset !== item.bytes || !imageSignature(bytes, item.mime)) return { fallback: true }
    const digest = new Uint8Array(await globalThis.crypto.subtle.digest('SHA-256', bytes))
    const hex = Array.from(digest, (value) => value.toString(16).padStart(2, '0')).join('')
    if (hex !== item.sha256) return { fallback: true }
    return { bytes }
  } catch {
    return { fallback: true }
  }
}

async function fetchAssetBeforeDeadline(fetcher, uri, item, timeoutMs, secret, allowMissingFallback) {
  // Edge runtimes expose AbortController and timers, but may not expose AbortSignal.timeout.
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    return await fetchAsset(fetcher, uri, item, controller.signal, secret, allowMissingFallback)
  } finally {
    clearTimeout(timer)
  }
}

function parseBackupOrigin(env) {
  if (typeof env.BACKUP_ORIGIN_SECRET !== 'string' || env.BACKUP_ORIGIN_SECRET.length < 32) return null
  try {
    const url = new URL(env.BACKUP_ORIGIN)
    if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash ||
        url.pathname !== '/' || (url.port && url.port !== '443')) return null
    return url.origin
  } catch { return null }
}

function recordPrimaryResult(circuit, result, now, probe) {
  if (result.bytes) {
    if (!probe || ++circuit.successes >= 3) Object.assign(circuit, {
      failures: 0, since: 0, retryAt: 0, successes: 0,
    })
    return
  }
  if (!result.fallback || result.upstream === 404) return
  circuit.successes = 0
  if (now - circuit.since > 30_000) {
    circuit.failures = 0
    circuit.since = now
  }
  if (probe || ++circuit.failures >= 3) circuit.retryAt = now + 60_000
}

export async function serveAsset({ request, env, kv, cache, waitUntil, fetcher = fetch, now = Date.now,
  circuit = healthyPrimary, primaryTimeoutMs = 1500, cloudPrimaryTimeoutMs = 3500, backupTimeoutMs = 12_000 }) {
  const url = new URL(request.url)
  const parsed = parseAssetPath(url.pathname)
  if (!parsed) return failed(404)
  if (!allowedMethods.has(request.method)) return failed(405)
  const cors = { 'access-control-allow-origin': '*', 'cross-origin-resource-policy': 'cross-origin' }
  if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: {
    ...cors, 'access-control-allow-methods': 'GET, HEAD, OPTIONS',
  } })
  let item
  try {
    item = selectManagedAsset(await kv.get(assetPrefix + parsed.id, { type: 'json' }), parsed)
  } catch { return failed(503) }
  if (!item) return failed(404)
  if (!Number.isSafeInteger(item.bytes) || item.bytes < 1 || item.bytes > maxAssetBytes ||
      !/^[a-f0-9]{64}$/.test(item.sha256)) return failed(503)
  const privateApi = usePrivateCnbApi(env)
  const viaCloud = privateApi && env.CNB_PRIVATE_ORIGIN_TRANSPORT === 'cloud'
  const readToken = privateApi && !viaCloud ? env.CNB_READ_TOKEN : undefined
  if (privateApi && !viaCloud && (typeof readToken !== 'string' || !/^[!-~]{32,512}$/.test(readToken))) return failed(503)
  let primary = primaryUrl(env.SLUG_IMG, item.source, privateApi)
  if (viaCloud) {
    // Cloud needs no token in Edge; pin the explicit canonical site and never use a caller-provided origin.
    try {
      const site = new URL(env.CNB_BRIDGE_ORIGIN)
      if (site.protocol !== 'https:' || site.port || site.username || site.password || site.search ||
          site.hash || site.pathname !== '/' || site.origin !== url.origin) return failed(503)
      const origin = new URL('/api/private-cnb-origin', site)
      origin.searchParams.set('image', parsed.path)
      primary = origin.href
    } catch { return failed(503) }
  }
  if (privateApi && !primary) return failed(503)
  const etag = '"sha256-' + item.sha256 + '"'
  const headers = {
    ...cors, 'cache-control': 'no-cache, max-age=0, must-revalidate',
    'content-type': item.mime, 'content-length': String(item.bytes), etag,
    'x-content-type-options': 'nosniff',
  }
  // Query strings do not alter content. Digest versions the internal lookup.
  const cacheKey = new Request(url.origin + parsed.path + '?verified-sha256=' + item.sha256 + (viaCloud ? '&origin=private-api-cloud' : privateApi ? '&origin=private-api' : ''))
  const deliver = (body) => {
    const tags = (request.headers.get('if-none-match') || '').split(',').map((tag) => tag.trim().replace(/^W\//, ''))
    if (tags.includes(etag) || tags.includes('*')) {
      const rest = { ...headers }
      delete rest['content-length']
      return new Response(null, { status: 304, headers: rest })
    }
    return new Response(request.method === 'HEAD' ? null : body, { headers })
  }
  let mode
  try { mode = await readPolicy(env, kv) } catch { return failed(503) }
  if (mode === 'auto' && cache) {
    try {
      const hit = await cache.match(cacheKey)
      if (hit?.ok && hit.headers.get('etag') === etag) {
        const response = deliver(hit.body)
        if (!response.body) void hit.body?.cancel().catch(() => {})
        return response
      }
    } catch { /* cache unavailable: use the origins */ }
  }
  const backup = parseBackupOrigin(env)
  let result
  let source
  const time = now()
  const probe = mode === 'auto' && circuit.retryAt > 0
  const canProbe = !probe || (!circuit.probing && time >= circuit.retryAt)
  if (mode !== 'backup' && primary && (mode === 'primary' || canProbe)) {
    if (probe) circuit.probing = true
    try {
      result = await fetchAssetBeforeDeadline(fetcher, primary, item, viaCloud ? cloudPrimaryTimeoutMs : primaryTimeoutMs, readToken, !privateApi)
      if (mode === 'auto') recordPrimaryResult(circuit, result, time, probe)
      if (result.bytes) source = 'cnb'
    } finally { if (probe) circuit.probing = false }
  }
  if (!source && (mode === 'backup' || !result || result.fallback) && mode !== 'primary' &&
      backup) {
    let acknowledged
    try { acknowledged = await kv.get(backupKey(parsed.id, parsed.kind, item.sha256), { type: 'json' }) }
    catch { return failed(503) }
    if (!acknowledged?.at) return failed(result?.upstream === 404 ? 404 : 503)
    result = await fetchAssetBeforeDeadline(fetcher, backup + '/backup' + parsed.path, item,
      backupTimeoutMs, env.BACKUP_ORIGIN_SECRET)
    if (result.bytes) source = 'backup'
  }
  if (!source) return failed(result?.upstream === 404 ? 404 : 503)
  if (mode === 'auto' && cache) {
    const ttl = source === 'backup' ? 300 : 3600
    const fill = Promise.resolve().then(() => cache.put(cacheKey, new Response(result.bytes, {
      headers: { ...headers, 'cache-control': 'max-age=' + ttl },
    }))).catch(() => {})
    if (waitUntil) waitUntil(fill)
    else await fill
  }
  return deliver(result.bytes)
}
