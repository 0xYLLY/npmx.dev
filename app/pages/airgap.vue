<i18n src="../../i18n/airgap.en.json" locale="en" />

<script setup lang="ts">
definePageMeta({
  validate: () => useRuntimeConfig().public.airgap,
})

const { t } = useI18n({
  useScope: 'local',
  fallbackLocale: 'en',
  fallbackWarn: false,
  missingWarn: false,
})
useSeoMeta({ title: () => t('airgap.title'), robots: 'noindex' })
const { data, status, refresh } = useFetch('/api/airgap/status', { server: false })

const states: Record<string, string> = {
  ok: t('airgap.ok'),
  readable: t('airgap.readable'),
  denied: t('airgap.denied'),
  unsupported: t('airgap.unsupported_ping'),
  unreachable: t('airgap.unreachable'),
  ready: t('airgap.ready'),
  stale: t('airgap.stale'),
  disabled: t('airgap.disabled'),
  unavailable: t('airgap.unavailable'),
}
</script>

<template>
  <main class="container w-full flex-1 py-10">
    <div class="mx-auto max-w-4xl space-y-8">
      <div class="flex items-center justify-between flex-wrap gap-3">
        <h1 class="text-2xl font-medium">{{ t('airgap.title') }}</h1>
        <ButtonBase :disabled="status === 'pending'" @click="refresh()">
          {{ t('airgap.refresh') }}
        </ButtonBase>
      </div>
      <div role="status" class="space-y-3">
        <p v-if="status === 'error'">{{ t('airgap.status_error') }}</p>
        <p v-else-if="!data || status === 'pending'">{{ t('airgap.loading') }}</p>
        <dl v-else class="grid gap-3 sm:grid-cols-2">
          <div class="border border-border rounded-lg p-4">
            <dt class="text-sm text-fg-muted">{{ t('airgap.registry') }}</dt>
            <dd class="mt-1 font-medium">{{ states[data.registry] }}</dd>
          </div>
          <div class="border border-border rounded-lg p-4">
            <dt class="text-sm text-fg-muted">{{ t('airgap.cache') }}</dt>
            <dd class="mt-1 font-medium">{{ states[data.cache] }}</dd>
          </div>
          <div class="border border-border rounded-lg p-4">
            <dt class="text-sm text-fg-muted">{{ t('airgap.inventory') }}</dt>
            <dd class="mt-1 font-medium">{{ states[data.inventory.state] }}</dd>
            <dd v-if="data.inventory.updatedAt" class="mt-1 text-sm text-fg-muted">
              {{ t('airgap.inventory_count', { count: data.inventory.count }) }} ·
              <DateTime :datetime="data.inventory.updatedAt" />
            </dd>
          </div>
          <div class="border border-border rounded-lg p-4">
            <dt class="text-sm text-fg-muted">{{ t('airgap.snapshot') }}</dt>
            <dd class="mt-1 font-medium">{{ states[data.advisory.state] }}</dd>
            <dd v-if="data.advisory.updatedAt" class="mt-1 text-sm text-fg-muted">
              {{
                t('airgap.advisory_count', {
                  count: data.advisory.count,
                  packages: data.advisory.packages,
                })
              }}
              ·
              <DateTime :datetime="data.advisory.updatedAt" />
            </dd>
          </div>
        </dl>
        <p class="text-sm text-fg-muted">{{ t('airgap.ping_hint') }}</p>
      </div>
      <AirgapPackageHealth />
    </div>
  </main>
</template>
