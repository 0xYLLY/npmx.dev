import { afterEach, expect, it, vi } from 'vite-plus/test'
import { createError } from 'h3'

const resolveHost = vi.fn()
vi.mock('#shared/utils/constants', () => ({ CACHE_MAX_AGE_ONE_DAY: 86_400 }))
vi.mock('#server/utils/image-proxy', () => ({
  isAllowedImageUrl: () => true,
  verifyImageUrl: () => true,
  resolveAndValidateHost: resolveHost,
}))

afterEach(() => {
  vi.unstubAllGlobals()
  vi.resetModules()
})

it('disables the image proxy before DNS resolution', async () => {
  vi.stubGlobal('defineEventHandler', (handler: unknown) => handler)
  vi.stubGlobal('useRuntimeConfig', () => ({
    public: { airgap: true },
    imageProxySecret: 'fixture',
  }))
  const { default: handler } = await import('../../../server/api/registry/image-proxy/index.get')
  const event = { path: '/api/registry/image-proxy?url=https://image.example/a.png&sig=test' }
  await expect(handler(event as never)).rejects.toMatchObject({ statusCode: 404 })
  expect(resolveHost).not.toHaveBeenCalled()
})

it.each([true, false])('guards OAuth startup and routes when airgap=%s', async airgap => {
  const init = vi.fn()
  const hook = vi.fn()
  vi.stubGlobal('useRuntimeConfig', () => ({ public: { airgap } }))
  vi.stubGlobal('defineNitroPlugin', (install: (app: unknown) => void) =>
    install({ hooks: { hook } }),
  )
  vi.stubGlobal('getNodeOAuthClient', init)
  const { default: installed } = await import('../../../server/plugins/oauth-client')
  await installed
  expect(init).toHaveBeenCalledTimes(airgap ? 0 : 1)
  expect(hook).toHaveBeenCalledTimes(airgap ? 0 : 1)

  vi.stubGlobal('defineEventHandler', (handler: unknown) => handler)
  vi.stubGlobal('createError', createError)
  vi.stubGlobal('getRequestURL', (path: string) => new URL(path, 'https://app.example'))
  const { default: guard } = await import('../../../server/middleware/airgap')
  for (const path of [
    '/api/auth/atproto',
    '/api/atproto/pds-users',
    '/api/social/like',
    '/api/leaderboard/likes',
    '/api/registry/badge/vulnerabilities/demo',
    '/api/registry/badge/downloads-week/demo',
    '/oauth-client-metadata.json',
    '/.well-known/jwks.json',
  ]) {
    const [result] = await Promise.allSettled([Promise.resolve().then(() => guard(path as never))])
    expect(result).toMatchObject(
      airgap
        ? { status: 'rejected', reason: { statusCode: 404 } }
        : { status: 'fulfilled', value: undefined },
    )
  }
  expect(guard('/api/registry/package-meta/demo' as never)).toBeUndefined()
})
