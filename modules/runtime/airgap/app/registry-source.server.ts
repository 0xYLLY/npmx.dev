import {
  AIRGAP_REGISTRY_SOURCE_STATE_KEY,
  resolveAirgapRegistrySource,
  type AirgapRegistrySourceState,
} from '#shared/utils/registry-source'

export default defineNuxtPlugin({
  name: 'airgap-registry-source',
  setup() {
    const { registryUrl, registryWebUrl } = useRuntimeConfig()
    const state = useState<AirgapRegistrySourceState>(AIRGAP_REGISTRY_SOURCE_STATE_KEY, () => ({
      ready: false,
      source: null,
    }))
    state.value = {
      ready: true,
      source: resolveAirgapRegistrySource(registryUrl, registryWebUrl),
    }
  },
})
