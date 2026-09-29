/**
 * Decides where an outbound request goes when npmx runs without internet access.
 *
 * - `pass`: the request is sent unchanged (relative URLs, loopback, allowed hosts).
 * - `rewrite`: a public host with a local replacement; `url` is the new target.
 *   A target starting with `/` is served by npmx itself.
 * - `block`: any other external host. Callers fail these immediately so pages
 *   don't wait for a network timeout.
 */
export type OutboundTarget =
  | { kind: 'pass' }
  | { kind: 'rewrite'; url: string }
  | { kind: 'block'; host: string }

export interface OutboundRules {
  /** Hosts that are reachable and receive requests unchanged. */
  allowedHosts: readonly string[]
  /** Public hosts mapped to the base URL (or root-relative path) that replaces them. */
  rewrites: Readonly<Record<string, string>>
}

const LOOPBACK_HOSTNAMES = new Set(['localhost', '127.0.0.1', '[::1]'])

export function resolveOutbound(url: string, rules: OutboundRules): OutboundTarget {
  const parsed = URL.parse(url)
  if (!parsed) return { kind: 'pass' }

  const base = rules.rewrites[parsed.host]
  if (base !== undefined) {
    return { kind: 'rewrite', url: `${base.replace(/\/$/, '')}${parsed.pathname}${parsed.search}` }
  }

  if (LOOPBACK_HOSTNAMES.has(parsed.hostname) || rules.allowedHosts.includes(parsed.host)) {
    return { kind: 'pass' }
  }

  return { kind: 'block', host: parsed.host }
}

export function blockedRequestError(host: string): TypeError {
  return new TypeError(`Request to ${host} blocked: npmx is running in air-gapped mode`)
}

/** Public hosts that npmx replaces when air-gapped. */
export const NPM_REGISTRY_HOST = 'registry.npmjs.org'
export const FAST_NPM_META_HOST = 'npm.antfu.dev'
export const JSDELIVR_CDN_HOST = 'cdn.jsdelivr.net'
export const JSDELIVR_DATA_HOST = 'data.jsdelivr.com'

/** Root-relative paths where npmx serves those replacements. */
export const REGISTRY_PROXY_PATH = '/_registry'
export const VERSION_META_PATH = '/_meta'
export const JSDELIVR_PATH = '/_jsdelivr'
