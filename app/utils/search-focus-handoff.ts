import { isEditableElement } from '~/utils/input'

interface SearchFocusHandoff {
  cleanup: () => void
}

const HANDOFF_TIMEOUT_MS = 1000

let activeHandoff: SearchFocusHandoff | null = null

function focusHeaderSearchInput(): boolean {
  if (!import.meta.client) return false
  const input = document.getElementById('header-search')
  if (!(input instanceof HTMLInputElement)) return false
  input.focus()
  const length = input.value.length
  try {
    input.setSelectionRange(length, length)
  } catch {
    // Some input types do not support selection ranges
  }
  return true
}

export function hasPendingHomeSearchFocusHandoff(): boolean {
  return activeHandoff !== null
}

export function cancelHomeSearchFocusHandoff(): void {
  const current = activeHandoff
  if (!current) return
  activeHandoff = null
  current.cleanup()
}

export function completeHomeSearchFocusHandoff(options?: { keepKeyGuard?: boolean }): void {
  if (!activeHandoff) return
  focusHeaderSearchInput()
  if (!options?.keepKeyGuard) {
    cancelHomeSearchFocusHandoff()
  }
}

/**
 * Guard focus and keystrokes while `/` → `/search` swaps `#home-search` for
 * `#header-search` (and runs the view transition). Any keystrokes that land on
 * `document.body` during the swap are forwarded into the search model instead
 * of being dropped or triggering global page shortcuts.
 */
export function beginHomeSearchFocusHandoff(callbacks: {
  onInput: (apply: (current: string) => string) => void
  onSubmit: () => void
}): void {
  if (!import.meta.client || document.activeElement?.id !== 'home-search') return

  cancelHomeSearchFocusHandoff()

  const onKeydown = (event: KeyboardEvent) => {
    if (!activeHandoff) return
    if (isEditableElement(event.target) || isEditableElement(document.activeElement)) return
    if (event.ctrlKey || event.metaKey || event.altKey || event.isComposing) return

    if (event.key === 'Escape') {
      cancelHomeSearchFocusHandoff()
      return
    }

    if (event.key.length === 1) {
      event.preventDefault()
      event.stopImmediatePropagation()
      callbacks.onInput(current => current + event.key)
      focusHeaderSearchInput()
      return
    }

    if (event.key === 'Backspace') {
      event.preventDefault()
      event.stopImmediatePropagation()
      callbacks.onInput(current => current.slice(0, -1))
      focusHeaderSearchInput()
      return
    }

    if (event.key === 'Enter') {
      event.preventDefault()
      event.stopImmediatePropagation()
      callbacks.onSubmit()
      focusHeaderSearchInput()
    }
  }

  const onPointerDown = () => {
    cancelHomeSearchFocusHandoff()
  }

  const timer = window.setTimeout(cancelHomeSearchFocusHandoff, HANDOFF_TIMEOUT_MS)
  window.addEventListener('keydown', onKeydown, { capture: true })
  window.addEventListener('pointerdown', onPointerDown, { capture: true })

  activeHandoff = {
    cleanup: () => {
      window.clearTimeout(timer)
      window.removeEventListener('keydown', onKeydown, { capture: true })
      window.removeEventListener('pointerdown', onPointerDown, { capture: true })
    },
  }
}
