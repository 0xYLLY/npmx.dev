import { createTaskLimiter } from '#shared/utils/async'
import { createHash, randomBytes } from 'node:crypto'
import { gzipSync } from 'node:zlib'
import { describe, expect, it, vi } from 'vite-plus/test'
import {
  ArchiveError,
  buildFileNodes,
  contentTypeFor,
  DEFAULT_ARCHIVE_LIMITS,
  expectedDigest,
  extractTarball,
  parseCdnPath,
  parseDownloadPath,
  tarballFileName,
  toPackagePath,
  verifyTarball,
  type ArchiveLimits,
} from '../../../modules/runtime/airgap/tarball'

const encoder = new TextEncoder()
const decoder = new TextDecoder()

interface TarEntry {
  name: string
  content?: string | Uint8Array
  type?: string
  /** Size written to the header, when it should differ from the content's. */
  size?: number
}

function header(name: string, size: number, type: string): Uint8Array {
  const block = new Uint8Array(512)
  block.set(encoder.encode(name.slice(0, 100)), 0)
  block.set(encoder.encode('0000644\0'), 100)
  block.set(encoder.encode(size.toString(8).padStart(11, '0')), 124)
  block.set(encoder.encode(type), 156)
  block.set(encoder.encode('ustar\x0000'), 257)
  // The checksum is computed with its own field filled with spaces.
  block.fill(0x20, 148, 156)
  const checksum = block.reduce((total, byte) => total + byte, 0)
  block.set(encoder.encode(`${checksum.toString(8).padStart(6, '0')}\0 `), 148)
  return block
}

function concat(parts: Uint8Array[]): Uint8Array<ArrayBuffer> {
  const result = new Uint8Array(parts.reduce((total, part) => total + part.length, 0))
  let offset = 0
  for (const part of parts) {
    result.set(part, offset)
    offset += part.length
  }
  return result
}

function tar(entries: TarEntry[], { end = true } = {}): Uint8Array<ArrayBuffer> {
  const parts: Uint8Array[] = []
  for (const { name, content = '', type = '0', size } of entries) {
    const data = typeof content === 'string' ? encoder.encode(content) : content
    parts.push(header(name, size ?? data.length, type))
    parts.push(data, new Uint8Array((512 - (data.length % 512)) % 512))
  }
  if (end) parts.push(new Uint8Array(1024))
  return concat(parts)
}

function paxPath(path: string): string {
  const record = ` path=${path}\n`
  let length = record.length
  length += String(length).length
  return `${length}${record}`
}

function gzip(data: Uint8Array): Uint8Array<ArrayBuffer> {
  return new Uint8Array(gzipSync(data))
}

/** Streams `data` in chunks, recording whether the consumer cancelled it. */
function streamOf(data: Uint8Array<ArrayBuffer>, chunkSize = 1000) {
  const state = { cancelled: false }
  let offset = 0
  const stream = new ReadableStream<Uint8Array<ArrayBuffer>>({
    pull(controller) {
      if (offset >= data.length) return controller.close()
      controller.enqueue(data.slice(offset, offset + chunkSize))
      offset += chunkSize
    },
    cancel() {
      state.cancelled = true
    },
  })
  return { stream, state }
}

function extract(entries: TarEntry[], limits: Partial<ArchiveLimits> = {}) {
  return extractTarball(streamOf(gzip(tar(entries))).stream, {
    ...DEFAULT_ARCHIVE_LIMITS,
    ...limits,
  })
}

async function readAll(stream: ReadableStream<Uint8Array>): Promise<Uint8Array> {
  const chunks: Uint8Array[] = []
  for await (const chunk of stream) chunks.push(chunk)
  return concat(chunks)
}

function sri(algorithm: string, data: Uint8Array): string {
  return `${algorithm}-${createHash(algorithm).update(data).digest('base64')}`
}

