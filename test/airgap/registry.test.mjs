import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'
import { gunzipSync } from 'node:zlib'
import { npmHighImpact } from 'npm-high-impact'
import { archive, code, hits, latest, readme, scoped, startRegistry } from './registry.mjs'

test('the locked index supplies the sparse search fixtures', () => {
  const matches = npmHighImpact.filter(name => name.includes('vite-plugin'))
  assert.ok(matches.length > 10 * hits.length)
  for (const name of [...hits, 'vite-plugin-pwa']) assert.ok(matches.includes(name))
})

test('the fixture requires auth for metadata and package bytes', async t => {
  const registry = await startRegistry()
  t.after(registry.close)
  const headers = { authorization: `Bearer ${registry.token}` }
  const url = registry.url + '/@fixture%2Fwidget'
  assert.equal((await fetch(url)).status, 401)
  assert.equal((await fetch(registry.url + '/vite-plugin-pwa', { headers })).status, 404)
  const pkg = await (await fetch(url, { headers })).json()
  assert.equal(pkg.name, scoped)
  assert.equal(pkg['dist-tags'].latest, latest)
  const { tarball, integrity } = pkg.versions[latest].dist
  assert.ok(tarball.startsWith(registry.url + '/'))
  assert.equal((await fetch(tarball)).status, 401)
  const bytes = Buffer.from(await (await fetch(tarball, { headers })).arrayBuffer())
  assert.deepEqual(bytes, archive(scoped, latest))
  assert.equal(integrity, 'sha512-' + createHash('sha512').update(bytes).digest('base64'))
  const tar = gunzipSync(bytes)
  for (const content of [
    'package/package.json',
    'package/README.md',
    readme,
    'package/index.js',
    code,
  ]) {
    assert.ok(tar.includes(content))
  }
})
