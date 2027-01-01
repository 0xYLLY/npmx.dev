import { describe, expect, it } from 'vite-plus/test'
import type { Packument } from '#shared/types/npm-registry'
import {
  packumentToSearchIndexEntry,
  parseRegistrySearchResponse,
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

  it('ranks scoped bare-name matches below exact unscoped names and above general substrings', () => {
    const scopedEntries = [
      entry('widget-helper', 10_000_000),
      entry('@corp/widget', 0),
      entry('widget', 10),
    ]
    expect(
      searchIndex(scopedEntries, 'widget', { from: 0, size: 10 }).results.map(r => r.package.name),
    ).toEqual(['widget', '@corp/widget', 'widget-helper'])
  })
})

describe('parseRegistrySearchResponse', () => {
  it('normalizes Artifactory/npm payloads, filters invalid names, and strips unsafe links or emails', () => {
    const parsed = parseRegistrySearchResponse({
      total: 25,
      objects: [
        {
          package: {
            name: '@corp/widget',
            version: '1.2.3',
            description: 'Internal widget',
            keywords: ['ui', '', 123],
            date: '2026-03-01T00:00:00.000Z',
            links: {
              homepage: 'https://user:secret@example.com/bad',
              repository: 'javascript:alert(1)',
            },
            maintainers: [
              { username: 'alice', email: 'alice@corp.internal' },
              { name: 'bob', email: 'bob@corp.internal' },
            ],
            publisher: { username: 'ignored' },
          },
          score: { final: 0.9 },
        },
        {
          package: {
            name: 'plain-pkg',
            version: '0.1.0',
            links: {
              homepage: 'https://docs.example.com/plain',
            },
            publisher: { username: 'ci-bot', email: 'ci@corp.internal' },
          },
          searchScore: 42,
        },
        {
          package: {
            name: '../invalid',
            version: '1.0.0',
          },
        },
      ],
    })

    expect(parsed).toEqual({
      total: 25,
      matches: [
        {
          score: 0.9,
          entry: {
            name: '@corp/widget',
            version: '1.2.3',
            description: 'Internal widget',
            keywords: ['ui'],
            modified: '2026-03-01T00:00:00.000Z',
            maintainers: ['alice', 'bob'],
          },
        },
        {
          score: 42,
          entry: {
            name: 'plain-pkg',
            version: '0.1.0',
            description: '',
            keywords: [],
            modified: '',
            homepage: 'https://docs.example.com/plain',
            maintainers: ['ci-bot'],
          },
        },
      ],
    })
  })

  it('returns null for malformed responses', () => {
    expect(parseRegistrySearchResponse(null)).toBeNull()
    expect(parseRegistrySearchResponse([])).toBeNull()
    expect(parseRegistrySearchResponse({})).toBeNull()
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
