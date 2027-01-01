import { normalizeSearchParam } from '#shared/utils/url'
import { debounce, type DebouncedReturn } from 'perfect-debounce'
import { beginHomeSearchFocusHandoff } from '~/utils/search-focus-handoff'

// Pages that have their own local filter using ?q
const pagesWithLocalFilter = new Set(['~username', 'org'])

const SEARCH_DEBOUNCE_MS = 100

type SearchProvider = 'npm' | 'algolia'
type SearchPlace = 'header' | 'content'

interface GlobalSearchController {
  pendingOwnQueries: Map<string, number>
  inFlightNavigation: Promise<unknown> | null
  queuedUrlUpdate: { provider: SearchProvider; place: SearchPlace } | null
  externalNavVersion: number
  commitSearchQuery: DebouncedReturn<[val: string], void>
  updateUrlQuery: DebouncedReturn<[val: string, provider: SearchProvider, place: SearchPlace], void>
  runUpdateUrlQuery?: (val: string, provider: SearchProvider, place: SearchPlace) => void
}

const controllersByApp = new WeakMap<object, GlobalSearchController>()

function incrementPendingOwnQuery(map: Map<string, number>, value: string) {
  map.set(value, (map.get(value) ?? 0) + 1)
}

function decrementPendingOwnQuery(map: Map<string, number>, value: string) {
  const count = map.get(value)
  if (!count) return
  if (count <= 1) {
    map.delete(value)
  } else {
    map.set(value, count - 1)
  }
}

function getGlobalSearchController(nuxtApp: object): GlobalSearchController {
  let controller = controllersByApp.get(nuxtApp)
  if (controller) return controller

  const app = nuxtApp as ReturnType<typeof useNuxtApp>
  const newController: GlobalSearchController = {
    pendingOwnQueries: new Map(),
    inFlightNavigation: null,
    queuedUrlUpdate: null,
    externalNavVersion: 0,
    commitSearchQuery: debounce((val: string) => {
      app.runWithContext(() => {
        const searchQuery = useState<string | undefined>('search-query')
        const committedSearchQuery = useState<string | undefined>('committed-search-query')
        // A link or a different search box can supersede a pending keystroke.
        if (searchQuery.value === undefined || val !== searchQuery.value) return
        committedSearchQuery.value = val
      })
    }, SEARCH_DEBOUNCE_MS),
    updateUrlQuery: debounce((val: string, provider: SearchProvider, place: SearchPlace) => {
      newController.runUpdateUrlQuery?.(val, provider, place)
    }, SEARCH_DEBOUNCE_MS),
  }

  // Classify each navigation when it starts. Our own URL updates carry a query we just
  // typed; anything else (a link, Back/Forward) supersedes pending keystrokes.
  const externalNavigations = new WeakSet<object>()
  app.$router.beforeEach(to => {
    const isOwnNavigation =
      to.name === 'search' && newController.pendingOwnQueries.has(normalizeSearchParam(to.query.q))
    if (isOwnNavigation) return
    externalNavigations.add(to)
    newController.externalNavVersion++
    newController.commitSearchQuery.cancel()
    newController.updateUrlQuery.cancel()
    newController.queuedUrlUpdate = null
  })

  // Sync the input when an external navigation commits. This runs at commit time:
  // components outside the page see the new route only after the page renders,
  // which is too late to tell our own navigations apart from external ones.
  app.$router.afterEach((to, from, failure) => {
    if (failure || !externalNavigations.has(to)) return
    const value = normalizeSearchParam(to.query.q)
    if (value === normalizeSearchParam(from.query.q)) return
    app.runWithContext(() => {
      const searchQuery = useState<string | undefined>('search-query')
      const committedSearchQuery = useState<string | undefined>('committed-search-query')
      const { settings } = useSettings()
      // Following a catalog link submits the filter even with instant search off.
      if (useRuntimeConfig().public.airgap && to.name === 'search') {
        if (value !== searchQuery.value || !settings.value.instantSearch) {
          searchQuery.value = value
          committedSearchQuery.value = value
        }
        return
      }
      if (!value) searchQuery.value = ''
      if (!searchQuery.value) searchQuery.value = value
    })
  })

  controllersByApp.set(nuxtApp, newController)
  controller = newController
  return controller
}

