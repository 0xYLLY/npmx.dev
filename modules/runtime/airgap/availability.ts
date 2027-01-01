import type { SearchIndexEntry, SearchPage } from './search'
import { toSearchResult } from './search'

/**
 * Which indexed packages the registry actually has.
 *
 * The search index is built from public npm data, while a private registry may
 * hold only some of those packages. Search asks the registry about the packages
 * it is about to show and remembers the answers.
 */

/** The registry's own data for a package, or `null` when it doesn't have the package. */
export type Availability = SearchIndexEntry | null

export interface AvailabilityStore {
  /** The remembered answer, or `undefined` when there is none or it has expired. */
  get(name: string): Promise<Availability | undefined>
  /** Registry failures propagate and must never become negative cache entries. */
  check(name: string): Promise<Availability | undefined>
  /** Persist a confirmed package discovered outside availability checks. */
  remember?(entry: SearchIndexEntry): Promise<void>
  /** List confirmed non-expired packages known to this store. */
  list?(): Promise<SearchIndexEntry[]>
}

/** A remembered answer, as stored. */
export interface AvailabilityRecord {
  checkedAt: number
  entry: Availability
}

export function isFresh(record: AvailabilityRecord, now: number, ttlMs: number): boolean {
  return record.checkedAt <= now && now - record.checkedAt < ttlMs
}

export interface AvailablePageOptions {
  from: number
  size: number
  /** Most packages to ask the registry about for one page. */
  maxChecks: number
  /** How many packages are looked up at the same time. */
  concurrency: number
  continuation?: string
}

/**
 * A cursor counts both ranked candidates examined and confirmed packages.
 * This lets a sparse search advance even across a page with zero hits, while
 * keeping npm's `from` offset relative to confirmed packages only.
 */
export async function availablePage(
  matches: readonly { entry: { name: string }; score: number }[],
  store: AvailabilityStore,
  { from, size, maxChecks, concurrency, continuation }: AvailablePageOptions,
): Promise<SearchPage> {
  const results: SearchPage['results'] = []
  const [start = 0, confirmed = 0] = continuation?.split('.').map(Number) ?? []
  let index = 0
  let total = 0
  if (
    Number.isSafeInteger(start) &&
    Number.isSafeInteger(confirmed) &&
    confirmed >= 0 &&
    confirmed <= start &&
    start <= matches.length
  ) {
    index = start
    total = confirmed
  }
  // Bound disk reads too, even if a very large warm cache contains only misses.
  const end = Math.min(matches.length, index + maxChecks * 10)
  let checksLeft = maxChecks

  scan: while (index < end && results.length < size) {
    const width = index === 0 ? Math.min(concurrency, from + size) : concurrency
    const batch = matches.slice(index, Math.min(index + width, end))
    const known = await Promise.all(batch.map(({ entry }) => store.get(entry.name)))
    // Allocate checks in rank order, independent of disk read completion order.
    const answers = await Promise.all(
      batch.map(({ entry }, position) => {
        if (known[position] !== undefined || checksLeft <= 0) return known[position]
        checksLeft--
        return store.check(entry.name)
      }),
    )

    for (const [position, answer] of answers.entries()) {
      if (answer === undefined) break scan
      index++
      if (answer === null) continue
      total++
      if (total > from) {
        results.push(toSearchResult(answer, batch[position]!.score))
        if (results.length >= size) break scan
      }
    }
  }

  return {
    results,
    total,
    continuation: index < matches.length ? `${index}.${total}` : undefined,
  }
}
