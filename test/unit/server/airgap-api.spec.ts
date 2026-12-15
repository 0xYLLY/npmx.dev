import { beforeEach, describe, expect, it, vi } from 'vite-plus/test'
import type { H3Event } from 'h3'

const { registryFetch, getInventoryStatus } = vi.hoisted(() => ({
  registryFetch: vi.fn(),
  getInventoryStatus: vi.fn(),
}))
vi.mock('~~/modules/runtime/airgap/server/catalog', () => ({ getInventoryStatus }))
vi.mock('~~/modules/runtime/airgap/server/registry-client', () => ({ registryFetch }))

const config = { public: { airgap: true }, airgapAdvisoryPath: '' }
const event = {} as H3Event
const fetchPackage = vi.fn()
const readBody = vi.fn()
const setHeader = vi.fn()
const hasItem = vi.fn()
vi.stubGlobal('defineEventHandler', (handler: unknown) => handler)
vi.stubGlobal('useRuntimeConfig', () => config)
vi.stubGlobal('createError', (error: unknown) => error)
vi.stubGlobal('setResponseHeader', setHeader)
vi.stubGlobal('useStorage', () => ({ hasItem }))
vi.stubGlobal('readBody', readBody)
vi.stubGlobal('fetchNpmPackage', fetchPackage)

const { default: status } = await import('#server/api/airgap/status.get')
const { default: coverage } = await import('#server/api/airgap/coverage.post')

beforeEach(() => {
  vi.resetAllMocks()
  config.public.airgap = true
  hasItem.mockResolvedValue(false)
  getInventoryStatus.mockResolvedValue({
    state: 'ready',
    updatedAt: null,
    count: 4,
    path: 'private',
  })
})

describe('airgap endpoints', () => {
  it('does no work in connected mode', async () => {
    config.public.airgap = false
    await expect(status(event)).rejects.toMatchObject({ statusCode: 404 })
    await expect(coverage(event)).rejects.toMatchObject({ statusCode: 404 })
    expect(registryFetch).not.toHaveBeenCalled()
    expect(readBody).not.toHaveBeenCalled()
    expect(getInventoryStatus).not.toHaveBeenCalled()
  })

  it.each([
    [200, 'ok'],
    [401, 'denied'],
    [403, 'denied'],
    [404, 'unsupported'],
    [405, 'unsupported'],
    [503, 'unreachable'],
  ] as const)('classifies ping %i without leaking upstream data', async (code, expected) => {
    registryFetch.mockResolvedValue(new Response('private', { status: code }))
    const result = await status(event)
    expect(registryFetch).toHaveBeenCalledWith(
      'https://registry.npmjs.org/-/ping',
      expect.any(Object),
    )
    expect(result).toMatchObject({
      registry: expected,
      cache: 'readable',
      inventory: { state: 'ready', count: 4 },
      advisory: { state: 'disabled' },
    })
    expect(JSON.stringify(result)).not.toContain('private')
    expect(setHeader).toHaveBeenCalledWith(event, 'cache-control', 'no-store')
  })

  it('reports failures independently', async () => {
    registryFetch.mockRejectedValue(new Error('private'))
    getInventoryStatus.mockRejectedValue(new Error('private'))
    hasItem.mockRejectedValue(new Error('private'))
    expect(await status(event)).toMatchObject({
      registry: 'unreachable',
      cache: 'unavailable',
      inventory: { state: 'unavailable' },
    })
  })

  it('rejects destination overrides and unsafe names before fetching metadata', async () => {
    for (const body of [
      { packageName: 'https://example.invalid' },
      { packageName: '@scope/..' },
      { packageName: 'root', version: 'file:../somewhere' },
      { packageName: 'root', registry: 'https://example.invalid' },
    ]) {
      readBody.mockResolvedValue(body)
      await expect(coverage(event)).rejects.toMatchObject({ statusCode: 400 })
    }
    expect(fetchPackage).not.toHaveBeenCalled()
  })

  it('defaults to latest and only returns the relevant manifest fields', async () => {
    readBody.mockResolvedValue({ packageName: '@sample/root' })
    fetchPackage.mockResolvedValue({
      'dist-tags': { latest: '1.0.0' },
      'versions': { '1.0.0': { dist: { tarball: 'private' } } },
    })
    const report = await coverage(event)
    expect(report).toMatchObject({
      issues: [],
      packages: [{ name: '@sample/root', version: '1.0.0', advisory: null }],
    })
    expect(JSON.stringify(report)).not.toContain('private')
  })
})
