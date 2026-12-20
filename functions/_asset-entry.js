import { serveAsset } from './_serve-asset.js'

export const onRequest = (context) => {
  const kv = globalThis.IMG_RECORDS_KV ?? context.env?.IMG_RECORDS_KV
  return serveAsset({
    request: context.request, env: context.env ?? {}, kv,
    cache: globalThis.caches?.default,
    waitUntil: typeof context.waitUntil === 'function' ? context.waitUntil.bind(context) : undefined,
  })
}
