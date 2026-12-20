import {
  assetId, assetPrefix, cleanManagedRecord, parseAssetPath, primaryUrl, sameAssetDigests, secureBearer, usePrivateCnbApi,
} from '../_assets.js'

const publicMode = 'image_read_mode'
const jobKey = 'imgbed_backup_operator_job'
const workerKey = 'imgbed_backup_worker_seen'
const jobKinds = ['sync', 'verify']
const jobEnabled = (env) => env.BACKUP_WORKER_JOBS === '1'
const jobExpiry = 60 * 60 * 1000
async function readJob(kv) {
  const job = await kv.get(jobKey, { type: 'json' })
  if (['queued', 'running'].includes(job?.state) && Date.now() - job.at >= jobExpiry) {
    return { ...job, state: 'failed', issues: 1 }
  }
  return job
}
const recentWorker = (seen) => Number.isSafeInteger(seen?.at) && Date.now() - seen.at < 20 * 60 * 1000
export const backupKey = (id, kind, sha) => 'imgbed_copy_' + id + '_' + kind + '_' + sha
const response = (status, data) => new Response(JSON.stringify({ code: status < 400 ? 0 : status, data }), {
  status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
})
const dataOf = (record) => ({
  id: record.id, createdAt: record.createdAt,
  assets: Object.values(record.managed.assets),
})

export async function registryRequest(request, env, kv, onSave) {
  if (!secureBearer(request, env.IMAGE_REGISTRY_SECRET)) return response(401, null)
  const url = new URL(request.url)
  const id = url.searchParams.get('id') || ''
  if (!assetId.test(id)) return response(400, null)
  const key = assetPrefix + id
  const record = await kv.get(key, { type: 'json' })
  if (record?.deletedAt || (record && !record.managed)) return response(409, null)
  if (request.method === 'GET') return record ? response(200, dataOf(record)) : response(404, null)
  if (request.method !== 'PUT') return response(405, null)
  if (Number(request.headers.get('content-length')) > 8192) return response(413, null)
  const raw = await request.text()
  if (raw.length > 8192) return response(413, null)
  let input
  try {
    const submitted = JSON.parse(raw)
    if (submitted?.public === false || submitted?.managed?.public === false || submitted?.deletedAt) {
      return response(409, null)
    }
    input = cleanManagedRecord(submitted)
  } catch { return response(400, null) }
  if (!input || input.id !== id) return response(400, null)
  if (record) return sameAssetDigests(record, input) ? response(200, dataOf(record)) : response(409, null)
  await onSave(input)
  return response(201, dataOf(input))
}

export async function backupRequest(request, env, kv) {
  if (!secureBearer(request, env.BACKUP_SYNC_SECRET)) return response(401, null)
  const url = new URL(request.url)
  if (url.searchParams.get('job') === '1') {
    if (!jobEnabled(env) || request.method !== 'POST') return response(409, null)
    if (Number(request.headers.get('content-length')) > 512) return response(413, null)
    const raw = await request.text()
    if (raw.length > 512) return response(413, null)
    let body
    try { body = JSON.parse(raw) } catch { return response(400, null) }
    const now = Date.now()
    await kv.put(workerKey, JSON.stringify({ at: now }))
    const job = await readJob(kv)
    if (body?.action === 'take') {
      if (job?.state !== 'queued' || !jobKinds.includes(job.kind)) return response(200, { job: null })
      const started = { ...job, state: 'running', startedAt: now }
      await kv.put(jobKey, JSON.stringify(started))
      return response(200, { job: started })
    }
    if (body?.action !== 'finish' || job?.state !== 'running' || body.id !== job.id ||
        !Number.isSafeInteger(body.issues) || body.issues < 0 || body.issues > 1000000) {
      return response(409, null)
    }
    await kv.put(jobKey, JSON.stringify({ ...job, state: body.issues ? 'failed' : 'done',
      endAt: now, issues: body.issues }))
    return response(200, { recorded: true })
  }
  if (request.method === 'GET') {
    const cursor = url.searchParams.get('cursor') || ''
    if (cursor.length > 1024) return response(400, null)
    const limit = Math.max(1, Math.min(40, Number(url.searchParams.get('limit')) || 40))
    const page = await kv.list({ prefix: assetPrefix, ...(cursor ? { cursor } : {}), limit })
    const files = []
    for (const entry of page.keys ?? []) {
      const id = entry.key.slice(assetPrefix.length)
      if (!assetId.test(id)) continue
      const record = await kv.get(entry.key, { type: 'json' })
      if (!record?.managed?.assets) continue
      for (const [kind, item] of Object.entries(record.managed.assets)) {
        const origin = primaryUrl(env.SLUG_IMG, item.source, usePrivateCnbApi(env))
        if (!origin) continue
        const confirmed = await kv.get(backupKey(id, kind, item.sha256), { type: 'json' })
        files.push({ ...item, id, kind, origin, deletedAt: record.deletedAt || null,
          name: record.name, createdAt: record.createdAt, width: record.width, height: record.height,
          public: record.managed.public === true, backedUpAt: confirmed?.at ?? null })
      }
    }
    return response(200, { files, next: page.complete ? '' : (page.cursor || ''), complete: !!page.complete })
  }
  if (request.method !== 'POST') return response(405, null)
  if (Number(request.headers.get('content-length')) > 1024) return response(413, null)
  const raw = await request.text()
  if (raw.length > 1024) return response(413, null)
  let item
  try { item = JSON.parse(raw) } catch { return response(400, null) }
  const path = parseAssetPath(item?.path)
  if (!path || !/^[a-f0-9]{64}$/.test(item.sha256)) return response(400, null)
  const record = await kv.get(assetPrefix + path.id, { type: 'json' })
  const file = record?.managed?.assets?.[path.kind]
  if (!file || file.path !== path.path || file.sha256 !== item.sha256) return response(409, null)
  if (record.deletedAt) return response(410, null)
  await kv.put(backupKey(path.id, path.kind, item.sha256), JSON.stringify({ at: Date.now() }))
  return response(200, { acknowledged: true })
}

