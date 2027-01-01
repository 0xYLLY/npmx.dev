import { mockNuxtImport, mountSuspended, registerEndpoint } from '@nuxt/test-utils/runtime'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test'
import { flushPromises, type VueWrapper } from '@vue/test-utils'
import {
  AIRGAP_REGISTRY_SOURCE_STATE_KEY,
  type AirgapRegistrySource,
  type AirgapRegistrySourceState,
} from '#shared/utils/registry-source'
import PackageHeader from '~/components/Package/Header.vue'

const { mockUsePackageRoute } = vi.hoisted(() => ({
  mockUsePackageRoute: vi.fn(),
}))

mockNuxtImport('usePackageRoute', () => mockUsePackageRoute)

let airgapSourceHandler: () => { source: AirgapRegistrySource | null } = () => ({ source: null })

registerEndpoint('/_airgap/source', () => airgapSourceHandler())

function setRoute({
  packageName = 'vue',
  requestedVersion = null as string | null,
  orgName = null as string | null,
} = {}) {
  mockUsePackageRoute.mockReturnValue({
    packageName: computed(() => packageName),
    requestedVersion: computed(() => requestedVersion),
    orgName: computed(() => orgName),
  })
}

const baseProps = {
  pkg: {
    'name': 'vue',
    'dist-tags': {},
    'versions': {},
  },
  resolvedVersion: '3.5.0',
  displayVersion: {
    _id: '1234567890',
    _npmVersion: '3.5.0',
    name: 'vue',
    version: '3.5.0',
    dist: {
      shasum: '1234567890',
      signatures: [],
      tarball: 'https://npmx.dev/package/vue/tarball',
    },
  },
  latestVersion: { version: '3.5.0', tags: [] },
  provenanceData: null,
  provenanceStatus: 'idle',
  page: 'docs' as const,
  versionUrlPattern: '/package/vue/v/{version}',
}

function mountHeader(packageName = 'vue') {
  return mountSuspended(PackageHeader, {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    props: { ...baseProps, pkg: { ...baseProps.pkg, name: packageName } } as any,
  })
}

