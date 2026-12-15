import {
  completeHomeSearchFocusHandoff,
  hasPendingHomeSearchFocusHandoff,
} from '~/utils/search-focus-handoff'

/**
 * Scoped View Transitions plugin.
 *
 * Only triggers the View Transition API when navigating between `/` and `/search`
 * (the search-box morph animation). All other navigations are left untouched so
 * they feel instant.
 */
export default defineNuxtPlugin(nuxtApp => {
  if (!document.startViewTransition) return

  let transition: ViewTransition | undefined
  let finishTransition: (() => void) | undefined
  let hasUAVisualTransition = false

  const resetTransitionState = () => {
    transition = undefined
    finishTransition = undefined
    hasUAVisualTransition = false
  }

  // Respect browser-initiated visual transitions (e.g. swipe-back)
  window.addEventListener('popstate', event => {
    hasUAVisualTransition =
      (event as PopStateEvent & { hasUAVisualTransition?: boolean }).hasUAVisualTransition ?? false
    if (hasUAVisualTransition) {
      transition?.skipTransition()
    }
  })

  const router = useRouter()

  router.beforeResolve(async (to, from) => {
    if (to.matched.length === 0) return

    const toPath = to.path
    const fromPath = from.path

    // Only transition between / and /search
    if (!isSearchTransition(toPath, fromPath)) return

    // Respect prefers-reduced-motion
    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return

    // Skip if browser already handled the visual transition
    if (hasUAVisualTransition) return

    if (transition) {
      finishTransition?.()
      transition.skipTransition()
      resetTransitionState()
    }

    const promise = new Promise<void>(resolve => {
      finishTransition = resolve
    })

    let changeRoute: () => void
    const ready = new Promise<void>(resolve => (changeRoute = resolve))

    const currentTransition = document.startViewTransition(() => {
      changeRoute!()
      return promise
    })
    transition = currentTransition

    currentTransition.ready.catch(handleViewTransitionRejection)
    currentTransition.updateCallbackDone
      .then(() => {
        if (toPath === '/search' && hasPendingHomeSearchFocusHandoff()) {
          completeHomeSearchFocusHandoff({ keepKeyGuard: true })
        }
      })
      .catch(handleViewTransitionRejection)
    currentTransition.finished.catch(handleViewTransitionRejection).finally(() => {
      if (toPath === '/search' && hasPendingHomeSearchFocusHandoff()) {
        completeHomeSearchFocusHandoff()
      }
      if (transition === currentTransition) {
        resetTransitionState()
      }
    })

    await nuxtApp.callHook('page:view-transition:start', currentTransition)

    return ready
  })

  const abortActiveTransition = () => {
    finishTransition?.()
    transition?.skipTransition()
    resetTransitionState()
    if (hasPendingHomeSearchFocusHandoff()) {
      completeHomeSearchFocusHandoff()
    }
  }

  // Abort on errors
  router.onError(abortActiveTransition)
  nuxtApp.hook('app:error', abortActiveTransition)
  nuxtApp.hook('vue:error', abortActiveTransition)

  // Finish when page render completes so the browser can start the morph animation
  nuxtApp.hook('page:finish', () => {
    const resolveTransition = finishTransition
    finishTransition = undefined
    resolveTransition?.()
  })
})

/** Return true when navigating between `/` and `/search` (either direction). */
function isSearchTransition(toPath: string, fromPath: string): boolean {
  const paths = new Set([toPath, fromPath])
  return paths.has('/') && paths.has('/search')
}

function handleViewTransitionRejection(error: unknown) {
  if (!import.meta.dev || isExpectedViewTransitionRejection(error)) return

  // oxlint-disable-next-line no-console -- dev-only diagnostics for unexpected transition failures
  console.warn('[view-transitions] transition promise rejected', error)
}

function isExpectedViewTransitionRejection(error: unknown): boolean {
  const name = error instanceof Error ? error.name : ''
  const message = error instanceof Error ? error.message : String(error)

  return name === 'AbortError' || message.includes('Transition was aborted')
}