export async function readPolicy(env, kv) {
  const configured = env.IMAGE_READ_MODE
  if (['primary', 'backup'].includes(configured)) return configured
  const data = await kv.get(publicMode, { type: 'json' })
  return ['primary', 'backup'].includes(data?.mode) ? data.mode : 'auto'
}

export async function manageBackupRequest(request, env, kv) {
  const url = new URL(request.url)
  if (request.method === 'GET') {
    const cursor = url.searchParams.get('cursor') || ''
    if (cursor.length > 1024) return response(400, null)
    const page = await kv.list({ prefix: assetPrefix, ...(cursor ? { cursor } : {}), limit: 25 })
    const counts = { total: 0, confirmed: 0, deleted: 0, pending: 0 }
    const exporting = url.searchParams.get('export') === '1'
    const records = []
    for (const entry of page.keys ?? []) {
      if (!assetId.test(entry.key.slice(assetPrefix.length))) continue
      const record = await kv.get(entry.key, { type: 'json' })
      if (exporting) {
        if (record?.managed?.assets) records.push({
          ...dataOf(record), name: record.name, width: record.width, height: record.height,
          public: record.managed.public === true && !record.deletedAt, deletedAt: record.deletedAt ?? null,
        })
        continue
      }
      for (const [kind, item] of Object.entries(record?.managed?.assets || {})) {
        if (record.deletedAt) { counts.deleted++; continue }
        counts.total++
        const ack = await kv.get(backupKey(record.id, kind, item.sha256), { type: 'json' })
        if (ack?.at) counts.confirmed++
        else counts.pending++
      }
    }
    if (exporting) return response(200, { records, next: page.complete ? '' : page.cursor, complete: !!page.complete })
    return response(200, { ...counts, mode: await readPolicy(env, kv),
      workerOnline: jobEnabled(env) && recentWorker(await kv.get(workerKey, { type: 'json' })),
      job: jobEnabled(env) ? await readJob(kv) : null,
      configured: Boolean(env.BACKUP_ORIGIN && env.BACKUP_ORIGIN_SECRET),
      fixedMode: ['primary', 'backup'].includes(env.IMAGE_READ_MODE),
      next: page.complete ? '' : page.cursor, complete: !!page.complete })
  }
  if (request.method === 'POST') {
    if (!jobEnabled(env) || !recentWorker(await kv.get(workerKey, { type: 'json' }))) return response(409, null)
    const kind = url.searchParams.get('job')
    if (!jobKinds.includes(kind)) return response(400, null)
    const now = Date.now()
    const current = await readJob(kv)
    if (['queued', 'running'].includes(current?.state)) {
      return response(409, null)
    }
    const job = { kind, id: crypto.randomUUID(), state: 'queued', at: now }
    await kv.put(jobKey, JSON.stringify(job))
    return response(202, { job })
  }
  if (request.method !== 'PUT') return response(405, null)
  const body = await request.json().catch(() => null)
  if (!['auto', 'primary', 'backup'].includes(body?.mode)) return response(400, null)
  if (['primary', 'backup'].includes(env.IMAGE_READ_MODE) ||
      (body.mode === 'backup' && !(env.BACKUP_ORIGIN && env.BACKUP_ORIGIN_SECRET))) return response(409, null)
  await kv.put(publicMode, JSON.stringify({ mode: body.mode }))
  return response(200, { mode: body.mode })
}