describe('extractTarball', () => {
  it('extracts regular files without the top-level directory', async () => {
    const files = await extract([
      { name: 'package/', type: '5' },
      { name: 'package/package.json', content: '{"name":"demo"}' },
      { name: 'package/lib/index.js', content: 'export {}' },
      { name: 'package/empty.txt' },
      { name: 'package/link.js', type: '2' },
    ])
    expect([...files.keys()]).toEqual(['package.json', 'lib/index.js', 'empty.txt'])
    expect(decoder.decode(files.get('package.json'))).toBe('{"name":"demo"}')
    expect(files.get('empty.txt')).toHaveLength(0)
  })

  it('uses long paths from pax headers', async () => {
    const longPath = `package/${'nested/'.repeat(20)}file.d.ts`
    const files = await extract([
      { name: 'PaxHeader', content: paxPath(longPath), type: 'x' },
      { name: 'truncated', content: 'types' },
    ])
    expect([...files.keys()]).toEqual([longPath.slice('package/'.length)])
  })

  it('keeps each file in a buffer of its own exact size', async () => {
    const content = new Uint8Array(5000).fill(7)
    const files = await extract([
      { name: 'package/a.bin', content },
      { name: 'package/b.txt', content: 'b' },
    ])
    for (const file of files.values()) expect(file.buffer.byteLength).toBe(file.length)
    expect(files.get('a.bin')).toEqual(content)
  })

  it('skips files whose paths cannot name a package file', async () => {
    const files = await extract([
      { name: 'package/../escape.js', content: 'x' },
      { name: '/absolute.js', content: 'x' },
      { name: 'package/ok.js', content: 'x' },
    ])
    expect([...files.keys()]).toEqual(['ok.js'])
  })

  it('rejects archives with too many entries', async () => {
    await expect(
      extract(
        [
          { name: 'package/a', content: 'a' },
          { name: 'package/b/', type: '5' },
          { name: 'package/c', content: 'c' },
        ],
        { maxEntries: 2 },
      ),
    ).rejects.toMatchObject({ reason: 'too-large' })
  })

  it('stops reading once the uncompressed stream exceeds the limit', async () => {
    // Random content doesn't compress, so most of the source is still unread on failure.
    const content = new Uint8Array(randomBytes(256 * 1024))
    const { stream, state } = streamOf(gzip(tar([{ name: 'package/big', content }])), 1024)
    await expect(
      extractTarball(stream, { ...DEFAULT_ARCHIVE_LIMITS, maxExpandedBytes: 16 * 1024 }),
    ).rejects.toMatchObject({ reason: 'too-large' })
    await new Promise(resolve => setTimeout(resolve, 10))
    expect(state.cancelled).toBe(true)
  })

  it('rejects declared file sizes over the limit before allocating them', async () => {
    const archive = gzip(tar([{ name: 'package/huge', size: 2 ** 33 }], { end: false }))
    await expect(
      extractTarball(streamOf(archive).stream, {
        ...DEFAULT_ARCHIVE_LIMITS,
        maxExpandedBytes: 1024 * 1024,
      }),
    ).rejects.toMatchObject({ reason: 'too-large' })
  })

  it('rejects truncated archives', async () => {
    const archive = tar([{ name: 'package/index.js', content: 'x'.repeat(2000) }])
    await expect(
      extractTarball(streamOf(gzip(archive.subarray(0, 1024))).stream),
    ).rejects.toBeInstanceOf(ArchiveError)
  })

  it('rejects data that is not a tarball', async () => {
    await expect(
      extractTarball(streamOf(gzip(encoder.encode('not a tarball'))).stream),
    ).rejects.toMatchObject({ reason: 'invalid' })
  })

  it('rejects tarballs compressed more than once', async () => {
    const nested = gzip(gzip(tar([{ name: 'package/index.js', content: 'x' }])))
    await expect(extractTarball(streamOf(nested).stream)).rejects.toMatchObject({
      reason: 'invalid',
    })
  })
})

