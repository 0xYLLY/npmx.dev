export const useAtproto = createSharedComposable(function useAtproto() {
  // Air-gapped builds have no Atmosphere sign-in, so there is no session to load
  const { airgap } = useRuntimeConfig().public

  const {
    data: user,
    pending,
    clear,
  } = useFetch('/api/auth/session', {
    server: false,
    immediate: !airgap,
  })

  async function logout() {
    await $fetch('/api/auth/session', {
      method: 'delete',
    })

    clear()
  }

  return { user, pending, logout }
})
