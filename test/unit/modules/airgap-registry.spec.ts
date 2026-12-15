import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test'
import { createError } from 'h3'
import { encodePackageName } from '#shared/utils/npm'

const base = 'https://registry.example/repository/npm'
const publicRegistry = 'https://registry.npmjs.org'
const archive = '/@scope/pkg/-/pkg-1.0.0.tgz'
const network = vi.fn<typeof fetch>()
const config = { registryUrl: base, registryToken: 'fixture', availabilityDir: '' }
const searchCatalog = vi.fn()
const rememberPackument = vi.fn(async () => {})
vi.mock('../../../modules/runtime/airgap/server/catalog', () => ({
  searchCatalog,
  rememberPackument,
}))

beforeEach(() => {
  vi.stubGlobal('fetch', network)
  vi.stubGlobal('useRuntimeConfig', () => config)
  vi.stubGlobal('createError', createError)
  vi.stubGlobal('encodePackageName', encodePackageName)
})

afterEach(() => {
  config.registryUrl = base
  config.registryToken = 'fixture'
  vi.unstubAllGlobals()
  vi.resetModules()
  vi.resetAllMocks()
})

describe('registry client', () => {
  it.each([publicRegistry, base])('confines tarballs from %s to the repository', async origin => {
    const { registryFetch } = await import('../../../modules/runtime/airgap/server/registry-client')
    network.mockResolvedValue(new Response('archive', { headers: { 'set-cookie': 'ignored' } }))
    const controller = new AbortController()
    const response = await registryFetch(origin + archive, {
      signal: controller.signal,
      headers: { cookie: 'ignored', authorization: 'ignored', accept: 'text/html' },
      redirect: 'follow',
    })
    expect(await response.text()).toBe('archive')
    expect(response.headers.has('set-cookie')).toBe(false)
    const [url, options] = network.mock.calls[0]!
    expect(url).toBe(base + archive)
    expect(options).toMatchObject({ redirect: 'error', credentials: 'omit' })
    expect(Object.fromEntries(new Headers(options?.headers))).toEqual({
      accept: 'application/octet-stream',
      authorization: 'Bearer fixture',
    })
    controller.abort()
    expect(options?.signal?.aborted).toBe(true)
  })

  it('supports a configured loopback probe without adding an empty token', async () => {
    config.registryUrl = 'http://127.0.0.1:8080/repo/'
    config.registryToken = ''
    network.mockResolvedValue(new Response('{}'))
    const { registryFetch } = await import('../../../modules/runtime/airgap/server/registry-client')
    await registryFetch(`${publicRegistry}/-/ping`)
    const [url, init] = network.mock.calls[0]!
    expect(url).toBe(`${config.registryUrl}-/ping`)
    expect(new Headers(init?.headers).has('authorization')).toBe(false)
  })

  it('rejects invalid bases, ambiguous paths, other repositories, APIs and writes before fetch', async () => {
    const { registryFetch, registryBaseUrl } =
      await import('../../../modules/runtime/airgap/server/registry-client')
    for (const url of [
      '',
      'https://user:pass@registry.example',
      'file:///repo',
      publicRegistry,
      `${base}?x=1`,
    ]) {
      config.registryUrl = url
      expect(registryBaseUrl).toThrow('NUXT_REGISTRY_URL')
    }
    config.registryUrl = base
    for (const url of [
      'http://registry.npmjs.org',
      'https://registry.npmjs.org:8443',
      'https://registry.example/elsewhere',
      'https://registry.example:444/repository/npm',
      'https://user@registry.example/repository/npm',
      'http://localhost:8080',
      `${base}-other`,
      `${base}/../npm`,
      `${base}/%2e%2e/npm`,
      `${base}/%252e%252e`,
    ]) {
      await expect(registryFetch(url + archive)).rejects.toMatchObject({ statusCode: 400 })
    }
    for (const path of [
      '/-/whoami',
      '/demo',
      '/demo/-/file.txt',
      '/demo/-/other-1.tgz',
      archive + '?x=1',
    ]) {
      await expect(registryFetch(base + path)).rejects.toMatchObject({ statusCode: 400 })
    }
    await expect(registryFetch(base + archive, { method: 'PUT' })).rejects.toMatchObject({
      statusCode: 400,
    })
    expect(network).not.toHaveBeenCalled()
  })

  it('redacts errors, redirects and oversized responses', async () => {
    const { registryFetch } = await import('../../../modules/runtime/airgap/server/registry-client')
    network
      .mockRejectedValueOnce(new Error('sensitive'))
      .mockResolvedValueOnce(Response.redirect('https://outside.example'))
      .mockResolvedValueOnce(new Response('sensitive', { status: 403 }))
      .mockResolvedValueOnce(
        new Response('sensitive', { headers: { 'content-length': '999999999' } }),
      )
    await expect(registryFetch(base + archive)).rejects.toMatchObject({
      message: 'Registry request failed',
    })
    for (const status of [502, 403, 413]) {
      const response = await registryFetch(base + archive)
      expect(response.status).toBe(status)
      expect(response.headers.has('location')).toBe(false)
      expect(await response.text()).toBe('')
    }
  })

  it('counts actual bytes and releases capacity after failed reads', async () => {
    const { registryFetch } = await import('../../../modules/runtime/airgap/server/registry-client')
    const chunk = new Uint8Array(1024 * 1024)
    network.mockResolvedValueOnce(
      new Response(
        new ReadableStream({
          pull(controller) {
            controller.enqueue(chunk)
          },
        }),
        { headers: { 'content-length': '1' } },
      ),
    )
    expect((await registryFetch(base + archive)).status).toBe(413)

    let finish!: () => void
    const pending = new Promise<void>(resolve => {
      finish = resolve
    })
    network.mockImplementation(async () => {
      await pending
      return new Response('{}')
    })
    network.mockClear()
    const active = Array.from({ length: 20 }, () => registryFetch(base + '/-/ping'))
    expect(network).toHaveBeenCalledTimes(16)
    const queued = Array.from({ length: 60 }, () => registryFetch(base + archive))
    await expect(registryFetch(base + archive)).rejects.toMatchObject({ statusCode: 503 })
    finish()
    expect((await Promise.all(active)).every(response => response.ok)).toBe(true)
    await Promise.all(queued)
    expect(network).toHaveBeenCalledTimes(80)
    expect((await registryFetch(base + archive)).ok).toBe(true)
  })

  it('applies a total deadline to metadata and archive reads', async () => {
    const { registryFetch } = await import('../../../modules/runtime/airgap/server/registry-client')
    const deadline = vi.spyOn(AbortSignal, 'timeout').mockImplementation(() => AbortSignal.abort())
    try {
      network.mockImplementation(async (_, init) => {
        init?.signal?.throwIfAborted()
        return new Response('{}')
      })
      await expect(registryFetch(base + '/-/ping')).rejects.toMatchObject({ statusCode: 504 })
      await expect(registryFetch(base + archive)).rejects.toMatchObject({ statusCode: 504 })
      expect(deadline.mock.calls).toEqual([[15_000], [30_000]])
    } finally {
      deadline.mockRestore()
    }
  })

  it('bounds bytes across concurrent reads even when each body fits', async () => {
    const { registryFetch } = await import('../../../modules/runtime/airgap/server/registry-client')
    const chunk = new Uint8Array(1024 * 1024)
    const streams: ReadableStreamDefaultController<Uint8Array>[] = []
    network.mockImplementation(
      async () =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              streams.push(controller)
              for (let i = 0; i < 64; i++) controller.enqueue(chunk)
            },
          }),
        ),
    )
    const first = registryFetch(base + archive)
    const second = registryFetch(base + archive)
    // Both readers have reached 64 MiB and are waiting for the next chunk.
    await vi.waitFor(() => expect(streams.map(stream => stream.desiredSize)).toEqual([1, 1]))
    network.mockResolvedValueOnce(new Response('overflow'))
    expect((await registryFetch(base + archive)).status).toBe(503)
    for (const stream of streams) stream.error(new Error('fixture closed'))
    const results = await Promise.allSettled([first, second])
    expect(results.map(result => result.status)).toEqual(['rejected', 'rejected'])
  })

  it('confines native registrySearch to the repository search endpoint and sanitizes inputs', async () => {
    const { registrySearch } =
      await import('../../../modules/runtime/airgap/server/registry-client')
    const timeoutSpy = vi.spyOn(AbortSignal, 'timeout')
    try {
      network.mockResolvedValueOnce(Response.json({ objects: [], total: 0 }))
      const controller = new AbortController()
      const response = await registrySearch(
        { text: '  @corp/widget  ', size: 999, from: -5 },
        controller.signal,
      )
      expect(response.ok).toBe(true)
      expect(timeoutSpy).toHaveBeenCalledWith(10_000)
      const [url, options] = network.mock.calls[0]!
      expect(url).toBe(`${base}/-/v1/search?text=%40corp%2Fwidget&size=250&from=0`)
      expect(options).toMatchObject({ redirect: 'error', credentials: 'omit' })
      expect(Object.fromEntries(new Headers(options?.headers))).toEqual({
        accept: 'application/json',
        authorization: 'Bearer fixture',
      })
      controller.abort()
      expect(options?.signal?.aborted).toBe(true)

      for (const bad of ['', '   ', 'a'.repeat(257)]) {
        await expect(registrySearch({ text: bad, size: 20, from: 0 })).rejects.toMatchObject({
          statusCode: 400,
        })
      }

      network.mockRejectedValueOnce(new Error('sensitive'))
      await expect(registrySearch({ text: 'widget', size: 20, from: 0 })).rejects.toMatchObject({
        message: 'Registry request failed',
      })

      network.mockResolvedValueOnce(new Response('sensitive', { status: 403 }))
      const denied = await registrySearch({ text: 'widget', size: 20, from: 0 })
      expect(denied.status).toBe(403)
      expect(await denied.text()).toBe('')
    } finally {
      timeoutSpy.mockRestore()
    }
  })
})

