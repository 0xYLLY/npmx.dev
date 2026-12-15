import { afterEach, describe, expect, it, vi } from 'vite-plus/test'
import { resolveOutbound } from '../../../modules/runtime/airgap/outbound'

const origin = 'https://app.example:8443'
const registry = 'https://registry.example/repo'

afterEach(() => {
  vi.unstubAllGlobals()
  vi.resetModules()
})

describe('resolveOutbound', () => {
  it('allows local paths and the exact browser origin', () => {
    expect(resolveOutbound('/api/registry/readme/vue')).toEqual({ kind: 'pass' })
    expect(resolveOutbound('./vue', origin)).toEqual({ kind: 'pass' })
    expect(resolveOutbound(`${origin}/x`, origin)).toEqual({ kind: 'pass' })
    expect(resolveOutbound(`${origin}/x`)).toEqual({ kind: 'block' })
  })

  it.each([
    ['https://registry.npmjs.org/@scope%2fpkg?x=1', '/_registry/@scope%2fpkg?x=1'],
    ['https://npm.antfu.dev/versions/pkg?metadata=true', '/_meta/versions/pkg?metadata=true'],
    ['https://cdn.jsdelivr.net/npm/pkg', '/_jsdelivr/cdn/npm/pkg'],
    ['https://data.jsdelivr.com/v1/pkg', '/_jsdelivr/data/v1/pkg'],
  ])('maps %s onto an application route', (url, path) => {
    expect(resolveOutbound(url)).toEqual({ kind: 'rewrite', url: path })
  })

  it.each([
    'http://app.example:8443',
    'https://app.example',
    'https://app.example:8444',
    'http://registry.npmjs.org/demo',
    'https://registry.npmjs.org:444/demo',
    'https://user@registry.npmjs.org/demo',
    'https://user@app.example:8443',
    'http://localhost:3000',
    'http://127.1',
    'http://[::1]',
    registry,
    '//outside.example/path',
    '/\\outside.example/path',
    ' //outside.example',
    'data:text/html,hi',
    'file:///demo',
    'blob:https://app.example:8443/id',
  ])('rejects %s', url => {
    expect(resolveOutbound(url, origin)).toEqual({ kind: 'block' })
    expect(resolveOutbound(url)).toEqual({ kind: 'block' })
  })
})

describe('outbound fetch plugins', () => {
  it('routes Request objects through Nitro with their effective metadata and blocks direct egress', async () => {
    const network = vi.fn()
    const localFetch = vi.fn<typeof fetch>().mockResolvedValue(new Response())
    vi.stubGlobal('fetch', network)
    vi.stubGlobal('useRuntimeConfig', () => ({ registryUrl: registry }))
    vi.stubGlobal('defineNitroPlugin', (install: (app: unknown) => void) => install({ localFetch }))
    await import('../../../modules/runtime/airgap/server/outbound-fetch')

    const controller = new AbortController()
    const request = new Request('https://registry.npmjs.org/demo', {
      method: 'HEAD',
      headers: { accept: 'application/json' },
      signal: controller.signal,
    })
    await fetch(request, { headers: { accept: 'test' }, redirect: 'follow' })
    const [path, options] = localFetch.mock.calls[0]!
    expect(path).toBe('/_registry/demo')
    expect(options).toMatchObject({ method: 'HEAD', redirect: 'error' })
    expect(new Headers(options?.headers).get('accept')).toBe('test')
    controller.abort()
    expect(options?.signal?.aborted).toBe(true)
    await expect(fetch(request)).rejects.toMatchObject({ name: 'AbortError' })
    await expect(fetch(registry)).rejects.toThrow('blocked')
    expect(localFetch).toHaveBeenCalledTimes(1)
    expect(network).not.toHaveBeenCalled()
  })

  it('pins browser rewrites to the application origin and refuses redirects', async () => {
    const network = vi.fn<typeof fetch>().mockResolvedValue(new Response())
    const browser = { fetch: network as typeof fetch, location: new URL(origin) }
    vi.stubGlobal('window', browser)
    vi.stubGlobal('defineNuxtPlugin', (plugin: { setup: () => void }) => plugin.setup())
    await import('../../../modules/runtime/airgap/app/outbound-fetch.client')

    await browser.fetch(
      new Request('https://registry.npmjs.org/demo', {
        method: 'HEAD',
        headers: { accept: 'test' },
      }),
    )
    const [request, init] = network.mock.calls[0]!
    expect(request).toMatchObject({ url: `${origin}/_registry/demo`, method: 'HEAD' })
    expect((request as Request).headers.get('accept')).toBe('test')
    expect(init?.redirect).toBe('error')
    await browser.fetch('/api/example', { redirect: 'follow' })
    expect(network.mock.calls[1]?.[1]?.redirect).toBe('error')
    await expect(browser.fetch('http://localhost:1234')).rejects.toThrow('blocked')
    expect(network).toHaveBeenCalledTimes(2)
  })
})
