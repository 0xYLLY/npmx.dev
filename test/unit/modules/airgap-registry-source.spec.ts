import { afterEach, describe, expect, it, vi } from 'vite-plus/test'
import {
  AIRGAP_REGISTRY_SOURCE_STATE_KEY,
  buildPackageSourceLink,
  parsePrivateRegistryBaseUrl,
  resolveAirgapRegistrySource,
  type AirgapRegistrySourceState,
} from '#shared/utils/registry-source'

afterEach(() => {
  vi.unstubAllGlobals()
  vi.resetModules()
})

describe('parsePrivateRegistryBaseUrl', () => {
  it('normalizes valid https and loopback http registry URLs without trailing slash', () => {
    expect(parsePrivateRegistryBaseUrl('https://artifactory.corp/artifactory/api/npm/npm/')).toBe(
      'https://artifactory.corp/artifactory/api/npm/npm',
    )
    expect(parsePrivateRegistryBaseUrl('http://127.0.0.1:4873/npm/')).toBe(
      'http://127.0.0.1:4873/npm',
    )
    expect(parsePrivateRegistryBaseUrl('http://localhost:8080/repo')).toBe(
      'http://localhost:8080/repo',
    )
  })

  it('rejects public npm, credentials, non-loopback http, and unsafe sequences', () => {
    for (const candidate of [
      '',
      'https://registry.npmjs.org',
      'https://user:pass@artifactory.corp/artifactory/api/npm/npm',
      'https://token@registry.corp/npm',
      'http://registry.corp/npm',
      'https://registry.corp/npm?token=1',
      'https://registry.corp/npm#hash',
      'https://registry.corp/%2f/npm',
      'https://registry.corp/../npm',
      'javascript:alert(1)',
    ]) {
      expect(parsePrivateRegistryBaseUrl(candidate)).toBeNull()
    }
  })
})

