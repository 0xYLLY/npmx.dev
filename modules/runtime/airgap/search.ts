import type { NpmSearchResult, Packument } from '#shared/types/npm-registry'
import * as v from 'valibot'

/**
 * Search an authoritative registry inventory or the bundled public index.
 */

export const PACKAGE_NAME = /^(?:@[a-z0-9][\w.-]*\/)?[a-z0-9][\w.-]*$/i
const timestamp = v.pipe(
  v.string(),
  v.isoTimestamp(),
  v.check(value => Number.isFinite(Date.parse(value))),
)
const release = v.pipe(v.string(), v.nonEmpty(), v.maxLength(256), v.regex(/^[\w.+-]+$/))
const terms = v.array(v.pipe(v.string(), v.nonEmpty()))

export const inventorySchema = v.object({
  schemaVersion: v.literal(1),
  updatedAt: timestamp,
  packages: v.pipe(
    v.array(
      v.object({
        name: v.pipe(v.string(), v.maxLength(214), v.regex(PACKAGE_NAME)),
        version: release,
        versions: v.optional(v.array(release)),
        modified: v.optional(timestamp),
        description: v.optional(v.string(), ''),
        keywords: v.optional(terms, []),
        maintainers: v.optional(terms, []),
      }),
    ),
    v.check(
      packages => new Set(packages.map(pkg => pkg.name.toLowerCase())).size === packages.length,
    ),
  ),
})

export interface InventoryStatus {
  state: 'disabled' | 'ready' | 'stale' | 'unavailable'
  count: number
  updatedAt: string | null
}

export interface CatalogMetadata {
  inventory: InventoryStatus
  source?: 'inventory' | 'registry' | 'bundled'
  continuation?: string
  suggestions: { type: 'org' | 'user'; name: string; exists: boolean }[]
}

/** One package in the bundled search index or registry inventory. */
export interface SearchIndexEntry {
  name: string
  version: string
  versions?: string[]
  maintainers?: string[]
  description: string
  keywords: string[]
  /** ISO 8601 date of the last publish. */
  modified?: string
  homepage?: string
  repository?: string
  weeklyDownloads?: number
}

/** Subset of an Algolia npm-search record used to build the index. */
export interface AlgoliaPackageRecord {
  name: string
  version: string
  description: string | null
  modified: number
  homepage: string | null
  repository: { url?: string } | null
  downloadsLast30Days: number
  keywords: string[] | null
}

const MAX_DESCRIPTION_LENGTH = 300
const MAX_KEYWORDS = 20

export function toSearchIndexEntry(record: AlgoliaPackageRecord): SearchIndexEntry {
  return {
    name: record.name,
    version: record.version,
    description: (record.description ?? '').slice(0, MAX_DESCRIPTION_LENGTH),
    keywords: (record.keywords ?? []).slice(0, MAX_KEYWORDS),
    modified: new Date(record.modified).toISOString(),
    homepage: record.homepage || undefined,
    repository: record.repository?.url || undefined,
    weeklyDownloads: Math.round(record.downloadsLast30Days / 4.3),
  }
}

/** Builds an index entry for a package found in the registry but not in the index. */
export function packumentToSearchIndexEntry(packument: Packument): SearchIndexEntry {
  const version = packument['dist-tags']?.latest ?? ''
  const manifest = packument.versions[version]
  const repository = packument.repository
  return {
    name: packument.name,
    version,
    description: ((packument.description ?? manifest?.description) || '').slice(
      0,
      MAX_DESCRIPTION_LENGTH,
    ),
    keywords: (manifest?.keywords ?? packument.keywords ?? []).slice(0, MAX_KEYWORDS),
    modified:
      packument.time?.[version] ??
      packument.time?.modified ??
      (packument as { modified?: string }).modified ??
      '',
    homepage: packument.homepage,
    repository: typeof repository === 'string' ? repository : repository?.url,
    maintainers: (packument.maintainers ?? manifest?.maintainers ?? []).flatMap(
      person => person.name || (person as { username?: string }).username || [],
    ),
  }
}

