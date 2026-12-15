import { blockedRequestError, resolveOutbound } from '../outbound'
import { registryBaseUrl } from './registry-client'

/** Only the registry client can reach the network. All application reads stay in Nitro. */
export default defineNitroPlugin(nitroApp => {
  if (import.meta.prerender) return
  registryBaseUrl()

  globalThis.fetch = async (input, init) => {
    const url = input instanceof Request ? input.url : String(input)
    const target = resolveOutbound(url)
    if (target.kind === 'block') throw blockedRequestError()

    const path = target.kind === 'rewrite' ? target.url : url
    // Nitro spreads init into a plain object, so Request prototype getters would be lost.
    if (input instanceof Request) {
      const request = new Request(input, init)
      init = {
        ...init,
        method: request.method,
        headers: request.headers,
        body: request.body,
        signal: request.signal,
        credentials: request.credentials,
        cache: request.cache,
        mode: request.mode,
        integrity: request.integrity,
        referrer: request.referrer,
        referrerPolicy: request.referrerPolicy,
      }
    }
    init?.signal?.throwIfAborted()
    return nitroApp.localFetch(path, { ...init, redirect: 'error' })
  }
})