export function useGlobalSearch(place: SearchPlace = 'content') {
  const nuxtApp = useNuxtApp()
  const controller = getGlobalSearchController(nuxtApp)
  const { airgap } = useRuntimeConfig().public
  const { settings } = useSettings()
  const { searchProvider, searchProviderValue } = useSearchProvider()

  const router = useRouter()
  const route = useRoute()

  // Internally used searchQuery state
  const searchQuery = useState<string>('search-query', () => {
    if (pagesWithLocalFilter.has(route.name as string)) {
      return ''
    }
    return normalizeSearchParam(route.query.q)
  })

  // Committed search query: last value submitted by user
  // Syncs instantly when instantSearch is on, but only on Enter press when off
  const committedSearchQuery = useState<string>('committed-search-query', () => searchQuery.value)

  // This is basically doing instant search as user types
  watch(searchQuery, val => {
    if (val !== undefined && settings.value.instantSearch && val !== committedSearchQuery.value) {
      controller.commitSearchQuery(val)
    }
  })

  // Reads the shared query, which may be newer than this instance saw (or cleared).
  // The callback is synchronous, so runWithContext returns the ref directly.
  const getLiveSearchQuery = () =>
    (
      nuxtApp.runWithContext(() => useState<string | undefined>('search-query')) as Ref<
        string | undefined
      >
    ).value

  // Updates URL when search query changes (immediately for instantSearch or after Enter hit otherwise)
  const updateUrlQueryImpl = (
    value: string,
    provider: SearchProvider,
    targetPlace: SearchPlace,
  ) => {
    const liveSearchQuery = getLiveSearchQuery()
    if (liveSearchQuery === undefined || value !== liveSearchQuery) return
    // Components outside the page see a new route only after it renders; use the live one.
    const route = router.currentRoute
    if (!value && route.value.name !== 'search') return

    const targetProvider = provider === 'npm' ? 'npm' : undefined
    const currentProvider = normalizeSearchParam(route.value.query.p) || undefined
    const isSameQuery =
      route.value.name === 'search' &&
      normalizeSearchParam(route.value.query.q) === value &&
      currentProvider === targetProvider

    // Don't navigate away from pages that use ?q for local filtering
    if (
      (pagesWithLocalFilter.has(route.value.name as string) && targetPlace === 'content') ||
      isSameQuery
    ) {
      return
    }

    // Serialize route transitions so rapid typing during `/` → `/search` never aborts
    // or restarts the view transition; flush the latest query once it settles.
    if (controller.inFlightNavigation) {
      controller.queuedUrlUpdate = { provider, place: targetPlace }
      return
    }

    controller.queuedUrlUpdate = null

    if (route.value.name === 'index') {
      beginHomeSearchFocusHandoff({
        onInput: apply => {
          const current = getLiveSearchQuery()
          if (current === undefined) return
          applySearchInput(apply(current))
        },
        onSubmit: flushUpdateUrlQuery,
      })
    }

    const startExternalNavVersion = controller.externalNavVersion
    incrementPendingOwnQuery(controller.pendingOwnQueries, value)

    const navPromise =
      route.value.name === 'search'
        ? router.replace({
            query: {
              ...route.value.query,
              q: value || undefined,
              p: targetProvider,
            },
          })
        : router.push({
            name: 'search',
            query: {
              q: value,
              p: targetProvider,
            },
          })

    const nav = Promise.resolve(navPromise)
    controller.inFlightNavigation = nav

    void nav.finally(() => {
      if (controller.inFlightNavigation === nav) {
        controller.inFlightNavigation = null
      }
      nextTick(() => {
        decrementPendingOwnQuery(controller.pendingOwnQueries, value)
      })
      if (controller.externalNavVersion !== startExternalNavVersion) return

      const queued = controller.queuedUrlUpdate
      controller.queuedUrlUpdate = null
      const latestQuery = getLiveSearchQuery()
      if (latestQuery === undefined) return
      if (queued) {
        updateUrlQueryImpl(latestQuery, queued.provider, queued.place)
      } else if (
        settings.value.instantSearch &&
        !controller.updateUrlQuery.isPending() &&
        latestQuery !== value
      ) {
        updateUrlQueryImpl(latestQuery, airgap ? 'npm' : settings.value.searchProvider, targetPlace)
      }
    })
  }

  controller.runUpdateUrlQuery = updateUrlQueryImpl

  function flushUpdateUrlQuery() {
    // Commit the current query when explicitly submitted (Enter pressed)
    controller.commitSearchQuery.cancel()
    committedSearchQuery.value = searchQuery.value
    // With instant search the URL already follows the input, so only flush a pending
    // update. Navigating here would cancel the search page's Enter-to-package navigation.
    if (settings.value.instantSearch) {
      if (controller.updateUrlQuery.isPending()) controller.updateUrlQuery.flush()
      return
    }
    updateUrlQueryImpl(searchQuery.value, searchProvider.value, place)
  }

  function applySearchInput(value: string) {
    searchQuery.value = value

    // When instant search is off, skip debounced URL updates
    // Only explicitly called flushUpdateUrlQuery commits and navigates
    if (!settings.value.instantSearch) return

    // Leading debounce implementation as it doesn't work properly out of the box (https://github.com/unjs/perfect-debounce/issues/43)
    if (!controller.updateUrlQuery.isPending() && !controller.inFlightNavigation) {
      updateUrlQueryImpl(value, searchProvider.value, place)
    }
    controller.updateUrlQuery(value, searchProvider.value, place)
  }

  const searchQueryValue = computed({
    get: () => searchQuery.value,
    set: (value: string) => {
      applySearchInput(value)
    },
  })

  return {
    model: searchQueryValue,
    committedModel: committedSearchQuery,
    provider: searchProviderValue,
    startSearch: flushUpdateUrlQuery,
  }
}
