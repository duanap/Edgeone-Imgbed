// Portable asset metadata. Image-record KV is authoritative; a local backup never
// grants access to a missing, private, or deleted record.
const types = Object.freeze({ jpg: 'image/jpeg', png: 'image/png', gif: 'image/gif', webp: 'image/webp' })
export const maxAssetBytes = 5 * 1024 * 1024
export const assetPrefix = 'image_'
export const assetId = /^p_[a-f0-9]{32}$/
const pathPattern = /^\/([ito])\/(20[0-9]{2})\/(0[1-9]|1[0-2])\/(p_[a-f0-9]{32})\.(jpg|png|gif|webp)$/

export function parseAssetPath(path) {
  const match = pathPattern.exec(path)
  if (!match) return null
  const [, kind, year, month, id, ext] = match
  return { id, kind, year, month, ext, mime: types[ext], path }
}

export function reservedProviderObject(value) {
  return typeof value === 'string' && /(?:^|\/)imgbed-managed-p_[a-f0-9]{32}-[ito]\./i.test(value)
}

export function primaryPath(value) {
  if (typeof value !== 'string' || value.length > 500) return null
  // CNB may encode Unicode filenames. Decode each segment before validating and
  // encode it once when building our fixed origin URL.
  try {
    const parts = value.split('/').map(decodeURIComponent)
    return parts.every((s) => s && s !== '.' && s !== '..' && !/[/\\\x00-\x1f\x7f?#%]/.test(s)) &&
      /\.(?:webp|gif|jpe?g|png)$/i.test(parts.at(-1))
      ? parts.map(encodeURIComponent).join('/') : null
  } catch { return null }
}

export function cleanManagedRecord(input) {
  if (!input || !assetId.test(input.id) || !Array.isArray(input.assets) ||
      input.assets.length < 1 || input.assets.length > 3 ||
      !Number.isSafeInteger(input.createdAt) || input.createdAt < 0) return null
  const assets = {}
  for (const file of input.assets) {
    const path = parseAssetPath(file?.path)
    const source = primaryPath(file?.source)
    if (!path || !source || path.id !== input.id || assets[path.kind] || path.mime !== file.mime ||
        !Number.isSafeInteger(file.bytes) || file.bytes < 1 || file.bytes > maxAssetBytes ||
        !/^[a-f0-9]{64}$/.test(file.sha256)) return null
    assets[path.kind] = { path: path.path, source, mime: file.mime, bytes: file.bytes, sha256: file.sha256 }
  }
  if (!assets.i) return null
  const result = {
    id: input.id, name: String(input.name ?? '').slice(0, 200),
    url: assets.i.path, thumbnailUrl: assets.t?.path, originalUrl: assets.o?.path,
    size: assets.i.bytes, originalSize: assets.o?.bytes, type: assets.i.mime,
    createdAt: input.createdAt, managed: { assets, public: true, version: 1 },
  }
  for (const key of ['width', 'height']) {
    if (Number.isInteger(input[key]) && input[key] > 0 && input[key] < 100_000) result[key] = input[key]
  }
  return result
}

export function selectManagedAsset(record, parsed) {
  const item = record?.managed?.assets?.[parsed.kind]
  return !record?.deletedAt && record?.managed?.public === true &&
    item?.path === parsed.path && item.mime === parsed.mime ? item : null
}

export function sameAssetDigests(record, wanted) {
  const seq = (r) => Object.entries(r?.managed?.assets ?? {})
    .map(([kind, file]) => kind + ':' + file.sha256).sort().join(',')
  return seq(record) !== '' && seq(record) === seq(wanted)
}

export function primaryUrl(slug, source, privateApi = false) {
  if (typeof slug !== 'string' || !/^[\w.-]+(?:\/[\w.-]+){1,3}$/.test(slug) ||
      slug.split('/').some((part) => part === '.' || part === '..')) return null
  const safe = primaryPath(source)
  return safe ? (privateApi ? 'https://api.cnb.cool/' : 'https://cnb.cool/') + slug + '/-/imgs/' + safe : null
}

export const usePrivateCnbApi = (env) => env.CNB_ASSET_READ_MODE === 'private-api'

export function secureBearer(request, secret) {
  const supplied = request.headers.get('authorization') ?? ''
  if (typeof secret !== 'string' || secret.length < 32 || supplied.length !== secret.length + 7) return false
  const expected = 'Bearer ' + secret
  let delta = 0
  for (let i = 0; i < expected.length; i++) delta |= supplied.charCodeAt(i) ^ expected.charCodeAt(i)
  return delta === 0
}

export function imageSignature(buffer, mime) {
  if (buffer.length < 12) return false
  if (mime === 'image/jpeg') return buffer[0] === 255 && buffer[1] === 216 && buffer[2] === 255
  if (mime === 'image/png') return [137, 80, 78, 71, 13, 10, 26, 10].every((b, i) => buffer[i] === b)
  const ascii = (n, len) => String.fromCharCode(...buffer.subarray(n, n + len))
  if (mime === 'image/gif') return ['GIF87a', 'GIF89a'].includes(ascii(0, 6))
  return mime === 'image/webp' && ascii(0, 4) === 'RIFF' && ascii(8, 4) === 'WEBP'
}