export function toSearchResult(entry: SearchIndexEntry, searchScore: number): NpmSearchResult {
  return {
    package: {
      name: entry.name,
      version: entry.version,
      description: entry.description,
      keywords: entry.keywords,
      date: entry.modified ?? '',
      links: { homepage: entry.homepage, repository: entry.repository },
      maintainers: entry.maintainers?.map(name => ({ name })) ?? [],
    },
    searchScore,
    updated: entry.modified,
  }
}

export interface ParsedQuery {
  terms: string[]
  keywords: string[]
  maintainer?: string
  scope?: string
  version?: string
  exact?: string
  unsupported: boolean
}

export function parseSearchQuery(text: string): ParsedQuery {
  const parsed: ParsedQuery = { terms: [], keywords: [], unsupported: false }
  for (const token of text.toLowerCase().split(/\s+/).filter(Boolean)) {
    const colon = token.indexOf(':')
    const qualifier = colon > 0 ? token.slice(0, colon) : ''
    const value = token.slice(colon + 1)
    if (qualifier === 'keywords') parsed.keywords.push(...value.split(',').filter(Boolean))
    else if (qualifier === 'maintainer') parsed.maintainer = value
    else if (qualifier === 'scope') parsed.scope = value.replace(/^@/, '')
    else if (qualifier === 'version') parsed.version = value
    else if (qualifier) parsed.unsupported = true
    else if (token.startsWith('~')) parsed.maintainer = token.slice(1)
    else if (token.lastIndexOf('@') > 0) {
      const at = token.lastIndexOf('@')
      parsed.exact = token.slice(0, at)
      parsed.version = token.slice(at + 1)
    } else parsed.terms.push(token)
  }
  return parsed
}

/** Text relevance of an entry, or 0 when a term doesn't match anywhere. */
function relevance(entry: SearchIndexEntry, query: ParsedQuery, fullText: string): number {
  const name = entry.name.toLowerCase()
  const bareName = name.startsWith('@') ? name.slice(name.indexOf('/') + 1) : name
  if (query.exact && query.exact !== name) return 0
  if (query.scope && !name.startsWith(`@${query.scope}/`)) return 0
  if (query.maintainer && !entry.maintainers?.some(user => user.toLowerCase() === query.maintainer))
    return 0
  if (
    query.version &&
    entry.version.toLowerCase() !== query.version &&
    !entry.versions?.some(version => version.toLowerCase() === query.version)
  )
    return 0
  const keywords = entry.keywords.map(keyword => keyword.toLowerCase())
  if (query.keywords.some(keyword => !keywords.includes(keyword))) return 0

  let score = 0
  if (fullText) {
    if (name === fullText) score += 1000
    else if (bareName === fullText) score += 1000
    else if (name.startsWith(fullText) || bareName.startsWith(fullText)) score += 200
    else if (name.includes(fullText)) score += 100
  }

  const description = entry.description.toLowerCase()
  for (const term of query.terms) {
    let termScore = 0
    if (name.includes(term)) termScore += 50
    if (keywords.some(keyword => keyword.includes(term))) termScore += 30
    if (description.includes(term)) termScore += 10
    if (termScore === 0) return 0
    score += termScore
  }
  // A keywords-only query matches every entry that has those keywords.
  return query.terms.length ? score : score + 1
}

export interface SearchPage {
  results: NpmSearchResult[]
  total: number
  continuation?: string
}

/** An index entry that matches a query, with its ranking score. */
export interface SearchMatch {
  entry: SearchIndexEntry
  score: number
}

/**
 * Ranks entries by text relevance weighted by popularity, the way npm search
 * favors widely used packages for the same match quality. Best match first.
 */
export function rankIndex(entries: readonly SearchIndexEntry[], text: string): SearchMatch[] {
  const query = parseSearchQuery(text)
  if (
    query.unsupported ||
    !(
      query.terms.length ||
      query.keywords.length ||
      query.scope ||
      query.maintainer ||
      query.version ||
      query.exact
    )
  )
    return []

  const fullText = query.terms.join(' ')
  const matches: SearchMatch[] = []
  for (const entry of entries) {
    const score = relevance(entry, query, fullText)
    if (score > 0) {
      const exact = entry.name.toLowerCase() === fullText
      matches.push({
        entry,
        score: exact
          ? Number.MAX_SAFE_INTEGER
          : score * (1 + Math.log10((entry.weeklyDownloads ?? 0) + 1) / 4),
      })
    }
  }
  return matches.sort(
    (a, b) =>
      b.score - a.score || (a.entry.name < b.entry.name ? -1 : a.entry.name > b.entry.name ? 1 : 0),
  )
}