async function proxy() {
  vi.stubGlobal('defineEventHandler', (handler: unknown) => handler)
  vi.stubGlobal('getRequestURL', (event: { url: URL }) => event.url)
  vi.stubGlobal('getRequestHeader', (event: { accept?: string }) => event.accept)
  vi.stubGlobal('setResponseHeader', vi.fn())
  vi.stubGlobal(
    'defineCachedFunction',
    (
      load: (...args: unknown[]) => Promise<unknown>,
      options: { getKey: (...args: unknown[]) => string },
    ) => {
      const cache = new Map<string, unknown>()
      return async (...args: unknown[]) => {
        const key = options.getKey(...args)
        if (!cache.has(key)) cache.set(key, await load(...args))
        return cache.get(key)
      }
    },
  )
  const { default: handler } =
    await import('../../../modules/runtime/airgap/server/registry-proxy.get')
  return (path: string, accept?: string) =>
    handler({ url: new URL(`https://app.example/_registry${path}`), accept } as never)
}

describe('registry proxy', () => {
  const metadata = {
    'name': '@scope/pkg',
    'versions': { '1.0.0': { version: '1.0.0' } },
    'dist-tags': { latest: '1.0.0' },
  }
  const abbreviated = 'application/vnd.npm.install-v1+json'

  it('separates install and full metadata while sharing scoped spellings and local version reads', async () => {
    const get = await proxy()
    network
      .mockResolvedValueOnce(Response.json(metadata))
      .mockResolvedValueOnce(Response.json({ ...metadata, readme: 'full' }))
    expect(await get('/@scope%2fpkg', abbreviated)).toEqual(metadata)
    expect(await get('/%40scope/pkg')).toHaveProperty('readme', 'full')
    expect(rememberPackument).toHaveBeenCalledTimes(2)
    expect(await get('/@scope/pkg/latest')).toEqual({ version: '1.0.0' })
    expect(await get('/@scope/pkg', abbreviated)).toEqual(metadata)
    expect(
      network.mock.calls.map(([url, init]) => [url, new Headers(init?.headers).get('accept')]),
    ).toEqual([
      [`${base}/@scope%2Fpkg`, abbreviated],
      [`${base}/@scope%2Fpkg`, 'application/json'],
    ])
  })

  it('falls back to the full cache when install metadata is unavailable', async () => {
    const get = await proxy()
    network
      .mockResolvedValueOnce(new Response(null, { status: 406 }))
      .mockResolvedValueOnce(Response.json(metadata))
    expect(await get('/@scope/pkg', abbreviated)).toEqual(metadata)
    expect(await get('/@scope/pkg')).toEqual(metadata)
    expect(network).toHaveBeenCalledTimes(2)
  })

  it('discards invalid metadata without exposing registry error bodies', async () => {
    const get = await proxy()
    network
      .mockResolvedValueOnce(new Response('sensitive invalid json'))
      .mockResolvedValueOnce(Response.json({ error: 'sensitive details' }))
    await expect(get('/@scope/pkg', abbreviated)).rejects.toMatchObject({
      statusCode: 502,
      message: 'Registry request failed',
    })
    expect(network).toHaveBeenCalledTimes(2)
  })

  it('rejects unsupported paths and serves only local search and scoped archive reads', async () => {
    const get = await proxy()
    for (const path of [
      '/-/whoami',
      '/-/org/demo/package',
      '/@scope',
      '/%ff',
      '/a/%252f/b',
      '/pkg/-/wrong.tgz',
    ]) {
      await expect(get(path)).rejects.toMatchObject({ statusCode: 404 })
    }
    await get('/-/v1/search?text=demo')
    expect(searchCatalog).toHaveBeenCalledWith(
      expect.any(URLSearchParams),
      expect.any(Function),
      base,
      '',
      expect.any(Function),
    )
    expect(network).not.toHaveBeenCalled()
    network.mockResolvedValueOnce(new Response('archive'))
    const result = await get(archive + '?ignored=1')
    expect(result).toBeInstanceOf(Response)
    expect(await (result as Response).text()).toBe('archive')
    expect(network.mock.calls[0]?.[0]).toBe(base + archive)
  })
})
