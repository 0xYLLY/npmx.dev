import type { NpmSearchResult, Packument } from '#shared/types/npm-registry'

/**
 * Package search for air-gapped builds, over an index of popular packages
 * bundled at build time.
 */

/** One package in the bundled search index. */
export interface SearchIndexEntry {
  name: string
  version: string
  description: string
  keywords: string[]
  /** ISO 8601 date of the last publish. */
  modified: string
  homepage?: string
  repository?: string
  weeklyDownloads: number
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
    description: (packument.description ?? '').slice(0, MAX_DESCRIPTION_LENGTH),
    keywords: (manifest?.keywords ?? packument.keywords ?? []).slice(0, MAX_KEYWORDS),
    modified: packument.time?.[version] ?? packument.time?.modified ?? '',
    homepage: packument.homepage,
    repository: typeof repository === 'string' ? repository : repository?.url,
    weeklyDownloads: 0,
  }
}

export function toSearchResult(entry: SearchIndexEntry, searchScore: number): NpmSearchResult {
  return {
    package: {
      name: entry.name,
      version: entry.version,
      description: entry.description,
      keywords: entry.keywords,
      date: entry.modified,
      links: { homepage: entry.homepage, repository: entry.repository },
      maintainers: [],
    },
    searchScore,
    downloads: { weekly: entry.weeklyDownloads },
    updated: entry.modified,
  }
}

interface ParsedQuery {
  terms: string[]
  keywords: string[]
  /** Qualifiers the index can't answer, such as `maintainer:`. */
  unsupported: boolean
}

function parseQuery(text: string): ParsedQuery {
  const parsed: ParsedQuery = { terms: [], keywords: [], unsupported: false }
  for (const token of text.toLowerCase().split(/\s+/).filter(Boolean)) {
    const colon = token.indexOf(':')
    const qualifier = colon > 0 ? token.slice(0, colon) : ''
    const value = token.slice(colon + 1)
    if (qualifier === 'keywords') parsed.keywords.push(...value.split(',').filter(Boolean))
    else if (qualifier) parsed.unsupported = true
    else parsed.terms.push(token)
  }
  return parsed
}

/** Text relevance of an entry, or 0 when a term doesn't match anywhere. */
function relevance(entry: SearchIndexEntry, query: ParsedQuery, fullText: string): number {
  const name = entry.name.toLowerCase()
  const keywords = entry.keywords.map(keyword => keyword.toLowerCase())
  if (query.keywords.some(keyword => !keywords.includes(keyword))) return 0

  let score = 0
  if (fullText) {
    if (name === fullText) score += 1000
    else if (name.startsWith(fullText)) score += 200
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
  const query = parseQuery(text)
  if (query.unsupported || (!query.terms.length && !query.keywords.length)) return []

  const fullText = query.terms.join(' ')
  const matches: SearchMatch[] = []
  for (const entry of entries) {
    const score = relevance(entry, query, fullText)
    if (score > 0) {
      matches.push({ entry, score: score * (1 + Math.log10(entry.weeklyDownloads + 1) / 4) })
    }
  }
  return matches.sort((a, b) => b.score - a.score)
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
