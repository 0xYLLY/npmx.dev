export const AIRGAP_REGISTRY_SOURCE_STATE_KEY = 'airgap-registry-source'

export type AirgapRegistrySource =
  | {
      kind: 'artifactory' | 'registry'
      baseUrl: string
      label: string
    }
  | {
      kind: 'custom'
      template: string
      label: string
    }

export interface AirgapRegistrySourceState {
  ready: boolean
  source: AirgapRegistrySource | null
}

export interface PackageSourceLink {
  url: string
  label: string
  kind: 'npm' | 'artifactory' | 'registry' | 'custom'
}

const UNSAFE_REGISTRY_URL = /[?#\\\s]|%(?:25|2e|5c)|\/\.{1,2}(?:\/|$)/i
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]'])
const TEMPLATE_PLACEHOLDER = /\{(?:name|encodedName|version)\}/

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i)
    if (code <= 0x1f || code === 0x7f) return true
  }
  return false
}

function isAllowedSourceOrigin(parsed: URL): boolean {
  if (parsed.username || parsed.password) return false
  if (parsed.protocol === 'https:') return true
  return parsed.protocol === 'http:' && LOOPBACK_HOSTS.has(parsed.hostname)
}

/**
 * Validate a private air-gapped registry URL and normalize it without a
 * trailing slash. Rejects public `registry.npmjs.org`, credentials, query
 * strings, fragments, and unsafe path sequences.
 */
export function parsePrivateRegistryBaseUrl(registryUrl: string): string | null {
  if (!registryUrl || hasControlChar(registryUrl)) return null
  const base = URL.parse(registryUrl)
  if (
    !base ||
    !isAllowedSourceOrigin(base) ||
    base.hostname.replace(/\.$/, '') === 'registry.npmjs.org' ||
    UNSAFE_REGISTRY_URL.test(registryUrl) ||
    /%2f/i.test(registryUrl)
  ) {
    return null
  }
  return base.href.replace(/\/$/, '')
}

function inferCustomSourceLabel(parsed: URL): string {
  if (
    /artifactory|jfrog/i.test(parsed.hostname) ||
    /\/(?:artifactory|ui\/(?:repos|packages))\//i.test(parsed.pathname)
  ) {
    return 'Artifactory'
  }
  if (/\/-\/web\/detail(?:\/|$)/i.test(parsed.pathname)) {
    return 'Verdaccio'
  }
  if (/^#browse\//i.test(parsed.hash)) {
    return 'Nexus'
  }
  if (/^(?:www\.)?npmjs\.com$/i.test(parsed.hostname)) {
    return 'npm'
  }
  return parsed.hostname
}

/**
 * Derive a browser-safe "source of truth" target for an air-gapped registry.
 * Supports an explicit `registryWebUrl` override/template and otherwise
 * maps Artifactory npm API URLs to Artifactory's UI repository tree.
 */
export function resolveAirgapRegistrySource(
  registryUrl: string,
  registryWebUrl?: string,
): AirgapRegistrySource | null {
  const trimmedOverride = registryWebUrl?.trim()
  if (trimmedOverride) {
    if (/[\s\\]/.test(trimmedOverride) || hasControlChar(trimmedOverride)) return null
    const sample = trimmedOverride
      .replaceAll('{name}', 'pkg')
      .replaceAll('{encodedName}', 'pkg')
      .replaceAll('{version}', '1.0.0')
    const parsed = URL.parse(sample)
    if (!parsed || !isAllowedSourceOrigin(parsed)) return null
    return {
      kind: 'custom',
      template: trimmedOverride,
      label: inferCustomSourceLabel(parsed),
    }
  }

  const baseUrl = parsePrivateRegistryBaseUrl(registryUrl)
  if (!baseUrl) return null

  const parsed = new URL(baseUrl)
  const artifactoryMatch = /^(.*?)\/artifactory\/api\/npm\/([^/]+)$/i.exec(parsed.pathname)
  if (artifactoryMatch) {
    const prefix = artifactoryMatch[1] ?? ''
    const repo = artifactoryMatch[2]!
    return {
      kind: 'artifactory',
      baseUrl: `${parsed.origin}${prefix}/ui/repos/tree/General/${encodeURIComponent(repo)}`,
      label: 'Artifactory',
    }
  }

  return {
    kind: 'registry',
    baseUrl,
    label: parsed.hostname,
  }
}

function isSafePackageName(packageName: string): boolean {
  if (!packageName || /[\s\\?#]/.test(packageName) || hasControlChar(packageName)) {
    return false
  }
  if (packageName.startsWith('@')) {
    const parts = packageName.split('/')
    if (parts.length !== 2) return false
    const [scope, pkg] = parts
    if (!scope || !pkg || scope.length <= 1) return false
    const bareScope = scope.slice(1)
    if (bareScope === '.' || bareScope === '..' || pkg === '.' || pkg === '..') {
      return false
    }
    return true
  }
  return !packageName.includes('/') && packageName !== '.' && packageName !== '..'
}

function encodePackagePath(packageName: string): string {
  if (packageName.startsWith('@')) {
    const slash = packageName.indexOf('/')
    const bareScope = packageName.slice(1, slash)
    const pkg = packageName.slice(slash + 1)
    return `@${encodeURIComponent(bareScope)}/${encodeURIComponent(pkg)}`
  }
  return encodeURIComponent(packageName)
}

function encodePackageSegment(packageName: string): string {
  if (packageName.startsWith('@')) {
    return `@${encodeURIComponent(packageName.slice(1))}`
  }
  return encodeURIComponent(packageName)
}

/**
 * Build the external "source of truth" link for a package (npmjs.com when
 * connected, or the configured Artifactory / private registry in airgap mode).
 */
export function buildPackageSourceLink(
  packageName: string,
  options: {
    airgap: boolean
    source?: AirgapRegistrySource | null
    requestedVersion?: string | null
    resolvedVersion?: string | null
  },
): PackageSourceLink | null {
  if (!isSafePackageName(packageName)) return null

  if (!options.airgap) {
    const base = `https://www.npmjs.com/package/${encodePackagePath(packageName)}`
    const url =
      options.requestedVersion && options.resolvedVersion
        ? `${base}/v/${encodeURIComponent(options.resolvedVersion)}`
        : base
    return { url, label: 'npm', kind: 'npm' }
  }

  const source = options.source
  if (!source) return null

  if (source.kind !== 'custom') {
    const pkgPath =
      source.kind === 'artifactory'
        ? encodePackagePath(packageName)
        : encodePackageSegment(packageName)
    return {
      url: `${source.baseUrl}/${pkgPath}`,
      label: source.label,
      kind: source.kind,
    }
  }

  let url: string
  if (!TEMPLATE_PLACEHOLDER.test(source.template)) {
    url = `${source.template.replace(/\/+$/, '')}/${encodePackagePath(packageName)}`
  } else {
    const effectiveVersion = options.resolvedVersion || options.requestedVersion || ''
    url = source.template
    if (!effectiveVersion) {
      url = url.replace(/\/\{version\}(?=$|[?#])/g, '').replaceAll('{version}', '')
    } else {
      url = url.replaceAll('{version}', encodeURIComponent(effectiveVersion))
    }
    url = url
      .replaceAll('{encodedName}', encodePackageSegment(packageName))
      .replaceAll('{name}', encodePackagePath(packageName))
  }

  const parsed = URL.parse(url)
  if (!parsed || !isAllowedSourceOrigin(parsed)) return null

  return {
    url,
    label: source.label,
    kind: 'custom',
  }
}