describe('toPackagePath', () => {
  it('removes the top-level directory and rejects unsafe paths', () => {
    expect(toPackagePath('package/lib/index.js', 1024)).toBe('lib/index.js')
    expect(toPackagePath('node/index.d.ts', 1024)).toBe('index.d.ts')
    expect(toPackagePath('package', 1024)).toBeNull()
    expect(toPackagePath('package/a/../b', 1024)).toBeNull()
    expect(toPackagePath('package/a//b', 1024)).toBeNull()
    expect(toPackagePath('../package/a', 1024)).toBeNull()
    expect(toPackagePath('package/a\0b', 1024)).toBeNull()
    expect(toPackagePath('package/a\\b', 1024)).toBeNull()
    expect(toPackagePath(`package/${'a'.repeat(100)}`, 64)).toBeNull()
  })
})

describe('expectedDigest', () => {
  it('uses the strongest integrity algorithm, then the shasum', () => {
    expect(expectedDigest({ integrity: 'sha1-AAAA sha512-BBBB sha512-CCCC?opt' })).toEqual({
      algorithm: 'sha512',
      digests: ['BBBB', 'CCCC'],
    })
    expect(expectedDigest({ integrity: 'md5-AAAA', shasum: 'ff'.repeat(20) })).toEqual({
      algorithm: 'sha1',
      digests: [Buffer.from('ff'.repeat(20), 'hex').toString('base64')],
    })
    expect(expectedDigest({ shasum: 'not-hex' })).toBeNull()
    expect(expectedDigest({})).toBeNull()
  })
})

describe('verifyTarball', () => {
  const data = gzip(tar([{ name: 'package/index.js', content: 'x' }]))

  it('passes a tarball that matches its integrity through unchanged', async () => {
    const verified = streamOf(data).stream.pipeThrough(
      verifyTarball({ integrity: sri('sha512', data) }, data.length),
    )
    expect(await readAll(verified)).toEqual(data)
  })

  it('accepts a matching legacy shasum', async () => {
    const shasum = createHash('sha1').update(data).digest('hex')
    const verified = streamOf(data).stream.pipeThrough(verifyTarball({ shasum }, data.length))
    expect(await readAll(verified)).toEqual(data)
  })

  it('fails on a digest mismatch', async () => {
    const other = sri('sha512', encoder.encode('other'))
    const verified = streamOf(data).stream.pipeThrough(
      verifyTarball({ integrity: other }, data.length),
    )
    await expect(readAll(verified)).rejects.toMatchObject({ reason: 'integrity' })
  })

  it('rejects a missing digest before downloading any bytes', () => {
    expect(() => verifyTarball({}, data.length)).toThrow('Package version has no tarball digest')
  })

  it('fails once the tarball exceeds the size limit', async () => {
    const verified = streamOf(data, 100).stream.pipeThrough(
      verifyTarball({ integrity: sri('sha512', data) }, data.length - 1),
    )
    await expect(readAll(verified)).rejects.toMatchObject({ reason: 'too-large' })
  })

  it('makes extraction fail when the digest does not match', async () => {
    const verified = streamOf(data).stream.pipeThrough(
      verifyTarball({ integrity: sri('sha512', encoder.encode('other')) }, data.length),
    )
    await expect(extractTarball(verified)).rejects.toMatchObject({ reason: 'integrity' })
  })
})

describe('createTaskLimiter', () => {
  it('runs at most the given number of tasks and rejects past the queue limit', async () => {
    const run = createTaskLimiter(2, 1)
    let active = 0
    let peak = 0
    const releases: (() => void)[] = []
    const task = () =>
      new Promise<void>(resolve => {
        active += 1
        peak = Math.max(peak, active)
        releases.push(() => {
          active -= 1
          resolve()
        })
      })

    const running = [run(task), run(task), run(task)]
    await expect(run(task)).rejects.toThrow('Too many tasks queued')
    await Promise.resolve()
    expect(releases).toHaveLength(2)

    releases.shift()!()
    await new Promise(resolve => setTimeout(resolve))
    expect(releases).toHaveLength(2)
    releases.splice(0).forEach(release => release())
    await Promise.all(running)
    expect(peak).toBe(2)
  })
})

