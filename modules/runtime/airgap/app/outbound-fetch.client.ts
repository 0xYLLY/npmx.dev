import {
  blockedRequestError,
  FAST_NPM_META_HOST,
  NPM_REGISTRY_HOST,
  REGISTRY_PROXY_PATH,
  resolveOutbound,
  VERSION_META_PATH,
} from '../outbound'

/**
 * Routes the browser's registry and fast-npm-meta requests through npmx's own
 * server, and fails requests to any other external host immediately.
 */
export default defineNuxtPlugin({
  name: 'airgap-outbound-fetch',
  enforce: 'pre',
  setup() {
    const rules = {
      allowedHosts: [window.location.host],
      rewrites: {
        [NPM_REGISTRY_HOST]: REGISTRY_PROXY_PATH,
        [FAST_NPM_META_HOST]: VERSION_META_PATH,
      },
    }
    const originalFetch = window.fetch.bind(window)

    window.fetch = (input, init) => {
      const url = input instanceof Request ? input.url : String(input)
      const target = resolveOutbound(url, rules)

      if (target.kind === 'block') return Promise.reject(blockedRequestError(target.host))
      if (target.kind === 'pass') return originalFetch(input, init)
      return originalFetch(
        input instanceof Request ? new Request(target.url, input) : target.url,
        init,
      )
    }
  },
})
