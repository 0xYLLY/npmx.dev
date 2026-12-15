import { resolveAirgapRegistrySource } from '#shared/utils/registry-source'

export default defineEventHandler(event => {
  setResponseHeader(event, 'cache-control', 'no-store')
  const { registryUrl, registryWebUrl } = useRuntimeConfig(event)
  return {
    source: resolveAirgapRegistrySource(registryUrl, registryWebUrl),
  }
})
