import { mountSuspended } from '@nuxt/test-utils/runtime'
import { afterEach, describe, expect, it, vi } from 'vite-plus/test'
import { defineComponent } from 'vue'
import type { RouteLocationRaw } from 'vue-router'
import {
  beginHomeSearchFocusHandoff,
  cancelHomeSearchFocusHandoff,
  completeHomeSearchFocusHandoff,
  hasPendingHomeSearchFocusHandoff,
} from '~/utils/search-focus-handoff'

function delay(ms: number) {
  return new Promise<void>(resolve => setTimeout(resolve, ms))
}

async function mountSearch(route: RouteLocationRaw = '/') {
  clearNuxtState(['search-query', 'committed-search-query'])
  let search!: ReturnType<typeof useGlobalSearch>
  const Harness = defineComponent({
    setup() {
      search = useGlobalSearch()
      return () => null
    },
  })
  const wrapper = await mountSuspended(Harness, { route })
  return { wrapper, search }
}

describe('useGlobalSearch keystroke and transition coordination', () => {
  const originalAirgap = useRuntimeConfig().public.airgap
  const { settings } = useSettings()
  const originalInstantSearch = settings.value.instantSearch
  const originalProvider = settings.value.searchProvider

  afterEach(() => {
    cancelHomeSearchFocusHandoff()
    clearNuxtState(['search-query', 'committed-search-query'])
    useRuntimeConfig().public.airgap = originalAirgap
    settings.value.instantSearch = originalInstantSearch
    settings.value.searchProvider = originalProvider
  })

  it.each([true, false])(
    'preserves every keystroke during delayed / -> /search transition (airgap=%s)',
    async airgap => {
      const router = useRouter()
      useRuntimeConfig().public.airgap = airgap
      settings.value.instantSearch = true

      let transitionEntries = 0
      const removeGuard = router.beforeResolve(async (to, from) => {
        if (from.path === '/' && to.path === '/search') {
          transitionEntries++
          await delay(80)
        }
      })

      let mounted: Awaited<ReturnType<typeof mountSearch>> | undefined
      try {
        mounted = await mountSearch('/')
        const { search } = mounted

        search.model.value = 'r'
        expect(search.model.value).toBe('r')

        await delay(20)
        search.model.value = 're'
        await delay(20)
        search.model.value = 'rea'
        await delay(20)
        search.model.value = 'reac'
        expect(search.model.value).toBe('reac')

        // Wait for the initial / -> /search?q=r commit and verify it never overwrote "reac".
        // The first run may also load the /search page chunk, so allow extra time.
        await vi.waitFor(
          () => {
            expect(router.currentRoute.value.path).toBe('/search')
          },
          { timeout: 10_000 },
        )
        expect(search.model.value).toBe('reac')

        search.model.value = 'react'

        await vi.waitFor(() => {
          expect(router.currentRoute.value.query.q).toBe('react')
          expect(search.committedModel.value).toBe('react')
        })
        expect(search.model.value).toBe('react')
        expect(transitionEntries).toBe(1)
      } finally {
        removeGuard()
        mounted?.wrapper.unmount()
      }
    },
  )

  it('keeps rapid keystrokes intact when typing while already on /search in airgap mode', async () => {
    const router = useRouter()
    useRuntimeConfig().public.airgap = true
    settings.value.instantSearch = true

    const observedModels: string[] = []
    const removeGuard = router.beforeResolve(async (to, from) => {
      if (from.path === '/search' && to.path === '/search' && to.query.q === 'r') {
        await delay(80)
      }
    })

    let mounted: Awaited<ReturnType<typeof mountSearch>> | undefined
    try {
      mounted = await mountSearch({ name: 'search' })
      const { search } = mounted

      for (const next of ['r', 're', 'rea', 'react']) {
        search.model.value = next
        observedModels.push(search.model.value)
        await delay(20)
      }

      await vi.waitFor(() => {
        expect(router.currentRoute.value.query.q).toBe('react')
        expect(search.committedModel.value).toBe('react')
      })

      expect(observedModels).toEqual(['r', 're', 'rea', 'react'])
      expect(search.model.value).toBe('react')
    } finally {
      removeGuard()
      mounted?.wrapper.unmount()
    }
  })

  it.each([true, false])(
    'does not wipe a newly typed query when clearing settle lags behind (airgap=%s)',
    async airgap => {
      const router = useRouter()
      useRuntimeConfig().public.airgap = airgap
      settings.value.instantSearch = true

      const removeGuard = router.beforeResolve(async (to, from) => {
        if (from.path === '/search' && to.path === '/search' && !to.query.q) {
          await delay(60)
        }
      })

      let mounted: Awaited<ReturnType<typeof mountSearch>> | undefined
      try {
        mounted = await mountSearch({ name: 'search', query: { q: 'react' } })
        const { search } = mounted
        expect(search.model.value).toBe('react')

        search.model.value = ''
        await delay(20)
        search.model.value = 'v'

        await vi.waitFor(() => {
          expect(router.currentRoute.value.query.q).toBe('v')
          expect(search.committedModel.value).toBe('v')
        })
        expect(search.model.value).toBe('v')
      } finally {
        removeGuard()
        mounted?.wrapper.unmount()
      }
    },
  )

  it('applies external navigation updates and cancels stale debounced input', async () => {
    const router = useRouter()
    useRuntimeConfig().public.airgap = true
    settings.value.instantSearch = true

    let mounted: Awaited<ReturnType<typeof mountSearch>> | undefined
    try {
      mounted = await mountSearch({ name: 'search', query: { q: 'react' } })
      const { search } = mounted

      search.model.value = 'rea'
      await router.push({ name: 'search', query: { q: 'scope:example' } })
      await nextTick()

      await vi.waitFor(() => {
        expect(search.model.value).toBe('scope:example')
        expect(search.committedModel.value).toBe('scope:example')
      })

      // Ensure the cancelled debounce for "rea" does not fire later and overwrite the link query.
      await delay(130)
      expect(search.model.value).toBe('scope:example')
      expect(search.committedModel.value).toBe('scope:example')
      expect(router.currentRoute.value.query.q).toBe('scope:example')
    } finally {
      mounted?.wrapper.unmount()
    }
  })
})