describe('buildFileNodes', () => {
  it('nests files in directories with sizes and hashes', () => {
    const nodes = buildFileNodes(
      new Map([
        ['README.md', encoder.encode('# demo')],
        ['lib/index.js', encoder.encode('x')],
        ['lib/util/a.js', encoder.encode('a')],
      ]),
    )
    expect(nodes).toEqual([
      { type: 'file', name: 'README.md', size: 6, hash: expect.any(String) },
      {
        type: 'directory',
        name: 'lib',
        files: [
          { type: 'file', name: 'index.js', size: 1, hash: expect.any(String) },
          {
            type: 'directory',
            name: 'util',
            files: [{ type: 'file', name: 'a.js', size: 1, hash: expect.any(String) }],
          },
        ],
      },
    ])
  })
})

describe('parseCdnPath', () => {
  it('parses names, versions, and file paths', () => {
    expect(parseCdnPath('react@19.3.0/README.md')).toEqual({
      name: 'react',
      specifier: '19.3.0',
      file: 'README.md',
    })
    expect(parseCdnPath('@types/node@20.1.0/fs/promises.d.ts')).toEqual({
      name: '@types/node',
      specifier: '20.1.0',
      file: 'fs/promises.d.ts',
    })
    expect(parseCdnPath('react/readme.md')).toEqual({
      name: 'react',
      specifier: 'latest',
      file: 'readme.md',
    })
    expect(parseCdnPath('@vue/shared@3.5.0')).toEqual({
      name: '@vue/shared',
      specifier: '3.5.0',
      file: '',
    })
  })

  it('rejects malformed escapes', () => {
    expect(parseCdnPath('react@1.0.0/%E0%A4%A')).toBeNull()
  })
})

describe('parseDownloadPath', () => {
  it('parses plain and scoped names with an exact version', () => {
    expect(parseDownloadPath('/vue/v/3.5.0')).toEqual({ name: 'vue', version: '3.5.0' })
    expect(parseDownloadPath('/%40scope/pkg/v/1.0.0-beta.1%2Bbuild')).toEqual({
      name: '@scope/pkg',
      version: '1.0.0-beta.1+build',
    })
  })

  it('rejects other shapes', () => {
    expect(parseDownloadPath('/vue')).toBeNull()
    expect(parseDownloadPath('/vue/3.5.0')).toBeNull()
    expect(parseDownloadPath('/@scope/v/1.0.0')).toBeNull()
    expect(parseDownloadPath('/vue/v/3.5.0/extra')).toBeNull()
  })
})

describe('tarballFileName', () => {
  it('matches the name the client gives downloads', () => {
    expect(tarballFileName({ name: '@scope/pkg', version: '1.2.3' })).toBe('@scope__pkg-1.2.3.tgz')
    expect(tarballFileName({ name: 'vue', version: '1.0.0"; x' })).toBe('vue-1.0.0___x.tgz')
  })
})

describe('contentTypeFor', () => {
  it('maps known binary types and treats everything else as text', () => {
    expect(contentTypeFor('logo.PNG')).toBe('image/png')
    expect(contentTypeFor('src/index.ts')).toBe('text/plain; charset=utf-8')
  })
})

it('evicts the oldest package even when all files and their listings have empty contents', async () => {
  const data = gzip(tar([{ name: 'package/lib/empty.js' }]))
  const integrity = 'sha512-' + createHash('sha512').update(data).digest('base64')
  const registryFetch = vi.fn(async () => new Response(data))
  vi.doMock('../../../modules/runtime/airgap/server/registry-client', () => ({ registryFetch }))
  vi.stubGlobal('fetchNpmPackage', async () => ({
    versions: { '1.0.0': { version: '1.0.0', dist: { tarball: 'fixture', integrity } } },
  }))
  try {
    const { getPackageFiles } = await import('../../../modules/runtime/airgap/server/package-files')
    const first = await getPackageFiles('pkg-0', '1.0.0')
    expect(first.listing()).toHaveLength(1)
    expect(await getPackageFiles('pkg-0', '1.0.0')).toBe(first)
    for (let i = 1; i <= 256; i++) (await getPackageFiles('pkg-' + i, '1.0.0')).listing()
    expect(await getPackageFiles('pkg-0', '1.0.0')).not.toBe(first)
  } finally {
    vi.unstubAllGlobals()
    vi.doUnmock('../../../modules/runtime/airgap/server/registry-client')
  }
})
