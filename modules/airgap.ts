import process from 'node:process'
import {
  addPlugin,
  addServerHandler,
  addServerPlugin,
  createResolver,
  defineNuxtModule,
} from 'nuxt/kit'

/**
 * Whether this build runs without internet access, serving packages from a
 * private npm registry. Set `NPMX_AIRGAP=true` when building.
 */
export function isAirgapBuild(): boolean {
  return process.env.NPMX_AIRGAP === 'true'
}

/**
 * Air-gapped mode.
 *
 * npm registry requests go to the registry at `NUXT_AIRGAP_REGISTRY_URL` (read
 * at runtime), fast-npm-meta lookups are computed locally from registry data,
 * and requests to any other external host fail immediately. Features that
 * depend on those hosts show their empty or error states.
 */
export default defineNuxtModule({
  meta: {
    name: 'airgap',
  },
  setup(_, nuxt) {
    if (!isAirgapBuild()) return

    const resolver = createResolver(import.meta.url)

    nuxt.options.runtimeConfig.airgap = {
      registryUrl: '',
    }

    addServerPlugin(resolver.resolve('./runtime/airgap/server/outbound-fetch'))
    addServerHandler({
      route: '/_registry/**',
      method: 'get',
      handler: resolver.resolve('./runtime/airgap/server/registry-proxy.get'),
    })
    addServerHandler({
      route: '/_meta/**',
      method: 'get',
      handler: resolver.resolve('./runtime/airgap/server/version-meta.get'),
    })
    addPlugin(resolver.resolve('./runtime/airgap/app/outbound-fetch.client'))
  },
})

declare module 'nuxt/schema' {
  interface RuntimeConfig {
    airgap: {
      registryUrl: string
    }
  }
}
