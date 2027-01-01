import { afterEach, describe, expect, it, vi } from 'vite-plus/test'

const { addPlugin, addServerHandler } = vi.hoisted(() => ({
  addPlugin: vi.fn(),
  addServerHandler: vi.fn(),
}))

vi.mock('nuxt/kit', () => ({
  defineNuxtModule: (definition: unknown) => definition,
  createResolver: () => ({ resolve: (path: string) => path }),
  addPlugin,
  addServerHandler,
  addServerPlugin: vi.fn(),
}))

const originalAirgap = process.env.NPMX_AIRGAP

afterEach(() => {
  if (originalAirgap === undefined) delete process.env.NPMX_AIRGAP
  else process.env.NPMX_AIRGAP = originalAirgap
  addPlugin.mockReset()
  addServerHandler.mockReset()
  vi.resetModules()
})

describe('airgap module route rules', () => {
  it('removes /package ISR payload rules while preserving API packument rules', async () => {
    process.env.NPMX_AIRGAP = 'true'
    const { default: airgapModule } = await import('../../../modules/airgap')

    const routeRules: Record<string, unknown> = {
      '/_v/script': { proxy: 'https://vercel.example' },
      '/_avatar/**': { proxy: 'https://www.gravatar.com/avatar/**' },
      '/package/**': { isr: { expiration: 300 } },
      '/package/:name/_payload.json': { isr: { expiration: 300 } },
      '/package/:org/:name/_payload.json': { isr: { expiration: 300 } },
      '/api/registry/packument/**': { isr: { expiration: 300 } },
    }

    const fakeNuxt = {
      options: {
        _prepare: true,
        rootDir: process.cwd(),
        runtimeConfig: { public: { airgap: false, algolia: {} } },
        routeRules,
        nitro: {},
      },
      hook: vi.fn(),
    }

    await (
      airgapModule as unknown as { setup: (_: unknown, nuxt: unknown) => Promise<void> }
    ).setup({}, fakeNuxt)

    expect(routeRules).not.toHaveProperty('/_v/script')
    expect(routeRules).not.toHaveProperty('/_avatar/**')
    expect(routeRules).not.toHaveProperty('/package/**')
    expect(routeRules).not.toHaveProperty('/package/:name/_payload.json')
    expect(routeRules).not.toHaveProperty('/package/:org/:name/_payload.json')
    expect(routeRules).toHaveProperty('/api/registry/packument/**')
    expect(addServerHandler).toHaveBeenCalledWith({
      route: '/_airgap/source',
      method: 'get',
      handler: './runtime/airgap/server/source.get',
    })
    expect(addPlugin).toHaveBeenCalledWith('./runtime/airgap/app/registry-source.server')
  })
})
