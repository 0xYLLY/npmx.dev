import process from 'node:process'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { npmHighImpact } from 'npm-high-impact'
import {
  addPlugin,
  addServerHandler,
  addServerPlugin,
  createResolver,
  defineNuxtModule,
} from 'nuxt/kit'
import {
  toSearchIndexEntry,
  type AlgoliaPackageRecord,
  type SearchIndexEntry,
} from './runtime/airgap/search'

/**
 * Whether this build runs without internet access, serving packages from a
 * private npm registry. Set `NPMX_AIRGAP=true` when building.
 */
export function isAirgapBuild(): boolean {
  return process.env.NPMX_AIRGAP === 'true'
}

interface AlgoliaConfig {
  appId: string
  apiKey: string
  indexName: string
}

const ALGOLIA_BATCH_SIZE = 1000
const CACHE_MAX_ENTRIES = 5000
const CACHE_MAX_BYTES = 256 * 1024 * 1024

/**
 * Fetches search metadata for npm's high-impact packages from the Algolia
 * npm-search index, so the image can search them without internet access.
 */
async function fetchSearchIndex({
  appId,
  apiKey,
  indexName,
}: AlgoliaConfig): Promise<SearchIndexEntry[]> {
  const entries: SearchIndexEntry[] = []
  for (let index = 0; index < npmHighImpact.length; index += ALGOLIA_BATCH_SIZE) {
    const names = npmHighImpact.slice(index, index + ALGOLIA_BATCH_SIZE)
    const response = await fetch(`https://${appId}-dsn.algolia.net/1/indexes/*/objects`, {
      method: 'POST',
      headers: { 'x-algolia-api-key': apiKey, 'x-algolia-application-id': appId },
      body: JSON.stringify({
        requests: names.map(name => ({ indexName, objectID: name })),
      }),
    })
    if (!response.ok) {
      throw new Error(`Building the air-gapped search index failed: HTTP ${response.status}`)
    }
    const { results } = (await response.json()) as { results: (AlgoliaPackageRecord | null)[] }
    entries.push(
      ...results.filter(record => record?.name).map(record => toSearchIndexEntry(record!)),
    )
  }
  return entries
}

/**
 * Air-gapped mode.
 *
 * npm registry requests go to the registry at `NUXT_REGISTRY_URL` (read at
 * runtime). fast-npm-meta lookups and package files (README, code browser, file
 * tree) are computed locally from registry data, and search uses an index of
 * popular packages bundled at build time. Requests to any other external host
 * fail immediately, and features that depend on them are hidden.
 */
export default defineNuxtModule({
  meta: {
    name: 'airgap',
  },
  async setup(_, nuxt) {
    if (!isAirgapBuild()) return

    const resolver = createResolver(import.meta.url)

    nuxt.options.runtimeConfig.public.airgap = true

    addServerPlugin(resolver.resolve('./runtime/airgap/server/outbound-fetch'))
    for (const [route, handler] of [
      ['/_registry/**', 'registry-proxy.get'],
      ['/_meta/**', 'version-meta.get'],
      ['/_jsdelivr/**', 'jsdelivr.get'],
    ]) {
      addServerHandler({
        route,
        method: 'get',
        handler: resolver.resolve(`./runtime/airgap/server/${handler}`),
      })
    }
    addPlugin(resolver.resolve('./runtime/airgap/app/outbound-fetch.client'))

    // Drop the Vercel analytics scripts and the routes that forward them to npmx.dev.
    nuxt.hook('app:resolve', app => {
      app.plugins = app.plugins.filter(
        plugin => !/vercel-(?:speed-insights|analytics)/.test(plugin.src),
      )
    })
    for (const route of Object.keys(nuxt.options.routeRules ?? {})) {
      if (route.startsWith('/_v/')) delete nuxt.options.routeRules![route]
    }

    // Registry responses are cached in memory. Packuments run to several
    // megabytes each, so the cache drops the least recently used entries once
    // it reaches a fixed size.
    nuxt.options.nitro.storage ??= {}
    nuxt.options.nitro.storage.cache = {
      driver: 'lruCache',
      max: CACHE_MAX_ENTRIES,
      maxSize: CACHE_MAX_BYTES,
    }

    // The search index is bundled as a server asset. It lives outside the build
    // directory, which Nuxt clears when a build starts.
    const assetsDir = join(nuxt.options.rootDir, 'node_modules/.cache/npmx-airgap')
    nuxt.options.nitro.serverAssets ??= []
    nuxt.options.nitro.serverAssets.push({ baseName: 'airgap', dir: assetsDir })

    // oxlint-disable-next-line eslint/no-underscore-dangle
    if (nuxt.options._prepare) return

    const entries = await fetchSearchIndex(nuxt.options.runtimeConfig.public.algolia)
    await mkdir(assetsDir, { recursive: true })
    await writeFile(join(assetsDir, 'search-index.json'), JSON.stringify(entries))
  },
})
