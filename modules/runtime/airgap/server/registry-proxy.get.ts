import type { Packument } from '#shared/types/npm-registry'
import type { AvailabilityStore } from '../availability'
import type { SearchIndexEntry } from '../search'
import { availablePage } from '../availability'
import { REGISTRY_PROXY_PATH } from '../outbound'
import { packumentToSearchIndexEntry, rankIndex, toSearchResult } from '../search'
import { resolveSpecifier } from '../version-meta'
import { createAvailabilityStore } from './availability-store'

const MAX_SEARCH_SIZE = 250
const PACKAGE_NAME = /^(?:@[a-z0-9][\w.-]*\/)?[a-z0-9][\w.-]*$/
const MISSING_PACKAGE_TTL_MS = 5 * 60 * 1000
const MAX_MISSING_PACKAGES = 10_000
const AVAILABILITY_TTL_MS = 24 * 60 * 60 * 1000
const DEFAULT_AVAILABILITY_DIR = './.cache/availability'
// Bounds how many packuments one search requests from the registry.
const MAX_AVAILABILITY_CHECKS = 60
const AVAILABILITY_CONCURRENCY = 8

/**
 * Package names the registry recently reported as missing. Search looks up
 * every typed word as a name, so misses are cached as well as hits.
 */
const missingPackages = new Map<string, number>()

/** Packuments from the registry, cached so browser navigation doesn't refetch them. */
const fetchPackument = defineCachedFunction(
  (registryUrl: string, path: string) => $fetch<Packument>(`${registryUrl}${path}`),
  {
    maxAge: 60 * 5,
    swr: true,
    name: 'airgap-packument',
    getKey: (_registryUrl: string, path: string) => path,
  },
)

async function getPackument(registryUrl: string, name: string, path: string): Promise<Packument> {
  if ((missingPackages.get(name) ?? 0) > Date.now()) {
    throw createError({ statusCode: 404, message: 'Package not found' })
  }
  try {
    return await fetchPackument(registryUrl, path)
  } catch (error) {
    const statusCode = (error as { statusCode?: number }).statusCode ?? 502
    if (statusCode === 404) {
      if (missingPackages.size >= MAX_MISSING_PACKAGES) missingPackages.clear()
      missingPackages.set(name, Date.now() + MISSING_PACKAGE_TTL_MS)
    } else {
      // Surfaces TLS, DNS, proxy, and authentication problems reaching the registry.
      // eslint-disable-next-line no-console
      console.error(`[airgap] GET ${registryUrl}${path} failed:`, error)
    }
    throw createError({ statusCode, message: 'Registry request failed' })
  }
}

let searchIndexEntries: Promise<SearchIndexEntry[]> | undefined

function loadSearchIndex(): Promise<SearchIndexEntry[]> {
  searchIndexEntries ??= useStorage('assets:airgap')
    .getItem<SearchIndexEntry[]>('search-index.json')
    .then(entries => entries ?? [])
  return searchIndexEntries
}

let availabilityStore: AvailabilityStore | undefined

function useAvailabilityStore(registryUrl: string, dir: string): AvailabilityStore {
  availabilityStore ??= createAvailabilityStore({
    dir: dir || DEFAULT_AVAILABILITY_DIR,
    ttlMs: AVAILABILITY_TTL_MS,
    lookup: async name => {
      try {
        const packument = await getPackument(registryUrl, name, `/${encodePackageName(name)}`)
        return packumentToSearchIndexEntry(packument)
      } catch (error) {
        return (error as { statusCode?: number }).statusCode === 404 ? null : undefined
      }
    },
  })
  return availabilityStore
}

/**
 * Answers npm search from the index bundled at build time, listing only the
 * packages the registry has. An exact package name is also looked up in the
 * registry, so packages outside the index, such as internal ones, are found by
 * name.
 */
async function search(params: URLSearchParams, store: AvailabilityStore) {
  const text = params.get('text')?.trim() ?? ''
  const size = Math.min(Number(params.get('size')) || 20, MAX_SEARCH_SIZE)
  const from = Number(params.get('from')) || 0

  const page = await availablePage(rankIndex(await loadSearchIndex(), text), store, {
    from,
    size,
    maxChecks: MAX_AVAILABILITY_CHECKS,
    concurrency: AVAILABILITY_CONCURRENCY,
  })
  const name = text.toLowerCase()

  if (from === 0 && PACKAGE_NAME.test(name) && page.results[0]?.package.name !== name) {
    const packument = await fetchNpmPackage(name).catch(() => undefined)
    if (packument) {
      const rest = page.results.filter(result => result.package.name !== name)
      const wasListed = rest.length < page.results.length
      const exact = toSearchResult(packumentToSearchIndexEntry(packument), Number.MAX_SAFE_INTEGER)
      page.results = [exact, ...rest].slice(0, size)
      if (!wasListed) page.total += 1
    }
  }

  return { objects: page.results, total: page.total, time: new Date().toISOString() }
}

/**
 * Parses `/<name>` (a packument) and `/<name>/<version-or-tag>` (the registry's
 * single-version endpoint). Other paths, such as tarballs and `/-/` APIs, return null.
 */
function parsePackagePath(path: string): { name: string; specifier?: string } | null {
  const segments = decodeURIComponent(path).split('/').filter(Boolean)
  const nameLength = segments[0]?.startsWith('@') ? 2 : 1
  if (segments[0] === '-' || segments.length < nameLength || segments.length > nameLength + 1) {
    return null
  }
  return { name: segments.slice(0, nameLength).join('/'), specifier: segments[nameLength] }
}

/**
 * Serves npm registry requests from the configured registry. Search and
 * single-version requests are answered locally, since private registries
 * don't always offer them; everything else is forwarded.
 */
export default defineEventHandler(async event => {
  const { registryUrl, availabilityDir } = useRuntimeConfig(event)
  const { pathname, search: query, searchParams } = getRequestURL(event)
  const path = pathname.slice(REGISTRY_PROXY_PATH.length)
  const baseUrl = registryUrl.replace(/\/$/, '')

  if (path === '/-/v1/search') {
    return search(searchParams, useAvailabilityStore(baseUrl, availabilityDir))
  }

  const packageRequest = parsePackagePath(path)
  if (packageRequest) {
    const { name, specifier } = packageRequest
    const packument = await getPackument(baseUrl, name, `/${encodePackageName(name)}`)
    if (!specifier) return packument

    const version = resolveSpecifier(packument, specifier)
    const manifest = version ? packument.versions[version] : undefined
    if (!manifest) throw createError({ statusCode: 404, message: 'Version not found' })
    return manifest
  }

  const response = await fetch(`${baseUrl}${path}${query}`, {
    headers: { accept: getRequestHeader(event, 'accept') ?? 'application/json' },
  })

  return new Response(response.body, {
    status: response.status,
    headers: { 'content-type': response.headers.get('content-type') ?? 'application/json' },
  })
})
