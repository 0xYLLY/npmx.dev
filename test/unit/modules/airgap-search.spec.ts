import { describe, expect, it } from 'vite-plus/test'
import type { Packument } from '#shared/types/npm-registry'
import {
  packumentToSearchIndexEntry,
  searchIndex,
  toSearchIndexEntry,
  type SearchIndexEntry,
} from '../../../modules/runtime/airgap/search'

function entry(name: string, weeklyDownloads: number, extra: Partial<SearchIndexEntry> = {}) {
  return {
    name,
    version: '1.0.0',
    description: '',
    keywords: [],
    modified: '2026-01-01T00:00:00.000Z',
    weeklyDownloads,
    ...extra,
  } satisfies SearchIndexEntry
}

const entries: SearchIndexEntry[] = [
  entry('react', 50_000_000, { description: 'React is a JavaScript library', keywords: ['ui'] }),
  entry('react-dom', 45_000_000, { keywords: ['react', 'dom'] }),
  entry('preact', 3_000_000, { description: 'Fast 3kb React alternative' }),
  entry('lodash', 60_000_000, { description: 'Lodash modular utilities', keywords: ['util'] }),
  entry('tiny-react-thing', 10, { description: 'A react helper' }),
]

const names = (text: string) =>
  searchIndex(entries, text, { from: 0, size: 10 }).results.map(result => result.package.name)

describe('searchIndex', () => {
  it('puts the exact name first, then name matches ranked by popularity', () => {
    expect(names('react')).toEqual(['react', 'react-dom', 'preact', 'tiny-react-thing'])
  })

  it('requires every term to match', () => {
    expect(names('react dom')).toEqual(['react-dom'])
    expect(names('react nonexistent')).toEqual([])
  })

  it('filters by the keywords qualifier', () => {
    expect(names('keywords:util')).toEqual(['lodash'])
    expect(names('react keywords:dom')).toEqual(['react-dom'])
  })

  it('returns nothing for qualifiers the index cannot answer', () => {
    expect(names('maintainer:someone')).toEqual([])
  })

  it('paginates and reports the total', () => {
    const page = searchIndex(entries, 'react', { from: 1, size: 2 })
    expect(page.total).toBe(4)
    expect(page.results.map(result => result.package.name)).toEqual(['react-dom', 'preact'])
  })
})

describe('toSearchIndexEntry', () => {
  it('converts an Algolia record, estimating weekly downloads', () => {
    expect(
      toSearchIndexEntry({
        name: 'demo',
        version: '2.0.0',
        description: null,
        modified: Date.UTC(2026, 0, 1),
        homepage: null,
        repository: { url: 'https://example.com/demo' },
        downloadsLast30Days: 430,
        keywords: null,
      }),
    ).toEqual({
      name: 'demo',
      version: '2.0.0',
      description: '',
      keywords: [],
      modified: '2026-01-01T00:00:00.000Z',
      homepage: undefined,
      repository: 'https://example.com/demo',
      weeklyDownloads: 100,
    })
  })
})

describe('packumentToSearchIndexEntry', () => {
  it('describes the latest version of a registry package', () => {
    const packument = {
      'name': '@corp/internal',
      'description': 'Internal helpers',
      'dist-tags': { latest: '1.2.0' },
      'time': { '1.2.0': '2026-02-02T00:00:00.000Z' },
      'repository': { type: 'git', url: 'https://git.example.com/internal' },
      'versions': { '1.2.0': { keywords: ['internal'] } },
    } as unknown as Packument

    expect(packumentToSearchIndexEntry(packument)).toMatchObject({
      name: '@corp/internal',
      version: '1.2.0',
      description: 'Internal helpers',
      keywords: ['internal'],
      modified: '2026-02-02T00:00:00.000Z',
      repository: 'https://git.example.com/internal',
      maintainers: [],
    })
  })
})
