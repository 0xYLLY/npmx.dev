import type { Packument } from '#shared/types/npm-registry'
import { mkdtemp, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test'
import {
  getInventoryStatus,
  rememberPackument,
  searchCatalog,
  type RegistrySearch,
} from '../../../modules/runtime/airgap/server/catalog'

const updatedAt = '2026-01-01T00:00:00.000Z'
const index = Array.from({ length: 80 }, (_, i) => ({
  name: `demo-${String(i).padStart(2, '0')}`,
  description: 'Public description',
  weeklyDownloads: 1000,
  version: '3.0.0',
  modified: updatedAt,
  keywords: ['common'],
}))

let dir: string
let config: { airgapInventoryPath: string }
const loadIndex = vi.fn(async () => index)
const lookup = vi.fn<(name: string) => Promise<Packument>>()

function found(name: string) {
  return {
    'name': name,
    'dist-tags': { latest: '1.0.0' },
    'versions': { '1.0.0': {} },
    'description': 'Registry description',
  } as unknown as Packument
}

const search = (
  text: string,
  params: Record<string, string> = {},
  registrySearch?: RegistrySearch,
  registryUrl = 'https://registry.example',
) =>
  searchCatalog(new URLSearchParams({ text, ...params }), lookup, registryUrl, dir, registrySearch)

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'npmx-catalog-'))
  config = { airgapInventoryPath: '' }
  lookup.mockReset().mockRejectedValue({ statusCode: 404 })
  loadIndex.mockClear()
  vi.stubGlobal('useRuntimeConfig', () => config)
  vi.stubGlobal('useStorage', () => ({ getItem: loadIndex }))
  vi.stubGlobal('createError', (options: { statusCode: number; message: string }) =>
    Object.assign(new Error(options.message), options),
  )
})

afterEach(async () => {
  vi.unstubAllGlobals()
  await rm(dir, { recursive: true, force: true })
})

describe('bundled catalog', () => {
  it('does not suggest a maintainer filter from a single live result', async () => {
    lookup.mockResolvedValueOnce({ ...found('owner'), maintainers: [{ name: 'owner' }] })
    const page = await search('owner')
    expect(page.objects[0]?.package.maintainers).toEqual([{ name: 'owner' }])
    expect(page.catalog.suggestions).toEqual([])
  })

  it('continues from a cold empty page and reuses confirmed answers on a warm search', async () => {
    lookup.mockImplementation(async name => {
      if (name === 'demo-79') return found(name)
      throw { statusCode: 404 }
    })
    const first = await search('demo')
    expect(first).toMatchObject({
      total: 0,
      objects: [],
      catalog: { inventory: { state: 'disabled' } },
    })
    expect(lookup).toHaveBeenCalledTimes(60)
    const continuation = first.catalog.continuation!
    expect(continuation).toBeTruthy()
    const second = await search('demo', { continuation })
    expect(second.objects).toMatchObject([
      { package: { name: 'demo-79', version: '1.0.0', description: 'Registry description' } },
    ])
    expect(second.total).toBe(1)
    expect(second.catalog.continuation).toBeUndefined()
    const warm = await search('demo')
    expect(warm.objects).toEqual(second.objects)
    expect(lookup).toHaveBeenCalledTimes(81)
  })

  it('places an unindexed exact hit before applying stable confirmed offsets', async () => {
    lookup.mockImplementation(async name => found(name))
    const first = await search('DEMO', { size: '2' })
    expect(first.objects.map(o => o.package.name)).toEqual(['demo', 'demo-00'])
    const next = await search('demo', {
      from: '2',
      size: '2',
      continuation: first.catalog.continuation!,
    })
    expect(next.objects.map(o => o.package.name)).toEqual(['demo-01', 'demo-02'])
    expect((await search('demo', { from: '2', size: '2' })).objects).toEqual(next.objects)
    expect((await search('demo-03', { size: '1' })).objects.map(o => o.package.name)).toEqual([
      'demo-03',
    ])
  })

  it('distinguishes an exact miss from a registry failure', async () => {
    expect(await search('@example/absent')).toMatchObject({ total: 0, objects: [] })
    expect(await search('@example/absent')).toMatchObject({ total: 0, objects: [] })
    expect(lookup).toHaveBeenCalledTimes(1)
  })

  it.each([401, 403, 429, 500, 502, 503])(
    'propagates %i without caching a miss',
    async statusCode => {
      lookup.mockRejectedValueOnce({ statusCode }).mockResolvedValueOnce(found('x'))
      await expect(search('x')).rejects.toMatchObject({
        statusCode,
        message: 'Registry search failed',
      })
      expect((await search('x')).total).toBe(1)
    },
  )

  it('limits aggregate registry concurrency across distinct searches', async () => {
    let active = 0
    let peak = 0
    lookup.mockImplementation(async name => {
      peak = Math.max(peak, ++active)
      await new Promise(resolve => setTimeout(resolve, 5))
      active--
      return found(name)
    })
    await Promise.all(Array.from({ length: 24 }, (_, i) => search(`private-${i}`)))
    expect(peak).toBeLessThanOrEqual(8)
    expect(lookup).toHaveBeenCalledTimes(24)
  })
})

