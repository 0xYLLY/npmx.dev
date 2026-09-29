import { createHash } from 'node:crypto'
import type { JsDelivrFileNode } from '#shared/types/npm-registry'
import { parsePackageSpec, type PackageSpec } from './version-meta'

/**
 * Reads npm package tarballs so npmx can serve package files (README, code
 * browser, file tree) from the registry instead of the jsDelivr CDN.
 */

const BLOCK_SIZE = 512
const textDecoder = new TextDecoder()

function readString(block: Uint8Array, offset: number, length: number): string {
  const bytes = block.subarray(offset, offset + length)
  const end = bytes.indexOf(0)
  return textDecoder.decode(end === -1 ? bytes : bytes.subarray(0, end))
}

function readOctal(block: Uint8Array, offset: number, length: number): number {
  return Number.parseInt(readString(block, offset, length).trim() || '0', 8)
}

/** Reads the `path` record from a pax extended header, if present. */
function readPaxPath(data: Uint8Array): string | undefined {
  const text = textDecoder.decode(data)
  let position = 0
  while (position < text.length) {
    const space = text.indexOf(' ', position)
    if (space === -1) break
    const length = Number.parseInt(text.slice(position, space), 10)
    if (!length) break
    const record = text.slice(space + 1, position + length - 1)
    const equals = record.indexOf('=')
    if (record.slice(0, equals) === 'path') return record.slice(equals + 1)
    position += length
  }
  return undefined
}

/**
 * Extracts the regular files from an uncompressed tar archive, keyed by path
 * without the archive's top-level directory (`package/` in npm tarballs).
 */
export function extractTarFiles(
  archive: Uint8Array<ArrayBuffer>,
): Map<string, Uint8Array<ArrayBuffer>> {
  const files = new Map<string, Uint8Array<ArrayBuffer>>()
  let offset = 0
  let nextPath: string | undefined

  while (offset + BLOCK_SIZE <= archive.length) {
    const header = archive.subarray(offset, offset + BLOCK_SIZE)
    if (header.every(byte => byte === 0)) break

    const size = readOctal(header, 124, 12)
    const type = String.fromCharCode(header[156] ?? 0)
    const dataStart = offset + BLOCK_SIZE
    const data = archive.subarray(dataStart, dataStart + size)
    offset = dataStart + Math.ceil(size / BLOCK_SIZE) * BLOCK_SIZE

    if (type === 'x') {
      nextPath = readPaxPath(data) ?? nextPath
      continue
    }
    if (type === 'L') {
      nextPath = readString(data, 0, data.length)
      continue
    }

    const isUstar = readString(header, 257, 5) === 'ustar'
    const prefix = isUstar ? readString(header, 345, 155) : ''
    const name = readString(header, 0, 100)
    const path = nextPath ?? (prefix ? `${prefix}/${name}` : name)
    nextPath = undefined

    if (type !== '0' && type !== '\0') continue

    const relativePath = path.split('/').slice(1).join('/')
    if (relativePath) files.set(relativePath, data)
  }

  return files
}

/** Builds a jsDelivr-style nested file listing from flat file paths. */
export function buildFileNodes(files: ReadonlyMap<string, Uint8Array>): JsDelivrFileNode[] {
  const root: JsDelivrFileNode = { type: 'directory', name: '', files: [] }

  for (const [path, content] of files) {
    const segments = path.split('/')
    let directory = root
    for (const segment of segments.slice(0, -1)) {
      let child = directory.files!.find(node => node.type === 'directory' && node.name === segment)
      if (!child) {
        child = { type: 'directory', name: segment, files: [] }
        directory.files!.push(child)
      }
      directory = child
    }
    directory.files!.push({
      type: 'file',
      name: segments.at(-1)!,
      hash: createHash('sha256').update(content).digest('base64'),
      size: content.length,
    })
  }

  return root.files!
}

export interface CdnFileRequest extends PackageSpec {
  /** File path within the package, or '' for none. */
  file: string
}

/** Parses the path after `/npm/` in a jsDelivr URL: `<name>[@<spec>][/<file>]`. */
export function parseCdnPath(path: string): CdnFileRequest | null {
  const segments = path.split('/').filter(Boolean).map(decodeURIComponent)
  const nameLength = segments[0]?.startsWith('@') ? 2 : 1
  if (segments.length < nameLength) return null

  const spec = parsePackageSpec(segments.slice(0, nameLength).join('/'))
  return { ...spec, file: segments.slice(nameLength).join('/') }
}

const CONTENT_TYPES: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  avif: 'image/avif',
  ico: 'image/x-icon',
  svg: 'image/svg+xml',
  json: 'application/json; charset=utf-8',
  wasm: 'application/wasm',
  woff: 'font/woff',
  woff2: 'font/woff2',
  pdf: 'application/pdf',
}

export function contentTypeFor(file: string): string {
  const extension = file.split('.').at(-1)?.toLowerCase() ?? ''
  return CONTENT_TYPES[extension] ?? 'text/plain; charset=utf-8'
}
