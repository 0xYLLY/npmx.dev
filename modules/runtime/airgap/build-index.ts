import * as v from 'valibot'
import type { SearchIndexEntry } from './search'

// Only search hints belong in an image. The live registry or mounted inventory
// supplies authoritative versions and availability at runtime.
const entry = v.object({
  name: v.pipe(v.string(), v.nonEmpty()),
  version: v.optional(v.string(), ''),
  description: v.optional(v.string(), ''),
  keywords: v.optional(v.array(v.string()), []),
  modified: v.optional(v.string(), ''),
  homepage: v.optional(v.string()),
  repository: v.optional(v.string()),
  weeklyDownloads: v.optional(v.pipe(v.number(), v.minValue(0)), 0),
})

export function publicNameIndex(names: readonly string[]): SearchIndexEntry[] {
  return names.map(name => v.parse(entry, { name }))
}

export function parseBuildIndex(json: string): SearchIndexEntry[] {
  return v.parse(v.array(entry), JSON.parse(json))
}
