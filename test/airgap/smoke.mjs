import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { networkInterfaces } from 'node:os'
import { setTimeout as delay } from 'node:timers/promises'
import { archive, code, hits, latest, readme, scoped, startRegistry } from './registry.mjs'

// Only run inside the image via deploy/airgap/smoke.sh.
assert.ok(
  Object.values(networkInterfaces())
    .flat()
    .every(address => address.internal),
  'Expected a network namespace with only loopback',
)
const registry = await startRegistry()
const origin = 'http://127.0.0.1:3000'
const env = {
  ...process.env,
  HOST: '127.0.0.1',
  NUXT_REGISTRY_URL: registry.url,
  NUXT_REGISTRY_TOKEN: registry.token,
  NUXT_SESSION_PASSWORD: randomBytes(32).toString('hex'),
  NUXT_IMAGE_PROXY_SECRET: randomBytes(32).toString('hex'),
  NUXT_AVAILABILITY_DIR: '/tmp/availability',
}

async function request(path, status = 200) {
  const response = await fetch(origin + path, {
    signal: AbortSignal.timeout(15000),
    redirect: 'manual',
  })
  assert.equal(response.status, status, `${path} returned ${response.status}`)
  const data = Buffer.from(await response.arrayBuffer())
  assert.ok(!data.includes(registry.token), 'Registry token in response')
  return data
}

async function json(path) {
  return JSON.parse(await request(path))
}

async function withServer(check) {
  const child = spawn(process.execPath, ['.output/server/index.mjs'], { env, stdio: 'inherit' })
  const exited = once(child, 'exit')
  try {
    for (let attempt = 0; attempt < 120; attempt++) {
      assert.equal(child.exitCode, null, 'Nitro exited during startup')
      try {
        await request('/_airgap/live')
        break
      } catch (error) {
        if (error.cause?.code !== 'ECONNREFUSED') throw error
        await delay(250)
      }
    }
    await request('/_airgap/ready')
    await check()
  } finally {
    child.kill('SIGKILL')
    await exited
  }
}

// Exercise the real name index with most matches absent. A query equal to a
// package name alone could succeed via the fallback even with an empty index.
async function pages() {
  const names = []
  for (let from = 0; from <= hits.length; from++) {
    const { objects } = await json(`/_registry/-/v1/search?text=vite-plugin&size=1&from=${from}`)
    assert.equal(objects.length, from < hits.length ? 1 : 0)
    for (const item of objects) {
      assert.equal(item.package.version, latest)
      names.push(item.package.name)
    }
  }
  assert.deepEqual(names.toSorted(), hits.toSorted())
  // More matches than the registry lookup budget, with only one available.
  const sparse = await json('/_registry/-/v1/search?text=vue&size=2&from=0')
  assert.deepEqual(
    sparse.objects.map(item => item.package.name),
    ['vue'],
  )
  return names
}

async function packageChecks() {
  assert.deepEqual(await json('/_airgap/source'), {
    source: {
      kind: 'registry',
      baseUrl: registry.url,
      label: '127.0.0.1',
    },
  })
  const pkg = `${scoped}/v/${latest}`
  assert.equal((await json('/_registry/@fixture%2Fwidget/latest')).version, latest)
  assert.equal((await json(`/_meta/${scoped}@1.0.0`)).version, '1.0.0')
  assert.deepEqual((await json(`/_meta/versions/${scoped}`)).versions, ['1.0.0', latest])
  await request(`/_registry/${scoped}/9.9.9`, 404)
  assert.equal((await json(`/api/registry/readme/markdown/${pkg}`)).markdown, readme)
  const files = await json(`/api/registry/files/${pkg}`)
  assert.ok(files.tree.some(file => file.name === 'index.js'))
  const file = await json(`/api/registry/file/${pkg}/index.js`)
  assert.equal(file.content, code)
  assert.match(file.html, /answer/)
  for (const name of ['vue', scoped]) {
    const filename = `${name.split('/').at(-1)}-${latest}.tgz`
    const bytes = archive(name, latest)
    assert.deepEqual(await request(`/_registry/${name}/-/${filename}`), bytes)
    assert.deepEqual(await request(`/_download/${name}/v/${latest}`), bytes)
  }
}

try {
  let cold
  await withServer(async () => {
    cold = await pages()
    assert.ok(
      registry.requests.some(({ path }) => path === '/npm/vite-plugin-pwa'),
      'Expected an unavailable candidate to be checked',
    )
    await packageChecks()
  })

  const before = registry.requests.length
  await withServer(async () => {
    assert.deepEqual(await pages(), cold)
    // Discovered scoped package remains searchable by partial name across restarts.
    const partial = await json('/_registry/-/v1/search?text=widget&size=5&from=0')
    assert.deepEqual(
      partial.objects.map(item => item.package.name),
      [scoped],
    )
  })
  const warm = registry.requests.slice(before)
  assert.ok(
    !warm.some(({ path }) => path === '/npm/vite-plugin-pwa'),
    'Restart did not reuse negative availability records',
  )
  assert.ok(
    registry.requests.every(({ authorized }) => authorized),
    'Missing registry authentication',
  )
  process.stdout.write('Airgap smoke passed, including a warm restart.\n')
} finally {
  registry.close()
}
