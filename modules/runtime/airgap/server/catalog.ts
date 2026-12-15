import type { Packument } from '#shared/types/npm-registry'
import type { AvailabilityStore } from '../availability'
import type {
  CatalogMetadata,
  InventoryStatus,
  ParsedQuery,
  SearchIndexEntry,
  SearchPage,
} from '../search'
import { readFile, stat } from 'node:fs/promises'
import * as v from 'valibot'
import { availablePage } from '../availability'
import {
  inventorySchema,
  PACKAGE_NAME,
  packumentToSearchIndexEntry,
  parseRegistrySearchResponse,
  parseSearchQuery,
  rankIndex,
  searchIndex,
  toSearchResult,
} from '../search'
import { createAvailabilityStore } from './availability-store'

type Lookup = (name: string) => Promise<Packument>
export type RegistrySearch = (
  query: { text: string; size: number; from: number },
  signal?: AbortSignal | null,
) => Promise<Response>

const CONCURRENCY = 8
const MAX_CHECKS = 60
const MAX_SEARCH_SIZE = 250
const DISCOVERED_BOOST = 10_000
// Fetch a wide window of registry hits up front so later pages do not reorder earlier ones.
const MIN_REGISTRY_SEARCH_SIZE = 100
// The registry search endpoint returns at most this many hits per request.
const MAX_REGISTRY_SEARCH_SIZE = 250
const UNSUPPORTED_TTL_MS = 10 * 60 * 1000
const FAILED_TTL_MS = 60 * 1000
const nativeSearchUnsupportedUntil = new Map<string, number>()

function parseInventory(raw: string) {
  const { packages, updatedAt } = v.parse(inventorySchema, JSON.parse(raw))
  const scopes = new Set<string>()
  const maintainers = new Set<string>()
  for (const pkg of packages) {
    const name = pkg.name.toLowerCase()
    if (name.startsWith('@')) scopes.add(name.slice(1, name.indexOf('/')))
    for (const user of pkg.maintainers) maintainers.add(user.toLowerCase())
  }
  return { entries: packages, scopes, maintainers, updatedAt: new Date(updatedAt).toISOString() }
}

interface Inventory {
  path: string
  signature?: string
  snapshot?: ReturnType<typeof parseInventory>
  state: InventoryStatus['state']
  pending?: Promise<void>
}

let inventory: Inventory = { path: '', state: 'disabled' }

async function refresh(source: Inventory) {
  let signature: string | undefined
  try {
    const info = await stat(source.path, { bigint: true })
    signature = [info.ino, info.size, info.mtimeNs, info.ctimeNs].join(':')
    if (signature === source.signature) return
    source.signature = undefined
    const raw = await readFile(source.path, 'utf8')
    // Even an invalid file only needs parsing once until it changes.
    source.signature = signature
    source.snapshot = parseInventory(raw)
    source.state = 'ready'
  } catch {
    if (!signature) source.signature = undefined
    source.state = source.snapshot ? 'stale' : 'unavailable'
  }
}

async function loadInventory() {
  const path = useRuntimeConfig().airgapInventoryPath || ''
  if (inventory.path !== path) inventory = { path, state: path ? 'unavailable' : 'disabled' }
  const source = inventory
  if (path) {
    source.pending ??= refresh(source).finally(() => {
      source.pending = undefined
    })
    await source.pending
  }
  const { state, snapshot } = source
  const status: InventoryStatus = {
    state,
    count: snapshot?.entries.length ?? 0,
    updatedAt: snapshot?.updatedAt ?? null,
  }
  return { status, snapshot }
}

export async function getInventoryStatus(): Promise<InventoryStatus> {
  return (await loadInventory()).status
}

let index: Promise<SearchIndexEntry[]> | undefined
function loadIndex() {
  index ??= useStorage('assets:airgap')
    .getItem<SearchIndexEntry[]>('search-index.json')
    .then(entries => entries ?? [])
    .catch(() => {
      index = undefined
      throw createError({ statusCode: 503, message: 'Search index unavailable' })
    })
  return index
}

// Share the limit across simultaneous searches, including different queries.
let active = 0
const queue: (() => void)[] = []
async function checkPackage(lookup: Lookup, name: string) {
  if (active < CONCURRENCY) active++
  else {
    if (queue.length >= 128) throw createError({ statusCode: 503, message: 'Search busy' })
    await new Promise<void>(resolve => queue.push(resolve))
  }
  try {
    const entry = packumentToSearchIndexEntry(await lookup(name))
    if (entry.name.toLowerCase() !== name.toLowerCase() || !entry.version) {
      throw new Error('Invalid registry response')
    }
    return entry
  } catch (error) {
    const code = (error as { statusCode?: number } | null)?.statusCode
    if (code === 404) return null
    const statusCode = code && code >= 400 && code < 600 ? code : 502
    throw createError({ statusCode, message: 'Registry search failed' })
  } finally {
    const next = queue.shift()
    if (next) next()
    else active--
  }
}

