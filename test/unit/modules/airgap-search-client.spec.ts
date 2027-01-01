import { afterEach, expect, it, vi } from 'vite-plus/test'
import { computed, readonly, shallowRef, toValue, watch } from 'vue'
import { emptySearchResponse } from '../../../app/composables/npm/search-utils'
import { useNpmSearch } from '../../../app/composables/npm/useNpmSearch'
import { useSearch } from '../../../app/composables/npm/useSearch'

afterEach(() => vi.unstubAllGlobals())

it('continues a sparse search after hydration and retries failures without losing the cursor', async () => {
  const catalog = {
    inventory: { state: 'disabled', count: 0, updatedAt: null },
    continuation: '60.0',
    suggestions: [],
  }
  const initial = { ...emptySearchResponse(), catalog }
  const request = vi
    .fn()
    .mockRejectedValueOnce({ statusCode: 503 })
    .mockResolvedValueOnce({
      ...initial,
      catalog: { ...catalog, continuation: '120.0' },
    })
    .mockResolvedValueOnce({
      ...initial,
      objects: [{ package: { name: 'x-tools' } }],
      total: 1,
      catalog: { ...catalog, continuation: undefined },
    })

  for (const [name, value] of Object.entries({
    computed,
    readonly,
    shallowRef,
    toValue,
    watch,
    useNpmSearch,
  })) {
    vi.stubGlobal(name, value)
  }
  vi.stubGlobal('useRuntimeConfig', () => ({ public: { airgap: true } }))
  vi.stubGlobal('useNuxtApp', () => ({}))
  vi.stubGlobal('useAlgoliaSearch', () => ({}))
  vi.stubGlobal('$fetch', request)
  vi.stubGlobal('useLazyAsyncData', () => ({
    status: shallowRef('success'),
    data: shallowRef({ searchResponse: initial, suggestions: [], packageAvailability: null }),
  }))

  const result = useSearch('x', 'npm')
  expect(result.hasMore.value).toBe(true)
  await result.fetchMore(25)
  expect(result.loadMoreFailed.value).toBe(true)
  expect(result.data.value?.catalog?.continuation).toBe('60.0')
  await result.fetchMore(25)
  expect(result.loadMoreFailed.value).toBe(false)
  expect(result.hasMore.value).toBe(true)
  await result.fetchMore(25)
  expect(request.mock.calls.map(([, options]) => options.query.continuation)).toEqual([
    '60.0',
    '60.0',
    '120.0',
  ])
  expect(request).toHaveBeenCalledWith(
    '/_registry/-/v1/search',
    expect.objectContaining({ retry: 0 }),
  )
  expect(result.data.value?.objects.map(hit => hit.package.name)).toEqual(['x-tools'])
  expect(result.hasMore.value).toBe(false)
})

it('keeps the connected npm registry request for normal searches', async () => {
  const registry = vi.fn().mockResolvedValue({ data: emptySearchResponse(), isStale: false })
  vi.stubGlobal('useRuntimeConfig', () => ({ public: { airgap: false } }))
  vi.stubGlobal('useNuxtApp', () => ({ $npmRegistry: registry }))
  await useNpmSearch().search('demo', { from: 3, size: 2 })
  expect(registry).toHaveBeenCalledWith(
    '/-/v1/search?text=demo&size=2&from=3',
    { signal: undefined },
    60,
  )
})
