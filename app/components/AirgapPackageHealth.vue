<i18n src="../../i18n/airgap.en.json" locale="en" />

<script setup lang="ts">
const props = defineProps<{ packageName?: string; version?: string }>()
const { t } = useI18n({
  useScope: 'local',
  fallbackLocale: 'en',
  fallbackWarn: false,
  missingWarn: false,
})
const name = ref('')
const tag = ref('')
const body = computed(() => ({
  packageName: props.packageName ?? name.value.trim(),
  version: props.version || tag.value.trim() || 'latest',
}))
const { data, status, execute, clear } = useFetch('/api/airgap/coverage', {
  method: 'POST',
  key: useId(),
  body,
  immediate: false,
  watch: false,
  server: false,
})
watch(body, () => clear())

const checked = computed(() => data.value?.packages.filter(pkg => pkg.advisory) ?? [])
const matches = computed(() =>
  checked.value.reduce((sum, pkg) => sum + (pkg.advisory?.counts.total ?? 0), 0),
)
const findings = computed(() =>
  data.value?.packages.filter(pkg => pkg.advisory?.counts.total || pkg.deprecated),
)
const reasons = {
  missing: t('airgap.missing'),
  missingVersion: t('airgap.missing_version'),
  denied: t('airgap.denied'),
  unreachable: t('airgap.unreachable'),
  unsupported: t('airgap.unsupported'),
}
</script>

<template>
  <section class="space-y-4 text-sm">
    <div class="flex flex-wrap items-center justify-between gap-2">
      <h2 class="text-lg font-medium">{{ t('airgap.coverage') }}</h2>
      <NuxtLink v-if="packageName" to="/airgap" class="underline">{{
        t('airgap.dashboard')
      }}</NuxtLink>
    </div>
    <p class="text-fg-muted">{{ t('airgap.explanation') }}</p>
    <form class="flex items-end gap-3 flex-wrap" @submit.prevent="execute()">
      <template v-if="!packageName">
        <label class="flex flex-col gap-1 grow">
          {{ t('airgap.name') }}
          <input
            v-model="name"
            required
            maxlength="214"
            dir="ltr"
            spellcheck="false"
            class="font-mono px-3 py-2 bg-bg border border-border rounded-md"
          />
        </label>
        <label class="flex flex-col gap-1">
          {{ t('airgap.version') }}
          <input
            v-model="tag"
            maxlength="128"
            dir="ltr"
            placeholder="latest"
            spellcheck="false"
            class="font-mono px-3 py-2 bg-bg border border-border rounded-md"
          />
        </label>
      </template>
      <ButtonBase
        type="submit"
        variant="primary"
        :disabled="!body.packageName || status === 'pending'"
      >
        {{ status === 'pending' ? t('airgap.loading') : t('airgap.check') }}
      </ButtonBase>
    </form>
    <div role="status" class="space-y-2">
      <p v-if="status === 'error'">{{ t('airgap.check_error') }}</p>
      <template v-else-if="status === 'success' && data">
        <p v-if="data.truncated" class="font-medium">{{ t('airgap.limited') }}</p>
        <div class="flex gap-4 flex-wrap font-medium">
          <span>{{ t('airgap.resolved', { count: data.packages.length }) }}</span>
          <span>{{ t('airgap.issues', { count: data.issues.length }) }}</span>
          <span v-if="checked.length">{{ t('airgap.advisories', { count: matches }) }}</span>
        </div>
        <p v-if="data.packages.length > checked.length">
          {{ t('airgap.unknown', { count: data.packages.length - checked.length }) }}
        </p>
        <p v-if="data.advisory.updatedAt" class="text-fg-muted">
          {{ t('airgap.snapshot') }} · <DateTime :datetime="data.advisory.updatedAt" />
          <strong v-if="data.advisory.state === 'stale'">{{ t('airgap.stale_warning') }}</strong>
        </p>
      </template>
    </div>
    <div v-if="status === 'success' && data" class="space-y-3 break-words">
      <ul v-if="data.issues.length" class="divide-y divide-border">
        <li v-for="(issue, i) in data.issues" :key="i" class="py-2">
          <strong>{{ reasons[issue.reason] }}</strong>
          <code dir="ltr">{{ issue.name }}{{ issue.range ? '@' + issue.range : '' }}</code>
          <span v-if="issue.optional"> · {{ t('airgap.optional') }}</span>
          <p v-if="issue.parent" class="text-fg-muted">
            {{ t('airgap.parent', { parent: issue.parent }) }}
          </p>
        </li>
      </ul>
      <ul v-if="findings?.length" class="space-y-3">
        <li
          v-for="pkg in findings"
          :key="pkg.name + '@' + pkg.version"
          class="border border-border p-3 rounded-md"
        >
          <code dir="ltr">{{ pkg.name }}@{{ pkg.version }}</code>
          <p v-if="pkg.deprecated">{{ t('airgap.deprecated') }} · {{ pkg.deprecated }}</p>
          <p v-for="item in pkg.advisory?.vulnerabilities" :key="item.id">
            <strong>{{ item.id }} · {{ item.severity }}</strong>
            <span v-if="item.summary !== item.id"> · {{ item.summary }}</span>
            <span v-if="item.fixedIn"> · {{ t('airgap.fixed', { version: item.fixedIn }) }}</span>
          </p>
        </li>
      </ul>
      <details v-if="data.packages.length">
        <summary class="cursor-pointer">{{ t('airgap.versions') }}</summary>
        <ul class="mt-2 space-y-1">
          <li v-for="pkg in data.packages" :key="pkg.name + '@' + pkg.version">
            <code dir="ltr">{{ pkg.name }}@{{ pkg.version }}</code> ·
            {{
              !pkg.advisory
                ? t('airgap.uncovered')
                : pkg.advisory.counts.total
                  ? t('airgap.advisories', { count: pkg.advisory.counts.total })
                  : t('airgap.no_matches')
            }}
          </li>
        </ul>
      </details>
    </div>
  </section>
</template>
