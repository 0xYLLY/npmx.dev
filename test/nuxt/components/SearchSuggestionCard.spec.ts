import { getQuery } from 'h3'
import { RouterLink } from 'vue-router'
import { expect, it, vi } from 'vite-plus/test'
import { mountSuspended, registerEndpoint } from '@nuxt/test-utils/runtime'
import { PackageList } from '#components'
import SearchPage from '~/pages/search.vue'

it.each([
  ['org', '@example', 'scope:example', true],
  ['org', '@example', 'scope:example', false],
  ['user', '~example', 'maintainer:example', false],
] as const)(
  'opens offline %s results for %s via %s (instant search %s)',
  async (type, initial, filter, instant) => {
    const config = useRuntimeConfig().public
    const router = useRouter()
    const previous = config.airgap
    const { settings } = useSettings()
    const previousInstant = settings.value.instantSearch
    const queries: string[] = []
    const unregister = registerEndpoint('/_registry/-/v1/search', event => {
      const text = String(getQuery(event).text)
      queries.push(text)
      return {
        total: 1,
        objects: [
          {
            package: {
              name: text === filter ? '@example/widget' : 'original',
              version: '1.0.0',
              links: {},
            },
          },
        ],
        catalog: {
          inventory: { state: 'ready', count: 2, updatedAt: null },
          suggestions: text === initial ? [{ type, name: 'example', exists: true }] : [],
        },
      }
    })
    clearNuxtData()
    clearNuxtState(['search-query', 'committed-search-query'])
    let wrapper
    try {
      config.airgap = true
      settings.value.instantSearch = instant
      const page = await mountSuspended(SearchPage, {
        route: { name: 'search', query: { q: initial } },
        global: {
          // The test-utils RouterLink prevents the click before passing it to Vue Router.
          components: { RouterLink },
          stubs: { PackageList: true, PackageClaimPackageModal: true, PackageActionBar: true },
        },
      })
      wrapper = page
      const names = () =>
        page
          .getComponent(PackageList)
          .props('results')
          .map(hit => hit.package.name)
      await vi.waitFor(() => expect(names()).toEqual(['original']))
      const card = page.get('a[data-suggestion-index]')
      expect(new URL(card.attributes('href')!, location.origin).searchParams.get('q')).toBe(filter)
      await card.trigger('click')
      await vi.waitFor(() => expect(router.currentRoute.value.query.q).toBe(filter))
      await vi.waitFor(() => expect(queries.at(-1)).toBe(filter))
      expect(useState('search-query').value).toBe(filter)
      await vi.waitFor(() => expect(names()).toEqual(['@example/widget']))
    } finally {
      wrapper?.unmount()
      unregister()
      clearNuxtState(['search-query', 'committed-search-query'])
      settings.value.instantSearch = previousInstant
      config.airgap = previous
    }
  },
)
