import { REGISTRY_PROXY_PATH } from '../outbound'

/**
 * Forwards the browser's registry requests to the configured registry, so the
 * registry doesn't need CORS and its address stays on the server.
 */
export default defineEventHandler(async event => {
  const { registryUrl } = useRuntimeConfig(event).airgap
  const { pathname, search } = getRequestURL(event)
  const target = `${registryUrl.replace(/\/$/, '')}${pathname.slice(REGISTRY_PROXY_PATH.length)}${search}`

  const response = await fetch(target, {
    headers: { accept: getRequestHeader(event, 'accept') ?? 'application/json' },
  })

  return new Response(response.body, {
    status: response.status,
    headers: { 'content-type': response.headers.get('content-type') ?? 'application/json' },
  })
})
