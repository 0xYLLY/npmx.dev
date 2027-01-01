import {
  AIRGAP_REGISTRY_SOURCE_STATE_KEY,
  buildPackageSourceLink,
  type AirgapRegistrySource,
  type AirgapRegistrySourceState,
  type PackageSourceLink,
} from '#shared/utils/registry-source'

let pendingSourceFetch: Promise<void> | null = null
let sourceFetched = false

export function usePackageSourceLink(
  packageName: MaybeRefOrGetter<string>,
  options: {
    requestedVersion?: MaybeRefOrGetter<string | null | undefined>
    resolvedVersion?: MaybeRefOrGetter<string | null | undefined>
  } = {},
): { sourceLink: ComputedRef<PackageSourceLink | null> } {
  const { airgap } = useRuntimeConfig().public
  const airgapState = useState<AirgapRegistrySourceState>(AIRGAP_REGISTRY_SOURCE_STATE_KEY, () => ({
    ready: false,
    source: null,
  }))

  // A prerendered page (such as `/`) carries the build's state, which has no registry URL.
  const stateFromBuild = import.meta.client && !!useNuxtApp().payload.prerenderedAt
  if (
    import.meta.client &&
    airgap &&
    !sourceFetched &&
    (!airgapState.value.ready || stateFromBuild) &&
    !pendingSourceFetch
  ) {
    pendingSourceFetch = $fetch<{ source: AirgapRegistrySource | null }>('/_airgap/source')
      .then(data => {
        sourceFetched = true
        airgapState.value = {
          ready: true,
          source: data?.source ?? null,
        }
      })
      .catch(() => {
        airgapState.value = {
          ready: true,
          source: null,
        }
      })
      .finally(() => {
        pendingSourceFetch = null
      })
  }

  const sourceLink = computed(() =>
    buildPackageSourceLink(toValue(packageName), {
      airgap,
      source: airgap ? airgapState.value.source : null,
      requestedVersion: toValue(options.requestedVersion),
      resolvedVersion: toValue(options.resolvedVersion),
    }),
  )

  return { sourceLink }
}