const noopLookup: Lookup = () => {
  throw createError({ statusCode: 503, message: 'Lookup unavailable' })
}

let availability:
  | {
      registryUrl: string
      dir: string
      store: AvailabilityStore
      lookupRef: { current: Lookup }
    }
  | undefined

function getStore(registryUrl: string, dir: string, lookup?: Lookup) {
  if (availability?.registryUrl !== registryUrl || availability.dir !== dir) {
    const lookupRef = { current: lookup ?? noopLookup }
    const store = createAvailabilityStore({
      registryUrl,
      dir: dir || './.cache/availability',
      ttlMs: 24 * 60 * 60 * 1000,
      lookup: name => checkPackage(lookupRef.current, name),
    })
    availability = { registryUrl, dir, store, lookupRef }
  } else if (lookup) {
    availability.lookupRef.current = lookup
  }
  return availability.store
}

export async function rememberPackument(
  packument: Packument,
  registryUrl: string,
  availabilityDir: string,
): Promise<void> {
  const entry = packumentToSearchIndexEntry(packument)
  if (!entry.name || !entry.version || entry.name.length > 214 || !PACKAGE_NAME.test(entry.name)) {
    return
  }
  await getStore(registryUrl, availabilityDir).remember?.(entry)
}

async function searchRegistry(
  text: string,
  parsed: ParsedQuery,
  registrySearch: RegistrySearch,
  registryUrl: string,
  store: AvailabilityStore,
  { size, from, signal }: { size: number; from: number; signal?: AbortSignal | null },
): Promise<SearchPage | null> {
  if (
    !text ||
    parsed.unsupported ||
    parsed.version ||
    parsed.exact ||
    (nativeSearchUnsupportedUntil.get(registryUrl) ?? 0) > Date.now()
  ) {
    return null
  }

  const skipNativeSearch = (ttlMs: number) => {
    if (nativeSearchUnsupportedUntil.size >= 100) nativeSearchUnsupportedUntil.clear()
    nativeSearchUnsupportedUntil.set(registryUrl, Date.now() + ttlMs)
  }

  async function runNativeQuery(queryText: string) {
    let response: Response
    try {
      response = await registrySearch({ text: queryText, size, from }, signal)
    } catch {
      // Timeouts and network errors would otherwise hold a registry slot on every query.
      if (!signal?.aborted) skipNativeSearch(FAILED_TTL_MS)
      return null
    }
    // The search endpoint is optional: registries may lack it or refuse it even when
    // package reads work (Artifactory needs a separate search permission). Fall back.
    if ([401, 403, 404, 405, 501].includes(response.status)) {
      skipNativeSearch(UNSUPPORTED_TTL_MS)
      return null
    }
    if (response.status >= 500) skipNativeSearch(FAILED_TTL_MS)
    if (!response.ok) return null

    const raw = await response.json().catch(() => null)
    const normalized = parseRegistrySearchResponse(raw)
    if (!normalized) return null

    if (parsed.scope) {
      const prefix = `@${parsed.scope}/`
      const filtered = normalized.matches.filter(({ entry }) =>
        entry.name.toLowerCase().startsWith(prefix),
      )
      const removed = normalized.matches.length - filtered.length
      return {
        matches: filtered,
        total: Math.max(filtered.length, normalized.total - removed),
      }
    }
    return normalized
  }

  let native = await runNativeQuery(text)
  if (
    native &&
    native.matches.length === 0 &&
    from === 0 &&
    parsed.scope &&
    !parsed.terms.length &&
    !parsed.keywords.length &&
    !parsed.maintainer
  ) {
    native = (await runNativeQuery(`@${parsed.scope}/`)) ?? native
  }
  if (!native) return null

  await Promise.all(
    native.matches.map(({ entry }) =>
      entry.version ? store.remember?.(entry).catch(() => {}) : undefined,
    ),
  )

  const results = native.matches.map(({ entry, score }) => toSearchResult(entry, score))
  let total = native.total

  const lowerText = text.toLowerCase()
  if (
    from === 0 &&
    lowerText.length <= 214 &&
    PACKAGE_NAME.test(lowerText) &&
    !results.some(hit => hit.package.name.toLowerCase() === lowerText)
  ) {
    const cached = await store.get(lowerText)
    const exact = cached === undefined ? await store.check(lowerText) : cached
    if (exact) {
      results.unshift(toSearchResult(exact, Number.MAX_SAFE_INTEGER))
      total = Math.max(total + 1, results.length)
      if (results.length > size) results.length = size
    }
  }

  if (from === 0 && results.length === 0) return null

  return { results, total }
}