describe('resolveAirgapRegistrySource and buildPackageSourceLink', () => {
  it('builds connected npm links with optional resolved version', () => {
    expect(buildPackageSourceLink('vue', { airgap: false })).toEqual({
      url: 'https://www.npmjs.com/package/vue',
      label: 'npm',
      kind: 'npm',
    })
    expect(buildPackageSourceLink('@nuxt/kit', { airgap: false })).toEqual({
      url: 'https://www.npmjs.com/package/@nuxt/kit',
      label: 'npm',
      kind: 'npm',
    })
    expect(
      buildPackageSourceLink('vue', {
        airgap: false,
        requestedVersion: '3.5.0',
        resolvedVersion: '3.5.0',
      }),
    ).toEqual({
      url: 'https://www.npmjs.com/package/vue/v/3.5.0',
      label: 'npm',
      kind: 'npm',
    })
    expect(
      buildPackageSourceLink('@nuxt/kit', {
        airgap: false,
        requestedVersion: 'latest',
        resolvedVersion: '4.2.0',
      }),
    ).toEqual({
      url: 'https://www.npmjs.com/package/@nuxt/kit/v/4.2.0',
      label: 'npm',
      kind: 'npm',
    })
    expect(
      buildPackageSourceLink('vue', {
        airgap: false,
        requestedVersion: null,
        resolvedVersion: '3.5.0',
      }),
    ).toEqual({
      url: 'https://www.npmjs.com/package/vue',
      label: 'npm',
      kind: 'npm',
    })
  })

  it('rejects invalid package names', () => {
    for (const invalid of [
      '',
      '.',
      '..',
      '../evil',
      'foo/bar',
      '@scope',
      '@/pkg',
      '@scope/',
      '@./pkg',
      '@scope/..',
      'pkg?foo=1',
      'pkg#hash',
      'pkg name',
    ]) {
      expect(buildPackageSourceLink(invalid, { airgap: false })).toBeNull()
    }
  })

  it('links directly to the Artifactory npm package from NUXT_REGISTRY_URL', () => {
    const standard = resolveAirgapRegistrySource('https://artifactory.corp/artifactory/api/npm/npm')
    expect(standard).toEqual({
      kind: 'artifactory',
      baseUrl: 'https://artifactory.corp/ui/packages/npm:%2F%2F',
      label: 'artifactory.corp',
    })
    expect(buildPackageSourceLink('lodash', { airgap: true, source: standard })).toEqual({
      url: 'https://artifactory.corp/ui/packages/npm:%2F%2Flodash/',
      label: 'artifactory.corp',
      kind: 'artifactory',
    })
    expect(buildPackageSourceLink('@corp/ui', { airgap: true, source: standard })).toEqual({
      url: 'https://artifactory.corp/ui/packages/npm:%2F%2F@corp%2Fui/',
      label: 'artifactory.corp',
      kind: 'artifactory',
    })

    const prefixed = resolveAirgapRegistrySource(
      'https://corp.local:8443/jfrog/artifactory/api/npm/npm-virtual/',
    )
    expect(prefixed).toEqual({
      kind: 'artifactory',
      baseUrl: 'https://corp.local:8443/jfrog/ui/packages/npm:%2F%2F',
      label: 'corp.local',
    })
    expect(
      buildPackageSourceLink('@corp/ui', {
        airgap: true,
        source: prefixed,
        requestedVersion: 'next',
        resolvedVersion: '2.1.0-rc.1+test',
      }),
    ).toEqual({
      url: 'https://corp.local:8443/jfrog/ui/packages/npm:%2F%2F@corp%2Fui/2.1.0-rc.1%2Btest',
      label: 'corp.local',
      kind: 'artifactory',
    })
  })

  it('uses the configured web template for a scoped package and resolved version', () => {
    const source = resolveAirgapRegistrySource(
      'https://registry.corp/artifactory/api/npm/npm',
      'https://packages.example.corp/ui/packages/npm:%2F%2F{encodedName}/{version}',
    )
    const link = buildPackageSourceLink('@tanstack/react-query', {
      airgap: true,
      source,
      resolvedVersion: '5.109.0',
    })
    expect(link).toEqual({
      kind: 'custom',
      label: 'packages.example.corp',
      url: 'https://packages.example.corp/ui/packages/npm:%2F%2F@tanstack%2Freact-query/5.109.0',
    })
  })

  it('keeps the version and npm identifier out of generic registry URLs', () => {
    const source = resolveAirgapRegistrySource('https://registry.internal/npm')
    const link = buildPackageSourceLink('@corp/ui', {
      airgap: true,
      source,
      requestedVersion: 'latest',
      resolvedVersion: '2.1.0',
    })
    expect(link?.url).toBe('https://registry.internal/npm/@corp%2Fui')
  })

  it('falls back to the sanitized private registry base URL for generic registries', () => {
    const corp = resolveAirgapRegistrySource('https://registry.internal/npm')
    expect(corp).toEqual({
      kind: 'registry',
      baseUrl: 'https://registry.internal/npm',
      label: 'registry.internal',
    })
    expect(buildPackageSourceLink('@corp/ui', { airgap: true, source: corp })).toEqual({
      url: 'https://registry.internal/npm/@corp%2Fui',
      label: 'registry.internal',
      kind: 'registry',
    })

    const local = resolveAirgapRegistrySource('http://127.0.0.1:4873/npm')
    expect(local).toEqual({
      kind: 'registry',
      baseUrl: 'http://127.0.0.1:4873/npm',
      label: '127.0.0.1',
    })
    expect(buildPackageSourceLink('@corp/ui', { airgap: true, source: local })).toEqual({
      url: 'http://127.0.0.1:4873/npm/@corp%2Fui',
      label: '127.0.0.1',
      kind: 'registry',
    })
  })

  it('supports custom NUXT_REGISTRY_WEB_URL base URLs and templates', () => {
    const verdaccio = resolveAirgapRegistrySource(
      'https://verdaccio.internal',
      'https://verdaccio.internal/-/web/detail',
    )
    expect(verdaccio).toEqual({
      kind: 'custom',
      template: 'https://verdaccio.internal/-/web/detail',
      label: 'Verdaccio',
    })
    expect(buildPackageSourceLink('@corp/ui', { airgap: true, source: verdaccio })).toEqual({
      url: 'https://verdaccio.internal/-/web/detail/@corp/ui',
      label: 'Verdaccio',
      kind: 'custom',
    })

    const jfrogPackages = resolveAirgapRegistrySource(
      'https://jfrog.corp/artifactory/api/npm/npm',
      'https://jfrog.corp/ui/packages/npm/{name}/{version}',
    )
    expect(jfrogPackages).toEqual({
      kind: 'custom',
      template: 'https://jfrog.corp/ui/packages/npm/{name}/{version}',
      label: 'jfrog.corp',
    })
    expect(
      buildPackageSourceLink('@corp/ui', {
        airgap: true,
        source: jfrogPackages,
        resolvedVersion: '2.1.0',
      }),
    ).toEqual({
      url: 'https://jfrog.corp/ui/packages/npm/@corp/ui/2.1.0',
      label: 'jfrog.corp',
      kind: 'custom',
    })
    expect(buildPackageSourceLink('@corp/ui', { airgap: true, source: jfrogPackages })).toEqual({
      url: 'https://jfrog.corp/ui/packages/npm/@corp/ui',
      label: 'jfrog.corp',
      kind: 'custom',
    })

    const nexus = resolveAirgapRegistrySource(
      'https://nexus.corp/repository/npm-group',
      'https://nexus.corp/#browse/browse:npm-hosted:{encodedName}',
    )
    expect(nexus).toEqual({
      kind: 'custom',
      template: 'https://nexus.corp/#browse/browse:npm-hosted:{encodedName}',
      label: 'Nexus',
    })
    expect(buildPackageSourceLink('@corp/ui', { airgap: true, source: nexus })).toEqual({
      url: 'https://nexus.corp/#browse/browse:npm-hosted:@corp%2Fui',
      label: 'Nexus',
      kind: 'custom',
    })

    const artifactory6 = resolveAirgapRegistrySource(
      'https://repo.corp/artifactory/api/npm/npm-virtual',
      'https://repo.corp/artifactory/webapp/#/artifacts/tree/General/npm-virtual/{name}',
    )
    expect(artifactory6?.label).toBe('repo.corp')
    expect(buildPackageSourceLink('vue', { airgap: true, source: artifactory6 })).toEqual({
      url: 'https://repo.corp/artifactory/webapp/#/artifacts/tree/General/npm-virtual/vue',
      label: 'repo.corp',
      kind: 'custom',
    })
  })

  it('rejects credentials and unsafe overrides without falling back to registryUrl', () => {
    expect(resolveAirgapRegistrySource('https://user:pass@registry.corp/npm')).toBeNull()
    expect(
      resolveAirgapRegistrySource(
        'https://artifactory.corp/artifactory/api/npm/npm',
        'https://user:pass@artifactory.corp/ui/packages/npm/{name}',
      ),
    ).toBeNull()
    expect(
      resolveAirgapRegistrySource(
        'https://artifactory.corp/artifactory/api/npm/npm',
        'http://web.corp/pkg/{name}',
      ),
    ).toBeNull()
    expect(
      resolveAirgapRegistrySource(
        'https://artifactory.corp/artifactory/api/npm/npm',
        'javascript:alert(1)',
      ),
    ).toBeNull()
    expect(
      resolveAirgapRegistrySource(
        'https://artifactory.corp/artifactory/api/npm/npm',
        'data:text/html,hi',
      ),
    ).toBeNull()
    expect(
      resolveAirgapRegistrySource(
        'https://artifactory.corp/artifactory/api/npm/npm',
        'not a valid url',
      ),
    ).toBeNull()
    expect(
      resolveAirgapRegistrySource(
        'https://artifactory.corp/artifactory/api/npm/npm',
        'https://artifactory.corp/bad path/{name}',
      ),
    ).toBeNull()
  })
})