describe('PackageHeader version display', () => {
  let wrapper: VueWrapper
  let originalAirgap: boolean

  beforeEach(() => {
    originalAirgap = useRuntimeConfig().public.airgap
    mockUsePackageRoute.mockReset()
    airgapSourceHandler = () => ({ source: null })
    useState<AirgapRegistrySourceState>(AIRGAP_REGISTRY_SOURCE_STATE_KEY).value = {
      ready: false,
      source: null,
    }
  })

  afterEach(() => {
    wrapper?.unmount()
    vi.restoreAllMocks()
    useRuntimeConfig().public.airgap = originalAirgap
    useState<AirgapRegistrySourceState>(AIRGAP_REGISTRY_SOURCE_STATE_KEY).value = {
      ready: false,
      source: null,
    }
  })

  it('hides the resolved version in the title when the URL has no explicit version', async () => {
    setRoute({ requestedVersion: null })

    wrapper = await mountHeader()

    // The <h1> title should show only the package name, not "@3.5.0"
    expect(wrapper.get('h1').text()).not.toContain('3.5.0')
    // The version copy button should not be rendered
    expect(wrapper.text()).not.toContain('Copy package version')
  })

  it('shows the resolved version in the title when the URL has an explicit version', async () => {
    setRoute({ requestedVersion: '3.5.0' })

    wrapper = await mountHeader()

    expect(wrapper.get('h1').text()).toContain('3.5.0')
    expect(wrapper.text()).toContain('Copy package version')
  })

  it('renders separate copy buttons for the package name and the version', async () => {
    setRoute({ requestedVersion: '3.5.0' })

    wrapper = await mountHeader()

    const copyButtonLabels = wrapper
      .findAll('button')
      .map(b => b.text())
      .filter(text => text.includes('Copy package'))

    expect(copyButtonLabels.some(text => text.includes('Copy package name'))).toBe(true)
    expect(copyButtonLabels.some(text => text.includes('Copy package version'))).toBe(true)
  })

  it.each([
    { name: 'vue', orgName: null, requestedVersion: null },
    { name: '@corp/ui', orgName: 'corp', requestedVersion: 'latest' },
  ])(
    'copies the resolved spec for $name from the header and palette',
    async ({ name, orgName, requestedVersion }) => {
      const copied = vi.fn()
      vi.spyOn(navigator.clipboard, 'write').mockImplementation(async items => {
        copied(await (await items[0]!.getType('text/plain')).text())
      })
      vi.spyOn(document, 'execCommand').mockImplementation(command => {
        if (command === 'copy') copied((document.activeElement as HTMLTextAreaElement).value)
        return true
      })
      setRoute({ packageName: name, orgName, requestedVersion })
      wrapper = await mountHeader(name)

      await wrapper.get('button[aria-label="Copy package name and version"]').trigger('click')
      await vi.waitFor(() => expect(copied).toHaveBeenCalledWith(`${name}@3.5.0`))

      const palette = useCommandPalette()
      const copySpec = palette.contextCommands.value
        .flatMap(entry => entry.commands)
        .find(command => command.id === 'package-copy-spec')
      expect(copySpec).toBeDefined()
      await palette.resolveContextCommandAction(copySpec!.actionId)!()
      expect(copied).toHaveBeenCalledTimes(2)
      expect(copied).toHaveBeenLastCalledWith(`${name}@3.5.0`)
    },
  )

  it('shows the resolved version for a dist-tag request (e.g. /v/latest)', async () => {
    // requestedVersion is the raw URL segment ("latest"); resolvedVersion is the concrete number
    setRoute({ requestedVersion: 'latest' })

    wrapper = await mountHeader()

    expect(wrapper.get('h1').text()).toContain('3.5.0')
  })

  it('registers only the copy name command while the package and version are loading', async () => {
    setRoute()

    wrapper = await mountSuspended(PackageHeader, {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      props: { ...baseProps, pkg: null, resolvedVersion: null, displayVersion: null } as any,
    })

    const commandIds = useCommandPalette()
      .contextCommands.value.flatMap(entry => entry.commands)
      .map(command => command.id)
    expect(commandIds).toContain('package-copy-name')
    expect(commandIds).not.toContain('package-copy-version')
    expect(commandIds).not.toContain('package-copy-spec')
    expect(wrapper.find('button[aria-label="Copy package name and version"]').exists()).toBe(false)
  })

  it('renders the external npm arrow outside the heading without explicit version', async () => {
    setRoute({ requestedVersion: null })

    wrapper = await mountHeader()

    const h1Links = wrapper.get('h1').findAll('a')
    expect(h1Links).toHaveLength(0)

    const sourceArrow = wrapper.get('a[aria-label="View on npm"]')
    expect(sourceArrow.attributes('href')).toBe('https://www.npmjs.com/package/vue')
    expect(sourceArrow.attributes('target')).toBe('_blank')
    expect(sourceArrow.attributes('rel')).toBe('noopener noreferrer')
  })

  it('includes the resolved version on the external npm arrow when requested', async () => {
    setRoute({ requestedVersion: '3.5.0' })

    wrapper = await mountHeader()

    const sourceArrow = wrapper.get('a[aria-label="View on npm"]')
    expect(sourceArrow.attributes('href')).toBe('https://www.npmjs.com/package/vue/v/3.5.0')
  })

  it('links scoped packages to npmjs.com in connected mode', async () => {
    setRoute({ packageName: '@nuxt/kit', orgName: 'nuxt', requestedVersion: null })

    wrapper = await mountHeader('@nuxt/kit')

    const sourceArrow = wrapper.get('a[aria-label="View on npm"]')
    expect(sourceArrow.attributes('href')).toBe('https://www.npmjs.com/package/@nuxt/kit')
  })

  it('links the header and palette to the resolved Artifactory release on an unversioned route', async () => {
    useRuntimeConfig().public.airgap = true
    useState<AirgapRegistrySourceState>(AIRGAP_REGISTRY_SOURCE_STATE_KEY).value = {
      ready: true,
      source: {
        kind: 'artifactory',
        baseUrl: 'https://packages.example.corp/ui/packages/npm:%2F%2F',
        label: 'packages.example.corp',
      },
    }
    setRoute({ packageName: '@corp/ui', orgName: 'corp', requestedVersion: null })

    wrapper = await mountHeader('@corp/ui')

    const sourceArrow = wrapper.get('a[aria-label="View on packages.example.corp"]')
    expect(sourceArrow.attributes('title')).toBe('View on packages.example.corp')
    expect(sourceArrow.attributes('href')).toBe(
      'https://packages.example.corp/ui/packages/npm:%2F%2F@corp%2Fui/3.5.0',
    )

    const registryLink = useCommandPalette()
      .contextCommands.value.flatMap(entry => entry.commands)
      .find(command => command.id === 'package-link-registry')
    expect(registryLink?.href).toBe(sourceArrow.attributes('href'))
  })

  it('fetches /_airgap/source on a cold client-only load in airgap mode', async () => {
    useRuntimeConfig().public.airgap = true
    airgapSourceHandler = () => ({
      source: {
        kind: 'registry',
        baseUrl: 'https://registry.corp/npm',
        label: 'registry.corp',
      },
    })
    setRoute({ packageName: '@corp/ui', orgName: 'corp', requestedVersion: null })

    wrapper = await mountHeader('@corp/ui')
    await flushPromises()

    await vi.waitFor(() => {
      const sourceArrow = wrapper.get('a[aria-label="View on registry.corp"]')
      expect(sourceArrow.attributes('href')).toBe('https://registry.corp/npm/@corp%2Fui')
    })
  })

  it('hides the external arrow in airgap mode when source is unavailable', async () => {
    useRuntimeConfig().public.airgap = true
    useState<AirgapRegistrySourceState>(AIRGAP_REGISTRY_SOURCE_STATE_KEY).value = {
      ready: true,
      source: null,
    }
    setRoute({ packageName: 'vue', requestedVersion: null })

    wrapper = await mountHeader('vue')

    expect(wrapper.find('a[target="_blank"]').exists()).toBe(false)
  })
})
