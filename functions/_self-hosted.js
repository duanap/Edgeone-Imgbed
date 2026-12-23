/** Local transport only. The public BASE_IMG_URL remains the source of permanent links. */
export function serviceOrigin(env) {
  if (env?.IMGBED_SELF_HOSTED === '1') {
    const local = env?.IMGBED_INTERNAL_ORIGIN
    if (typeof local !== 'string' || !/^http:\/\/127\.0\.0\.1:[0-9]{1,5}$/.test(local)) {
      throw new Error('Missing loopback origin for self-hosted API')
    }
    return local
  }
  return String(env?.BASE_IMG_URL || '').replace(/\/+$/, '')
}
