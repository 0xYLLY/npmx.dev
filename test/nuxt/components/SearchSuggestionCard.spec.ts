import { expect, it } from 'vitest'
import { mountSuspended } from '@nuxt/test-utils/runtime'
import { SearchSuggestionCard } from '#components'

it.each([
  ['org', 'scope'],
  ['user', 'maintainer'],
] as const)('routes offline %s suggestions to inventory results', async (type, filter) => {
  const config = useRuntimeConfig().public
  const previous = config.airgap
  try {
    config.airgap = true
    const wrapper = await mountSuspended(SearchSuggestionCard, { props: { type, name: 'Example' } })
    const link = new URL(wrapper.get('a').attributes('href')!, location.origin)
    expect(link.pathname).toBe('/search')
    expect(link.searchParams.get('q')).toBe(filter + ':example')
    wrapper.unmount()
  } finally {
    config.airgap = previous
  }
})