describe('registry inventory', () => {
  const snapshot = {
    schemaVersion: 1,
    updatedAt,
    packages: [
      {
        name: '@example/widget',
        version: '2.0.0',
        versions: ['1.0.0', '2.0.0'],
        modified: updatedAt,
        description: 'Private tools',
        keywords: ['ui'],
        maintainers: ['owner'],
      },
      { name: 'widget', version: '1.0.0' },
    ],
  }

  beforeEach(() => {
    config.airgapInventoryPath = join(dir, 'inventory.json')
  })

  it('searches only the snapshot, including scopes, maintainers, keywords, versions and suggestions', async () => {
    await writeFile(config.airgapInventoryPath, JSON.stringify(snapshot))
    expect(await getInventoryStatus()).toEqual({ state: 'ready', count: 2, updatedAt })
    for (const query of [
      '@example',
      'scope:example',
      'maintainer:OWNER',
      '~owner',
      'keywords:ui',
      '@example/widget@1.0.0',
      'private version:2.0.0',
    ]) {
      expect((await search(query)).objects).toMatchObject([
        {
          package: {
            name: '@example/widget',
            version: '2.0.0',
            date: updatedAt,
            maintainers: [{ name: 'owner' }],
          },
        },
      ])
    }
    expect((await search('owner')).catalog.suggestions).toMatchObject([
      { type: 'user', name: 'owner' },
    ])
    expect((await search('example')).catalog.suggestions).toMatchObject([
      { type: 'org', name: 'example' },
    ])
    expect((await search('widget', { size: '1' })).objects).toMatchObject([
      { package: { name: 'widget' } },
    ])
    expect((await search('widget', { size: '1', from: '1' })).objects).toMatchObject([
      { package: { name: '@example/widget' } },
    ])
    expect((await search('demo-01')).total).toBe(0)
    expect(lookup).not.toHaveBeenCalled()
    expect(loadIndex).not.toHaveBeenCalled()
  })

  it('fails closed on a bad first file and retains the last good snapshot until replacement', async () => {
    const path = config.airgapInventoryPath
    expect(await getInventoryStatus()).toEqual({ state: 'unavailable', count: 0, updatedAt: null })
    await writeFile(path, JSON.stringify({ ...snapshot, schemaVersion: 2 }))
    await expect(search('demo')).rejects.toMatchObject({ statusCode: 503 })
    await writeFile(path, JSON.stringify(snapshot))
    expect((await search('widget')).total).toBe(2)
    for (const invalid of [
      '{',
      JSON.stringify({ ...snapshot, packages: [...snapshot.packages, ...snapshot.packages] }),
    ]) {
      await writeFile(path, invalid)
      const response = await search('widget')
      expect(response.total).toBe(2)
      expect(response.catalog.inventory).toEqual({ state: 'stale', updatedAt, count: 2 })
    }
    await writeFile(join(dir, 'next'), JSON.stringify({ ...snapshot, packages: [] }))
    await rename(join(dir, 'next'), path)
    expect(await getInventoryStatus()).toEqual({ state: 'ready', updatedAt, count: 0 })
    expect((await search('widget')).total).toBe(0)
    expect(lookup).not.toHaveBeenCalled()
  })
})