describe('search focus and keystroke handoff', () => {
  afterEach(() => {
    cancelHomeSearchFocusHandoff()
    document.getElementById('home-search')?.remove()
    document.getElementById('header-search')?.remove()
  })

  it('forwards keystrokes dropped onto body during input swap and focuses header search with caret at end', () => {
    const homeInput = document.createElement('input')
    homeInput.id = 'home-search'
    document.body.appendChild(homeInput)
    homeInput.focus()
    expect(document.activeElement).toBe(homeInput)

    let text = 'r'
    let submitted = false
    const bubbleKeys: string[] = []
    const onBubbleKeydown = (event: KeyboardEvent) => {
      bubbleKeys.push(event.key)
    }
    window.addEventListener('keydown', onBubbleKeydown)

    let headerInput: HTMLInputElement | undefined
    try {
      beginHomeSearchFocusHandoff({
        onInput: apply => {
          text = apply(text)
        },
        onSubmit: () => {
          submitted = true
        },
      })
      expect(hasPendingHomeSearchFocusHandoff()).toBe(true)

      // Unmount #home-search before #header-search exists so focus drops to body.
      homeInput.remove()
      expect(document.activeElement).toBe(document.body)

      for (const key of ['e', 'a', 'c', 'Backspace', 'c', 't']) {
        document.body.dispatchEvent(
          new KeyboardEvent('keydown', { key, cancelable: true, bubbles: true }),
        )
      }

      expect(text).toBe('react')
      expect(bubbleKeys).toEqual([])
      expect(submitted).toBe(false)

      headerInput = document.createElement('input')
      headerInput.id = 'header-search'
      headerInput.value = text
      document.body.appendChild(headerInput)

      completeHomeSearchFocusHandoff()
      expect(hasPendingHomeSearchFocusHandoff()).toBe(false)
      expect(document.activeElement).toBe(headerInput)
      expect(headerInput.selectionStart).toBe(5)
      expect(headerInput.selectionEnd).toBe(5)

      document.body.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'c', cancelable: true, bubbles: true }),
      )
      expect(bubbleKeys).toEqual(['c'])
    } finally {
      window.removeEventListener('keydown', onBubbleKeydown)
      homeInput.remove()
      headerInput?.remove()
    }
  })

  it('cancels the handoff guard on pointerdown', () => {
    const homeInput = document.createElement('input')
    homeInput.id = 'home-search'
    document.body.appendChild(homeInput)
    homeInput.focus()

    const bubbleKeys: string[] = []
    const onBubbleKeydown = (event: KeyboardEvent) => {
      bubbleKeys.push(event.key)
    }
    window.addEventListener('keydown', onBubbleKeydown)

    try {
      beginHomeSearchFocusHandoff({
        onInput: () => {},
        onSubmit: () => {},
      })
      expect(hasPendingHomeSearchFocusHandoff()).toBe(true)

      homeInput.remove()
      document.body.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }))
      expect(hasPendingHomeSearchFocusHandoff()).toBe(false)

      document.body.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'c', cancelable: true, bubbles: true }),
      )
      expect(bubbleKeys).toEqual(['c'])
    } finally {
      window.removeEventListener('keydown', onBubbleKeydown)
      homeInput.remove()
    }
  })
})
