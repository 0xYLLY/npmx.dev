import { expect, test } from './test-utils'
import type { Page } from '@playwright/test'

// A direct visit embeds the server-rendered tree in the Nuxt payload. Enter via
// the package's Code link so Playwright can intercept the root and child slices.
async function mockLazyTree(page: Page, failFirst = false) {
  const requests: string[] = []
  const pkg = { package: 'vue', version: '3.5.27' }
  let failed = false
  await page.route('**/api/registry/files/vue/v/3.5.27*', async route => {
    const url = new URL(route.request().url())
    requests.push(url.pathname + url.search)
    if (url.searchParams.get('dir') === 'lib') {
      if (failFirst && !failed) {
        failed = true
        await route.fulfill({
          status: 404,
          json: { statusCode: 404, message: 'Directory unavailable' },
        })
        return
      }
      await route.fulfill({
        json: { ...pkg, tree: [{ name: 'nested.mjs', type: 'file', size: 128 }] },
      })
      return
    }
    await route.fulfill({ json: { ...pkg, tree: [{ name: 'lib', type: 'directory', size: 128 }] } })
  })
  await page.locator('nav a[href^="/package-code/vue/v/3.5.27"]').click()
  const sidebar = page.locator('#code-page-container aside')
  const folder = sidebar.getByRole('button', { name: 'lib', exact: true })
  const child = sidebar.getByRole('link', { name: 'nested.mjs', exact: true })
  await expect(folder).toBeVisible()
  return { requests, folder, child }
}

test.describe('Package Code Viewer', () => {
  test('/package-code/empathic/v/2.0.0 loads correctly', async ({ page, goto }) => {
    await goto('/package-code/empathic/v/2.0.0', { waitUntil: 'domcontentloaded' })

    // Verify page heading or package name container
    await expect(page.locator('h1')).toContainText('empathic')

    // Verify the specific version is rendered
    await expect(
      page.locator('[data-testid="version-selector-button"]').locator('text=2.0.0'),
    ).toBeVisible()

    const codePage = page.locator('#code-page-container')

    await expect(
      codePage.locator('aside').getByRole('link', { name: 'package.json', exact: true }),
    ).toBeVisible()

    const directoryListing = codePage.getByRole('table')
    await expect(directoryListing).toBeVisible()

    await expect(
      directoryListing.locator('a[href="/package-code/empathic/v/2.0.0/package.json"]'),
    ).toBeVisible()
  })

  test('lazy-loads directory slices when expanding folders in the sidebar', async ({
    page,
    goto,
  }) => {
    await goto('/package/vue/v/3.5.27', { waitUntil: 'hydration' })
    const { requests, folder, child } = await mockLazyTree(page)
    expect(requests).toEqual(['/api/registry/files/vue/v/3.5.27'])
    await expect(child).toHaveCount(0)

    await folder.click()
    await expect(child).toBeVisible()
    expect(requests).toEqual([
      '/api/registry/files/vue/v/3.5.27',
      '/api/registry/files/vue/v/3.5.27?dir=lib',
    ])
  })

  test('collapses a folder when lazy loading fails and retries on the next click', async ({
    page,
    goto,
  }) => {
    await goto('/package/vue/v/3.5.27', { waitUntil: 'hydration' })
    const { requests, folder, child } = await mockLazyTree(page, true)

    await folder.click()
    await expect.poll(() => requests.length).toBe(2)
    await expect(folder).not.toHaveAttribute('aria-busy', 'true')
    await expect(child).toHaveCount(0)

    await folder.click()
    await expect(child).toBeVisible()
    expect(requests).toEqual([
      '/api/registry/files/vue/v/3.5.27',
      '/api/registry/files/vue/v/3.5.27?dir=lib',
      '/api/registry/files/vue/v/3.5.27?dir=lib',
    ])
    await expect(folder).not.toHaveAttribute('aria-busy', 'true')
  })
})
