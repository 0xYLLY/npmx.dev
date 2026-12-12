import type { Packument } from '#shared/types/npm-registry'
import type { AvailabilityStore } from '../availability'
import type { CatalogMetadata, InventoryStatus, SearchIndexEntry } from '../search'
import { readFile, stat } from 'node:fs/promises'
import * as v from 'valibot'
import { availablePage } from '../availability'
import {
  inventorySchema,
  PACKAGE_NAME,
  packumentToSearchIndexEntry,
  rankIndex,
  searchIndex,
} from '../search'
import { createAvailabilityStore } from './availability-store'

type Lookup = (name: string) => Promise<Packument>
const CONCURRENCY = 8
const MAX_CHECKS = 60
const MAX_SEARCH_SIZE = 250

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

let availability: { registryUrl: string; dir: string; store: AvailabilityStore } | undefined
function getStore(registryUrl: string, dir: string, lookup: Lookup) {
  if (availability?.registryUrl !== registryUrl || availability.dir !== dir) {
    const store = createAvailabilityStore({
      registryUrl,
      dir: dir || './.cache/availability',
      ttlMs: 24 * 60 * 60 * 1000,
      lookup: name => checkPackage(lookup, name),
    })
    availability = { registryUrl, dir, store }
  }
  return availability.store
}

async function searchBundled(
  text: string,
  store: AvailabilityStore,
  options: { size: number; from: number; continuation?: string },
) {
  const matches: { entry: { name: string }; score: number }[] = rankIndex(await loadIndex(), text)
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
) {
  const text = params.get('text')?.trim() ?? ''
  const size = Math.max(1, Math.min(Math.floor(Number(params.get('size')) || 20), MAX_SEARCH_SIZE))
  const from = Math.max(0, Math.floor(Number(params.get('from')) || 0))
  const continuation = params.get('continuation') || undefined
  const { snapshot, status } = await loadInventory()
  if (status.state === 'unavailable') {
    throw createError({ statusCode: 503, message: 'Inventory unavailable' })
  }

  const page = snapshot
    ? searchIndex(snapshot.entries, text, { size, from })
    : await searchBundled(text, getStore(registryUrl, availabilityDir, lookup), {
        size,
        from,
        continuation,
      })

  const catalog: CatalogMetadata = {
    inventory: status,
    continuation: page.continuation,
    suggestions: [],
  }
  const name = text.toLowerCase().replace(/^[@~]/, '')
  if (/^[\w.-]+$/.test(name)) {
    const org =
      snapshot?.scopes.has(name) ??
      page.results.some(hit => hit.package.name.toLowerCase().startsWith(`@${name}/`))
    const user =
      snapshot?.maintainers.has(name) ??
      page.results.some(hit =>
        hit.package.maintainers?.some(person => person.name?.toLowerCase() === name),
      )
    if (org && !text.startsWith('~')) catalog.suggestions.push({ type: 'org', name, exists: true })
    else if (user && !text.startsWith('@'))
      catalog.suggestions.push({ type: 'user', name, exists: true })
  }
  return { objects: page.results, total: page.total, time: new Date().toISOString(), catalog }
}
