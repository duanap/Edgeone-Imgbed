// Strictly read-only verification for a confirmed disposable Makers preview.
import { pathToFileURL } from 'node:url'

export function stagingTarget(input, { local = false, expectedHost = '' } = {}) {
  const url = new URL(input)
  if (url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
    throw new Error('Pass a bare, credential-free preview origin')
  }
  if (local) {
    if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || !url.port) {
      throw new Error('Local mode accepts only an explicit IPv4 loopback port')
    }
  } else if (url.protocol !== 'https:' || url.port || url.hostname !== expectedHost ||
      !/^(?:[a-z0-9]+-)*staging(?:-[a-z0-9]+)*\.edgeone\.(?:app|run)$/.test(url.hostname)) {
    throw new Error('Expected an explicitly approved *-staging*.edgeone.app or *.edgeone.run HTTPS preview, never a custom domain')
  }
  return url
}

export async function runPreflight(input, { local = false, expectedHost = '', fetcher = fetch } = {}) {
  const url = stagingTarget(input, { local, expectedHost })
  const checks = []
  async function check(label, path, method, inspect) {
    try {
      const response = await fetcher(new URL(path, url), {
        method, redirect: 'manual', signal: AbortSignal.timeout(8000),
      })
      const pass = await inspect(response)
      if (!response.bodyUsed) await response.body?.cancel()
      checks.push({ label, pass: Boolean(pass), status: response.status })
    } catch {
      checks.push({ label, pass: false, status: 'network-or-unexpected-response' })
    }
  }
  const hasType = (response, type) => (response.headers.get('content-type') || '').startsWith(type)
  const jsonCode = async (response, status) => {
    if (response.status !== status || !hasType(response, 'application/json')) return null
    const data = await response.json()
    return data && typeof data.code === 'number' ? data : null
  }
  for (const path of ['/', '/backup']) {
    await check('SPA ' + path, path, 'GET', (r) => r.status === 200 && hasType(r, 'text/html'))
  }
  await check('Cloud Functions + password required', '/api/auth/status', 'GET', async (r) => {
    const response = await jsonCode(r, 200)
    return response?.code === 0 && response.data?.passwordEnabled === true
  })
  for (const query of ['registry=1', 'backup-sync=1', 'backup-admin=1']) {
    await check('unauthenticated Edge request rejected: ' + query, '/image-records?' + query, 'GET',
      async (r) => (await jsonCode(r, 401)) !== null && /no-store/.test(r.headers.get('cache-control') || ''))
  }
  // Reserved future-month, zero-entropy fixture ID. No image bytes are requested.
  for (const kind of ['i', 't', 'o']) {
    const path = '/' + kind + '/2099/12/p_' + '0'.repeat(32) + '.png'
    await check('Edge route ' + kind, path, 'OPTIONS', (r) => r.status === 204 &&
      /\bHEAD\b/.test(r.headers.get('access-control-allow-methods') || ''))
    await check('KV read / missing image ' + kind, path, 'HEAD', (r) => r.status === 404 &&
      /no-store/.test(r.headers.get('cache-control') || ''))
  }
  return { mode: local ? 'local-fixture' : 'cloud-preview-read-only', checks, pass: checks.every(row => row.pass) }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const [, , input, expectedHost] = process.argv
    if (!input || !expectedHost) throw new Error('Usage: node scripts/staging-preflight.mjs https://<verified-staging-host>/ <verified-staging-host>')
    const report = await runPreflight(input, { expectedHost })
    console.log(JSON.stringify(report, null, 2))
    process.exitCode = report.pass ? 0 : 1
  } catch (error) {
    console.error('Preflight blocked:', error.message)
    process.exitCode = 1
  }
}
