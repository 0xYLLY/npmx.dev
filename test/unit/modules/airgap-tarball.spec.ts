import { describe, expect, it } from 'vitest'
import {
  buildFileNodes,
  contentTypeFor,
  extractTarFiles,
  parseCdnPath,
} from '../../../modules/runtime/airgap/tarball'

const encoder = new TextEncoder()

function header(name: string, size: number, type: string): Uint8Array {
  const block = new Uint8Array(512)
  block.set(encoder.encode(name.slice(0, 100)), 0)
  block.set(encoder.encode(size.toString(8).padStart(11, '0')), 124)
  block.set(encoder.encode(type), 156)
  block.set(encoder.encode('ustar'), 257)
  return block
}

function padded(data: Uint8Array): Uint8Array {
  const block = new Uint8Array(Math.ceil(data.length / 512) * 512)
  block.set(data)
  return block
}

function tar(entries: { name: string; content?: string; type?: string }[]): Uint8Array {
  const parts: Uint8Array[] = []
  for (const { name, content = '', type = '0' } of entries) {
    const data = encoder.encode(content)
    parts.push(header(name, data.length, type), padded(data))
  }
  parts.push(new Uint8Array(1024))
  const archive = new Uint8Array(parts.reduce((total, part) => total + part.length, 0))
  let offset = 0
  for (const part of parts) {
    archive.set(part, offset)
    offset += part.length
  }
  return archive
}

function paxPath(path: string): string {
  const record = ` path=${path}\n`
  let length = record.length
  length += String(length).length
  return `${length}${record}`
}

describe('extractTarFiles', () => {
  it('extracts regular files without the top-level directory', () => {
    const files = extractTarFiles(
      tar([
        { name: 'package/', type: '5' },
        { name: 'package/package.json', content: '{"name":"demo"}' },
        { name: 'package/lib/index.js', content: 'export {}' },
      ]),
    )
    expect([...files.keys()]).toEqual(['package.json', 'lib/index.js'])
    expect(new TextDecoder().decode(files.get('package.json'))).toBe('{"name":"demo"}')
  })

  it('uses long paths from pax headers', () => {
    const longPath = `package/${'nested/'.repeat(20)}file.d.ts`
    const files = extractTarFiles(
      tar([
        { name: 'PaxHeader', content: paxPath(longPath), type: 'x' },
        { name: 'truncated', content: 'types' },
      ]),
    )
    expect([...files.keys()]).toEqual([longPath.slice('package/'.length)])
  })
})

describe('buildFileNodes', () => {
  it('nests files in directories with sizes and hashes', () => {
    const nodes = buildFileNodes(
      new Map([
        ['README.md', encoder.encode('# demo')],
        ['lib/index.js', encoder.encode('x')],
      ]),
    )
    expect(nodes).toEqual([
      { type: 'file', name: 'README.md', size: 6, hash: expect.any(String) },
      {
        type: 'directory',
        name: 'lib',
        files: [{ type: 'file', name: 'index.js', size: 1, hash: expect.any(String) }],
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
})

describe('contentTypeFor', () => {
  it('maps known binary types and treats everything else as text', () => {
    expect(contentTypeFor('logo.PNG')).toBe('image/png')
    expect(contentTypeFor('src/index.ts')).toBe('text/plain; charset=utf-8')
  })
})
