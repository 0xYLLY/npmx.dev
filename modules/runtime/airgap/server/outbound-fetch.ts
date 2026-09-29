import {
  blockedRequestError,
  FAST_NPM_META_HOST,
  JSDELIVR_CDN_HOST,
  JSDELIVR_DATA_HOST,
  JSDELIVR_PATH,
  NPM_REGISTRY_HOST,
  REGISTRY_PROXY_PATH,
  resolveOutbound,
  VERSION_META_PATH,
} from '../outbound'

/**
 * Routes every server-side request made with `fetch` (which `$fetch`, ofetch,
 * and fast-npm-meta all call at request time). npm registry, fast-npm-meta, and
 * jsDelivr requests go to npmx's own routes, which are backed by the configured
 * registry; requests to the registry itself (tarballs) pass through; requests to
 * any other external host fail immediately.
 */
export default defineNitroPlugin(nitroApp => {
  // Pre-rendering runs inside the build process, which still needs the internet
  // (fonts, for example), and the build runs where the internet is reachable.
  if (import.meta.prerender) return

  const { registryUrl } = useRuntimeConfig()
  if (!registryUrl) {
    throw new Error('NUXT_REGISTRY_URL must be set when npmx runs in air-gapped mode')
  }

  const rules = {
    allowedHosts: [new URL(registryUrl).host],
    rewrites: {
      [NPM_REGISTRY_HOST]: REGISTRY_PROXY_PATH,
      [FAST_NPM_META_HOST]: VERSION_META_PATH,
      [JSDELIVR_CDN_HOST]: `${JSDELIVR_PATH}/cdn`,
      [JSDELIVR_DATA_HOST]: `${JSDELIVR_PATH}/data`,
    },
  }
  const originalFetch = globalThis.fetch

  globalThis.fetch = (input, init) => {
    const url = input instanceof Request ? input.url : String(input)
    const target = resolveOutbound(url, rules)

    if (target.kind === 'block') return Promise.reject(blockedRequestError(target.host))
    if (target.kind === 'pass') return originalFetch(input, init)

    const request = input instanceof Request ? new Request(target.url, input) : target.url
    return target.url.startsWith('/')
      ? nitroApp.localFetch(target.url, init)
      : originalFetch(request, init)
  }
})