/** One page of the ranked matches for a query. */
export function searchIndex(
  entries: readonly SearchIndexEntry[],
  text: string,
  options: { from: number; size: number },
): SearchPage {
  const matches = rankIndex(entries, text)
  return {
    results: matches
      .slice(options.from, options.from + options.size)
      .map(({ entry, score }) => toSearchResult(entry, score)),
    total: matches.length,
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function safeHttpUrl(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  const parsed = URL.parse(trimmed)
  if (!parsed || !['http:', 'https:'].includes(parsed.protocol)) return undefined
  if (parsed.username || parsed.password) return undefined
  return trimmed
}

function extractPersonName(person: unknown): string | undefined {
  if (!isPlainRecord(person)) return undefined
  if (typeof person.name === 'string' && person.name.trim()) return person.name.trim()
  if (typeof person.username === 'string' && person.username.trim()) return person.username.trim()
  return undefined
}

function validDateString(value: unknown): string {
  if (typeof value !== 'string') return ''
  const trimmed = value.trim()
  return trimmed && Number.isFinite(Date.parse(trimmed)) ? trimmed : ''
}

/** Validates and normalizes an untrusted private-registry `/-/v1/search` JSON response. */
export function parseRegistrySearchResponse(
  raw: unknown,
): { matches: SearchMatch[]; total: number } | null {
  if (!isPlainRecord(raw) || !Array.isArray(raw.objects)) return null

  const matches: SearchMatch[] = []
  for (const item of raw.objects) {
    if (!isPlainRecord(item) || !isPlainRecord(item.package)) continue
    const pkg = item.package
    if (typeof pkg.name !== 'string' || pkg.name.length > 214 || !PACKAGE_NAME.test(pkg.name)) {
      continue
    }

    const version =
      typeof pkg.version === 'string' && pkg.version.length <= 256 ? pkg.version.trim() : ''
    const description =
      typeof pkg.description === 'string' ? pkg.description.slice(0, MAX_DESCRIPTION_LENGTH) : ''
    const keywords = Array.isArray(pkg.keywords)
      ? pkg.keywords
          .filter((kw): kw is string => typeof kw === 'string' && kw.length > 0)
          .slice(0, MAX_KEYWORDS)
      : []
    const modified = validDateString(pkg.date) || validDateString(item.updated)
    const links = isPlainRecord(pkg.links) ? pkg.links : null
    const homepage = links ? safeHttpUrl(links.homepage) : undefined
    const repository = links ? safeHttpUrl(links.repository) : undefined

    const maintainerNames = new Set<string>()
    if (Array.isArray(pkg.maintainers)) {
      for (const person of pkg.maintainers) {
        const name = extractPersonName(person)
        if (name) maintainerNames.add(name)
      }
    }
    if (maintainerNames.size === 0) {
      const publisherName = extractPersonName(pkg.publisher)
      if (publisherName) maintainerNames.add(publisherName)
    }

    const entry: SearchIndexEntry = {
      name: pkg.name,
      version,
      description,
      keywords,
      modified,
      ...(homepage ? { homepage } : {}),
      ...(repository ? { repository } : {}),
      ...(maintainerNames.size ? { maintainers: Array.from(maintainerNames) } : {}),
    }

    let score = 0
    if (typeof item.searchScore === 'number' && Number.isFinite(item.searchScore)) {
      score = item.searchScore
    } else if (
      isPlainRecord(item.score) &&
      typeof item.score.final === 'number' &&
      Number.isFinite(item.score.final)
    ) {
      score = item.score.final
    }

    matches.push({ entry, score })
  }

  const total =
    typeof raw.total === 'number' && Number.isSafeInteger(raw.total) && raw.total >= matches.length
      ? raw.total
      : matches.length

  return { matches, total }
}
