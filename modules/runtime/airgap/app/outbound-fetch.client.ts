import { blockedRequestError, resolveOutbound } from '../outbound'

export default defineNuxtPlugin({
  name: 'airgap-outbound-fetch',
  enforce: 'pre',
  setup() {
    const originalFetch = window.fetch.bind(window)
    const { origin } = window.location

    window.fetch = async (input, init) => {
      const url = input instanceof Request ? input.url : String(input)
      const target = resolveOutbound(url, origin)
      if (target.kind === 'block') throw blockedRequestError()

      // Resolve against our own origin even if the document has an external <base>.
      const destination = new URL(
        target.kind === 'rewrite' ? target.url : url,
        window.location.href,
      )
      const request = input instanceof Request ? new Request(destination, input) : destination
      return originalFetch(request, { ...init, redirect: 'error' })
    }
  },
})