describe('native registry search and discovered catalog', () => {
  it('returns private partial matches from native search, remembers them, and supports exact fallback', async () => {
    const registryUrl = 'https://native-search.example'
    const widgets = [
      { package: { name: '@corp/widget-core', version: '1.0.0' }, searchScore: 10 },
      { package: { name: 'internal-widget-ui', version: '2.1.0' }, searchScore: 8 },
      { package: { name: '@corp/widget-cli', version: '0.5.0' }, searchScore: 5 },
    ]
    const registrySearch = vi.fn<RegistrySearch>(async ({ text, size, from }) => {
      if (text === 'widget') {
        return Response.json({ total: 3, objects: widgets.slice(from, from + size) })
      }
      return Response.json({ total: 0, objects: [] })
    })

    // Registry hits join the ranked catalog instead of replacing it.
    const first = await search('widget', { size: '2' }, registrySearch, registryUrl)
    expect(registrySearch).toHaveBeenNthCalledWith(
      1,
      { text: 'widget', size: 100, from: 0 },
      undefined,
    )
    expect(first.catalog.source).toBe('registry')
    const firstNames = first.objects.map(hit => hit.package.name)
    expect(firstNames).toHaveLength(2)

    // Later pages keep the same ranking, so pages neither repeat nor skip packages.
    const second = await search('widget', { from: '2', size: '2' }, registrySearch, registryUrl)
    expect([...firstNames, ...second.objects.map(hit => hit.package.name)].toSorted()).toEqual([
      '@corp/widget-cli',
      '@corp/widget-core',
      'internal-widget-ui',
    ])

    // Even if native search omits an exact package name, lookup supplies it first.
    lookup.mockResolvedValueOnce(found('exact-only'))
    const exact = await search('exact-only', {}, registrySearch, registryUrl)
    expect(exact.catalog.source).toBe('registry')
    expect(exact.objects.map(hit => hit.package.name)).toEqual(['exact-only'])

    // Missing exact names reuse the negative cache across repeated native searches.
    const lookupsBeforeAbsent = lookup.mock.calls.length
    expect((await search('absent-only', {}, registrySearch, registryUrl)).total).toBe(0)
    expect((await search('absent-only', {}, registrySearch, registryUrl)).total).toBe(0)
    expect(lookup.mock.calls.length - lookupsBeforeAbsent).toBe(1)

    // Remembered native results remain partially searchable without native search.
    const discovered = await search('widget', {}, undefined, registryUrl)
    expect(discovered.catalog.source).toBe('bundled')
    expect(discovered.objects.map(hit => hit.package.name)).toEqual([
      '@corp/widget-cli',
      '@corp/widget-core',
      'internal-widget-ui',
    ])
  })

  it('filters scope queries and retries bare @scope/ when scope: returns empty', async () => {
    const registryUrl = 'https://scope-search.example'
    const registrySearch = vi.fn<RegistrySearch>(async ({ text }) => {
      if (text === 'scope:corp') return Response.json({ total: 0, objects: [] })
      if (text === '@corp/') {
        return Response.json({
          total: 2,
          objects: [
            { package: { name: '@corp/alpha', version: '1.0.0' }, searchScore: 5 },
            { package: { name: 'unrelated-corp', version: '1.0.0' }, searchScore: 3 },
          ],
        })
      }
      return Response.json({ total: 0, objects: [] })
    })

    const result = await search('scope:corp', {}, registrySearch, registryUrl)
    expect(registrySearch.mock.calls.map(([q]) => q.text)).toEqual(['scope:corp', '@corp/'])
    expect(result.objects.map(hit => hit.package.name)).toEqual(['@corp/alpha'])
    expect(result.total).toBe(1)
  })

  it.each([404, 405, 501])(
    'caches %i as unsupported and falls back to discovered and bundled search',
    async status => {
      const registryUrl = `https://unsupported-${status}.example`
      const registrySearch = vi.fn<RegistrySearch>(async () => new Response(null, { status }))
      await rememberPackument(found('@corp/widget-private'), registryUrl, dir)

      const first = await search('widget', {}, registrySearch, registryUrl)
      expect(first.catalog.source).toBe('bundled')
      expect(first.objects.map(hit => hit.package.name)).toEqual(['@corp/widget-private'])

      const second = await search('widget', {}, registrySearch, registryUrl)
      expect(second.catalog.source).toBe('bundled')
      expect(registrySearch).toHaveBeenCalledTimes(1)
    },
  )

  it.each([401, 403])(
    'falls back to the bundled index when native search returns %i',
    async status => {
      const registryUrl = `https://auth-${status}.example`
      const registrySearch = vi.fn<RegistrySearch>(async () => new Response(null, { status }))
      await rememberPackument(found('widget-tool'), registryUrl, dir)

      const first = await search('widget', {}, registrySearch, registryUrl)
      expect(first.catalog.source).toBe('bundled')
      expect(first.objects.map(hit => hit.package.name)).toEqual(['widget-tool'])

      // The refusal is remembered, so later queries skip the endpoint.
      await search('widget-t', {}, registrySearch, registryUrl)
      expect(registrySearch).toHaveBeenCalledTimes(1)
    },
  )

  it('falls back when native search throws', async () => {
    const registryUrl = 'https://throws.example'
    const registrySearch = vi.fn<RegistrySearch>(async () => {
      throw new Error('socket hang up')
    })
    const result = await search('widget', {}, registrySearch, registryUrl)
    expect(result.catalog.source).toBe('bundled')

    // A failing endpoint is skipped for a while instead of slowing every query.
    await search('widget-tool', {}, registrySearch, registryUrl)
    expect(registrySearch).toHaveBeenCalledTimes(1)
  })

  it('falls back on 5xx/empty native search and discovers visited packages without native search', async () => {
    const registryUrl = 'https://fallback-5xx.example'
    const registrySearch = vi.fn<RegistrySearch>(async () => new Response(null, { status: 502 }))
    await rememberPackument(found('@corp/airgap-tool'), registryUrl, dir)
    await rememberPackument(found('unindexed-tool'), registryUrl, dir)

    const result = await search('tool', {}, registrySearch, registryUrl)
    expect(result.catalog.source).toBe('bundled')
    expect(result.objects.map(hit => hit.package.name)).toEqual([
      '@corp/airgap-tool',
      'unindexed-tool',
    ])

    // Outages in exact/candidate lookup still propagate cleanly.
    lookup.mockRejectedValueOnce({ statusCode: 503 })
    await expect(search('missing-pkg', {}, registrySearch, registryUrl)).rejects.toMatchObject({
      statusCode: 503,
      message: 'Registry search failed',
    })
  })
})
