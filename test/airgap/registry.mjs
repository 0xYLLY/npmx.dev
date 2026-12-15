import { createHash, randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { gzipSync } from 'node:zlib'

// Names from the lockfile's npm-high-impact index. All contents, versions,
// dates, credentials and download URLs are generated here without upstreams.
export const hits = ['vite-plugin-dts', 'vite-plugin-eslint', 'vite-plugin-wasm']
export const scoped = '@fixture/widget'
export const latest = '1.2.3'
export const readme = '# Synthetic package'
export const code = 'export const answer = 42'
const names = [...hits, 'vue', scoped]
const date = '2020-01-01T00:00:00.000Z'

// Minimal deterministic ustar. No host paths, owner names or timestamps.
function tarFile(path, text) {
  const data = Buffer.from(text)
  const header = Buffer.alloc(512)
  header.write(`package/${path}`)
  header.write('0000644', 100)
  header.write('0000000', 108)
  header.write('0000000', 116)
  header.write(data.length.toString(8).padStart(11, '0'), 124)
  header.write('00000000000', 136)
  header.write('        0', 148)
  header.write('ustar', 257)
  header.write('00', 263)
  const sum = header.reduce((total, byte) => total + byte, 0)
  header.write(sum.toString(8).padStart(6, '0') + '\0 ', 148)
  return [header, data, Buffer.alloc((512 - (data.length % 512)) % 512)]
}

export function archive(name, version) {
  return gzipSync(
    Buffer.concat([
      ...tarFile('package.json', JSON.stringify({ name, version, main: 'index.js' })),
      ...tarFile('README.md', readme),
      ...tarFile('index.js', code),
      Buffer.alloc(1024),
    ]),
  )
}

export async function startRegistry() {
  const token = randomBytes(32).toString('hex')
  const requests = []
  const responses = new Map()
  const server = createServer((request, response) => {
    const path = decodeURIComponent(request.url)
    const authorized = request.headers.authorization === `Bearer ${token}`
    requests.push({ path, authorized })
    if (!authorized) return response.writeHead(401).end()
    // Like Artifactory without search permission: package reads work, search is refused.
    if (path.startsWith('/npm/-/v1/search')) return response.writeHead(403).end()
    const data = responses.get(path)
    if (!data) return response.writeHead(404).end()
    const type = Buffer.isBuffer(data) ? 'application/octet-stream' : 'application/json'
    response.writeHead(200, { 'content-type': type }).end(data)
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const origin = `http://127.0.0.1:${server.address().port}`
  for (const name of names) {
    const versions = {}
    const time = { created: date, modified: date }
    for (const version of ['1.0.0', latest]) {
      const path = `/npm/${name}/-/${name.split('/').at(-1)}-${version}.tgz`
      const data = archive(name, version)
      responses.set(path, data)
      const integrity = 'sha512-' + createHash('sha512').update(data).digest('base64')
      versions[version] = { name, version, dist: { tarball: origin + path, integrity } }
      time[version] = date
    }
    responses.set(
      `/npm/${name}`,
      JSON.stringify({
        name,
        versions,
        time,
        'dist-tags': { latest },
        'description': 'Synthetic fixture',
      }),
    )
  }
  return { url: origin + '/npm', token, requests, close: () => server.close() }
}
