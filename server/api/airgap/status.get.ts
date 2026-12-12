import { getInventoryStatus } from '~~/modules/runtime/airgap/server/catalog'
import { registryFetch } from '~~/modules/runtime/airgap/server/registry-client'
import { advisoryStatus, loadAdvisorySnapshot } from '#server/utils/airgap-advisories'

async function pingRegistry() {
  try {
    const response = await registryFetch('https://registry.npmjs.org/-/ping', {
      signal: AbortSignal.timeout(5000),
    })
    await response.body?.cancel()
    if (response.ok) return 'ok'
    if (response.status === 401 || response.status === 403) return 'denied'
    if ([404, 405, 501].includes(response.status)) return 'unsupported'
    return 'unreachable'
  } catch {
    return 'unreachable'
  }
}

export default defineEventHandler(async event => {
  const config = useRuntimeConfig(event)
  if (!config.public.airgap) throw createError({ statusCode: 404 })
  setResponseHeader(event, 'cache-control', 'no-store')

  const [registry, cache, inventory, snapshot] = await Promise.all([
    pingRegistry(),
    useStorage('cache')
      .hasItem('airgap:probe')
      .then(
        () => 'readable',
        () => 'unavailable',
      ),
    getInventoryStatus().catch(() => ({ state: 'unavailable', count: 0, updatedAt: null })),
    loadAdvisorySnapshot(config.airgapAdvisoryPath),
  ])
  const { state, count, updatedAt } = inventory
  return {
    registry,
    cache,
    inventory: { state, count, updatedAt },
    advisory: advisoryStatus(snapshot, Boolean(config.airgapAdvisoryPath)),
  }
})