describe('airgap source handler and SSR plugin', () => {
  it('returns the sanitized registry source from /_airgap/source with no token leakage', async () => {
    const setResponseHeader = vi.fn()
    vi.stubGlobal('defineEventHandler', (handler: unknown) => handler)
    vi.stubGlobal('setResponseHeader', setResponseHeader)
    vi.stubGlobal('useRuntimeConfig', () => ({
      registryUrl: 'https://artifactory.corp/artifactory/api/npm/npm',
      registryWebUrl: '',
      registryToken: 'secret-token-should-never-leak',
    }))

    const { default: handler } = await import('../../../modules/runtime/airgap/server/source.get')
    const result = handler({} as never)

    expect(setResponseHeader).toHaveBeenCalledWith({}, 'cache-control', 'no-store')
    expect(result).toEqual({
      source: {
        kind: 'artifactory',
        baseUrl: 'https://artifactory.corp/ui/packages/npm:%2F%2F',
        label: 'artifactory.corp',
      },
    })
    expect(JSON.stringify(result)).not.toContain('secret-token-should-never-leak')
  })

  it('populates SSR Nuxt state from registry-source server plugin without token leakage', async () => {
    const state = { value: { ready: false, source: null } as AirgapRegistrySourceState }
    vi.stubGlobal('defineNuxtPlugin', (plugin: unknown) => plugin)
    vi.stubGlobal('useState', (key: string) => {
      expect(key).toBe(AIRGAP_REGISTRY_SOURCE_STATE_KEY)
      return state
    })
    vi.stubGlobal('useRuntimeConfig', () => ({
      registryUrl: 'https://artifactory.corp/artifactory/api/npm/npm',
      registryWebUrl: 'https://packages.corp/jfrog/ui/packages/npm:%2F%2F{encodedName}/{version}',
      registryToken: 'secret-token-should-never-leak',
    }))

    const { default: plugin } =
      await import('../../../modules/runtime/airgap/app/registry-source.server')
    ;(plugin as { setup: () => void }).setup()

    expect(state.value).toEqual({
      ready: true,
      source: {
        kind: 'custom',
        template: 'https://packages.corp/jfrog/ui/packages/npm:%2F%2F{encodedName}/{version}',
        label: 'packages.corp',
      },
    })
    expect(JSON.stringify(state.value)).not.toContain('secret-token-should-never-leak')
  })
})
