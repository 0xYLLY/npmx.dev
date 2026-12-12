import type { Packument } from '#shared/types/npm-registry'
import { mkdtemp, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test'
import { getInventoryStatus, searchCatalog } from '../../../modules/runtime/airgap/server/catalog'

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

const search = (text: string, params: Record<string, string> = {}) =>
  searchCatalog(new URLSearchParams({ text, ...params }), lookup, 'https://registry.example', dir)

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
