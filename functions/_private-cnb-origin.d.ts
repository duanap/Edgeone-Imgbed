export type PrivateCnbOptions = { site?: string, approvedSlug?: string, runtimeSlug?: string, token?: string, lookupSecret?: string, fetcher?: typeof fetch }
export function privateCloudOrigin(request: Request, options: PrivateCnbOptions): Promise<Response>
