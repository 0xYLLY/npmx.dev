export type OutboundTarget = { kind: 'pass' } | { kind: 'rewrite'; url: string } | { kind: 'block' }

export const NPM_REGISTRY_ORIGIN = 'https://registry.npmjs.org'
export const REGISTRY_PROXY_PATH = '/_registry'
export const VERSION_META_PATH = '/_meta'
export const JSDELIVR_PATH = '/_jsdelivr'

const replacements = new Map([
  [NPM_REGISTRY_ORIGIN, REGISTRY_PROXY_PATH],
  ['https://npm.antfu.dev', VERSION_META_PATH],
  ['https://cdn.jsdelivr.net', `${JSDELIVR_PATH}/cdn`],
  ['https://data.jsdelivr.com', `${JSDELIVR_PATH}/data`],
])

/** Only the browser has a trusted application origin. Never infer it from a Host header. */
export function resolveOutbound(url: string, appOrigin?: string): OutboundTarget {
  if (url.includes('\\') || url.trimStart().startsWith('//')) return { kind: 'block' }
  const parsed = URL.parse(url, appOrigin)
  if (!parsed) {
    return url.startsWith('/') && !/[\r\n\t]/.test(url) ? { kind: 'pass' } : { kind: 'block' }
  }
  if (parsed.username || parsed.password || !['http:', 'https:'].includes(parsed.protocol)) {
    return { kind: 'block' }
  }
  if (parsed.origin === appOrigin) return { kind: 'pass' }

  const base = replacements.get(parsed.origin)
  return base ? { kind: 'rewrite', url: base + parsed.pathname + parsed.search } : { kind: 'block' }
}

export function blockedRequestError(): TypeError {
  return new TypeError('Request blocked in air-gapped mode')
}
