import type { SearchIndexEntry, SearchMatch, SearchPage } from './search'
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
  /** Asks the registry and remembers the answer. `undefined` when the registry can't be reached. */
  check(name: string): Promise<Availability | undefined>
}

/** A remembered answer, as stored. */
export interface AvailabilityRecord {
  checkedAt: number
  entry: Availability
}

export function isFresh(record: AvailabilityRecord, now: number, ttlMs: number): boolean {
  return now - record.checkedAt < ttlMs
}

export interface AvailablePageOptions {
  from: number
  size: number
  /** Most packages to ask the registry about for one page. */
  maxChecks: number
  /** How many packages are looked up at the same time. */
  concurrency: number
}

/**
 * Builds one page of results from ranked matches, leaving out packages the
 * registry doesn't have. Version, description, and dates come from the registry.
 *
 * Packages that couldn't be checked, because the registry is unreachable or
 * `maxChecks` ran out, are listed with their index data. `total` counts the
 * matches not yet known to be missing, so it shrinks as more are checked.
 */
export async function availablePage(
  matches: readonly SearchMatch[],
  store: AvailabilityStore,
  { from, size, maxChecks, concurrency }: AvailablePageOptions,
): Promise<SearchPage> {
  const available: SearchMatch[] = []
  let missing = 0
  let checksLeft = maxChecks

  for (let index = 0; index < matches.length && available.length < from + size;) {
    const batch = matches.slice(index, index + concurrency)
    index += batch.length

    const answers = await Promise.all(
      batch.map(async ({ entry }) => {
        const known = await store.get(entry.name)
        if (known !== undefined || checksLeft <= 0) return known
        checksLeft -= 1
        return store.check(entry.name)
      }),
    )

    for (const [position, answer] of answers.entries()) {
      const match = batch[position]!
      if (answer === null) missing += 1
      else if (answer === undefined) available.push(match)
      else {
        const entry = { ...answer, weeklyDownloads: match.entry.weeklyDownloads }
        available.push({ entry, score: match.score })
      }
    }
  }

  return {
    results: available
      .slice(from, from + size)
      .map(({ entry, score }) => toSearchResult(entry, score)),
    total: matches.length - missing,
  }
}
