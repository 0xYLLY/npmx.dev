import { expect, it } from 'vite-plus/test'
import { ValiError } from 'valibot'
import { parseBuildIndex, publicNameIndex } from '../../../modules/runtime/airgap/build-index'

it('accepts name-only entries and strips unrelated metadata from the image', () => {
  const entries = parseBuildIndex('[{"name":"@example/lib","extra":true}]')
  expect(entries).toEqual(publicNameIndex(['@example/lib']))
  expect(entries[0]).toMatchObject({ version: '', weeklyDownloads: 0, keywords: [] })
  expect(entries[0]).not.toHaveProperty('extra')
})

it('rejects a malformed index during the build', () => {
  expect(() => parseBuildIndex('[{"name":"lib","keywords":"oops"}]')).toThrow(ValiError)
  expect(() => parseBuildIndex('[{"version":"1.0.0"}]')).toThrow(ValiError)
})
