import {
  AIRGAP_REGISTRY_SOURCE_STATE_KEY,
  buildPackageSourceLink,
  type AirgapRegistrySource,
  type AirgapRegistrySourceState,
  type PackageSourceLink,
} from '#shared/utils/registry-source'

let pendingSourceFetch: Promise<void> | null = null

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

  if (import.meta.client && airgap && !airgapState.value.ready && !pendingSourceFetch) {
    pendingSourceFetch = $fetch<{ source: AirgapRegistrySource | null }>('/_airgap/source')
      .then(data => {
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