async function searchBundled(
  text: string,
  store: AvailabilityStore,
  options: { size: number; from: number; continuation?: string },
) {
  const [bundled, discovered] = await Promise.all([
    loadIndex(),
    store.list ? store.list() : Promise.resolve([]),
  ])

  let candidates: SearchIndexEntry[]
  const bundledNames = new Set(bundled.map(entry => entry.name.toLowerCase()))
  if (discovered.length === 0) {
    candidates = bundled
  } else {
    const discoveredByName = new Map(discovered.map(entry => [entry.name.toLowerCase(), entry]))
    candidates = []
    for (const entry of bundled) {
      const live = discoveredByName.get(entry.name.toLowerCase())
      candidates.push(
        live
          ? {
              ...entry,
              version: live.version || entry.version,
              description: live.description || entry.description,
              keywords: live.keywords.length ? live.keywords : entry.keywords,
              maintainers: live.maintainers?.length ? live.maintainers : entry.maintainers,
              modified: live.modified || entry.modified,
              homepage: live.homepage || entry.homepage,
              repository: live.repository || entry.repository,
            }
          : entry,
      )
    }
    for (const entry of discovered) {
      if (!bundledNames.has(entry.name.toLowerCase())) {
        candidates.push(entry)
      }
    }
  }

  const matches: { entry: { name: string }; score: number }[] = rankIndex(candidates, text)
  if (discovered.length > 0) {
    let boosted = false
    for (const match of matches) {
      if (
        !bundledNames.has(match.entry.name.toLowerCase()) &&
        match.score < Number.MAX_SAFE_INTEGER
      ) {
        match.score += DISCOVERED_BOOST
        boosted = true
      }
    }
    if (boosted) {
      matches.sort(
        (a, b) =>
          b.score - a.score ||
          (a.entry.name < b.entry.name ? -1 : a.entry.name > b.entry.name ? 1 : 0),
      )
    }
  }

  const name = text.toLowerCase()
  if (
    name.length <= 214 &&
    PACKAGE_NAME.test(name) &&
    matches[0]?.entry.name.toLowerCase() !== name
  ) {
    matches.unshift({ entry: { name }, score: Number.MAX_SAFE_INTEGER })
  }
  return availablePage(matches, store, {
    ...options,
    maxChecks: MAX_CHECKS,
    concurrency: CONCURRENCY,
  })
}

export async function searchCatalog(
  params: URLSearchParams,
  lookup: Lookup,
  registryUrl: string,
  availabilityDir: string,
  registrySearch?: RegistrySearch,
  signal?: AbortSignal | null,
) {
  const text = params.get('text')?.trim() ?? ''
  const size = Math.max(1, Math.min(Math.floor(Number(params.get('size')) || 20), MAX_SEARCH_SIZE))
  const from = Math.max(0, Math.floor(Number(params.get('from')) || 0))
  const continuation = params.get('continuation') || undefined
  const { snapshot, status } = await loadInventory()
  if (status.state === 'unavailable') {
    throw createError({ statusCode: 503, message: 'Inventory unavailable' })
  }

  let page: SearchPage
  let source: CatalogMetadata['source']
  if (snapshot) {
    page = searchIndex(snapshot.entries, text, { size, from })
    source = 'inventory'
  } else {
    const store = getStore(registryUrl, availabilityDir, lookup)
    // Registry hits join the discovered packages, so one ranking and the
    // availability checks cover them together with the bundled index.
    const nativePage =
      !continuation && registrySearch
        ? await searchRegistry(text, parseSearchQuery(text), registrySearch, registryUrl, store, {
            size: Math.min(
              Math.max(from + size, MIN_REGISTRY_SEARCH_SIZE),
              MAX_REGISTRY_SEARCH_SIZE,
            ),
            from: 0,
            signal,
          }).catch(() => null)
        : null
    page = await searchBundled(text, store, { size, from, continuation })
    source = nativePage ? 'registry' : 'bundled'
  }

  const catalog: CatalogMetadata = {
    inventory: status,
    source,
    continuation: page.continuation,
    suggestions: [],
  }
  const name = text.toLowerCase().replace(/^[@~]/, '')
  if (/^[\w.-]+$/.test(name)) {
    const org =
      snapshot?.scopes.has(name) ??
      page.results.some(hit => hit.package.name.toLowerCase().startsWith(`@${name}/`))
    // The bundled index filters candidates before live metadata is available.
    const user = snapshot?.maintainers.has(name)
    if (org && !text.startsWith('~')) catalog.suggestions.push({ type: 'org', name, exists: true })
    else if (user && !text.startsWith('@'))
      catalog.suggestions.push({ type: 'user', name, exists: true })
  }
  return { objects: page.results, total: page.total, time: new Date().toISOString(), catalog }
}
