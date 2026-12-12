import { createHash, type Hash } from 'node:crypto'
import { Parser, type ReadEntry } from 'tar'
import type { JsDelivrFileNode } from '#shared/types/npm-registry'
import { parsePackageSpec, type PackageSpec } from './version-meta'

/**
 * Reads npm package tarballs so npmx can serve package files (README, code
 * browser, file tree) and downloads from the registry instead of public CDNs.
 */

export interface ArchiveLimits {
  /** Largest tarball accepted, in bytes as served by the registry. */
  maxCompressedBytes: number
  /** Largest uncompressed tar stream accepted, and the most file content kept. */
  maxExpandedBytes: number
  /** Most tar entries accepted, counting directories, links, and metadata entries. */
  maxEntries: number
  /** Longest file path kept, in characters. Longer paths are skipped. */
  maxPathLength: number
}

export const DEFAULT_ARCHIVE_LIMITS: ArchiveLimits = {
  maxCompressedBytes: 64 * 1024 * 1024,
  maxExpandedBytes: 256 * 1024 * 1024,
  maxEntries: 100_000,
  maxPathLength: 1024,
}

/** Largest pax or GNU long-name metadata entry read. */
const MAX_META_ENTRY_BYTES = 64 * 1024

export type ArchiveErrorReason = 'too-large' | 'integrity' | 'invalid'

export class ArchiveError extends Error {
  constructor(
    readonly reason: ArchiveErrorReason,
    message: string,
  ) {
    super(message)
    this.name = 'ArchiveError'
  }
}

/** The `dist` fields of a package version that identify its tarball's contents. */
export interface TarballDigest {
  integrity?: string
  shasum?: string
}

const SRI_ALGORITHMS = ['sha512', 'sha384', 'sha256', 'sha1'] as const
type SriAlgorithm = (typeof SRI_ALGORITHMS)[number]

interface ExpectedDigest {
  algorithm: SriAlgorithm
  /** Accepted digests, base64-encoded. */
  digests: string[]
}

/**
 * Picks the digest to verify a tarball against: the strongest algorithm in the
 * `integrity` (Subresource Integrity) string, or the legacy sha1 `shasum`.
 */
export function expectedDigest(dist: TarballDigest): ExpectedDigest | null {
  const entries = (dist.integrity ?? '')
    .trim()
    .split(/\s+/)
    .map(token => {
      const dash = token.indexOf('-')
      const algorithm = token.slice(0, dash) as SriAlgorithm
      // Options after `?` are allowed by the SRI grammar and carry no digest data.
      const digest = token.slice(dash + 1).split('?')[0]!
      return dash > 0 && SRI_ALGORITHMS.includes(algorithm) && digest ? { algorithm, digest } : null
    })
    .filter(entry => entry !== null)

  for (const algorithm of SRI_ALGORITHMS) {
    const digests = entries.filter(entry => entry.algorithm === algorithm).map(e => e.digest)
    if (digests.length) return { algorithm, digests }
  }

  if (dist.shasum && /^[\da-f]{40}$/i.test(dist.shasum)) {
    return { algorithm: 'sha1', digests: [Buffer.from(dist.shasum, 'hex').toString('base64')] }
  }
  return null
}

/**
 * Passes a tarball through unchanged while checking it: the stream fails once
 * it exceeds `maxBytes`, and at its end unless its digest matches `dist`.
 * Consumers must not treat the data as trusted until the stream has ended.
 */
export function verifyTarball(
  dist: TarballDigest,
  maxBytes: number,
): TransformStream<Uint8Array, Uint8Array> {
  const expected = expectedDigest(dist)
  let hash: Hash | undefined
  let bytes = 0

  return new TransformStream({
    start() {
      if (!expected) throw new ArchiveError('integrity', 'Package version has no tarball digest')
      hash = createHash(expected.algorithm)
    },
    transform(chunk, controller) {
      bytes += chunk.length
      if (bytes > maxBytes) throw new ArchiveError('too-large', 'Tarball is too large')
      hash!.update(chunk)
      controller.enqueue(chunk)
    },
    flush() {
      if (!expected!.digests.includes(hash!.digest('base64'))) {
        throw new ArchiveError('integrity', 'Tarball does not match its published digest')
      }
    },
  })
}

/**
 * Converts a tar entry path to a path within the package: the archive's
 * top-level directory (`package/` in npm tarballs) is removed. Returns null for
 * paths that can't name a package file, such as absolute paths or `..`.
 */
export function toPackagePath(entryPath: string, maxLength: number): string | null {
  if (entryPath.length > maxLength || /[\0\\]/.test(entryPath)) return null
  const segments = entryPath.split('/')
  const [root, ...rest] = segments
  if (!root || root === '.' || root === '..' || !rest.length) return null
  if (rest.some(segment => !segment || segment === '.' || segment === '..')) return null
  return rest.join('/')
}

const REGULAR_FILE_TYPES = new Set(['File', 'OldFile', 'ContiguousFile'])
const GZIP_MAGIC = [0x1f, 0x8b]
const ZSTD_MAGIC = [0x28, 0xb5, 0x2f, 0xfd]

function startsWith(chunk: Uint8Array, magic: readonly number[]): boolean {
  return magic.every((byte, index) => chunk[index] === byte)
}

/**
 * Extracts the regular files from a gzipped npm tarball, keyed by package path.
 *
 * The input is read as a stream and checked against `limits`; the result is
 * returned only once the whole archive has been read, so pass the tarball
 * through {@link verifyTarball} to reject it on a digest mismatch. Every file is
 * copied into a buffer of its exact size, so no larger buffer stays referenced.
 */
export async function extractTarball(
  gzipped: ReadableStream<Uint8Array>,
  limits: ArchiveLimits = DEFAULT_ARCHIVE_LIMITS,
): Promise<Map<string, Uint8Array<ArrayBuffer>>> {
  const files = new Map<string, Uint8Array<ArrayBuffer>>()
  let failure: Error | undefined
  let entries = 0
  let reserved = 0
  let incomplete: string | undefined

  const fail = (error: Error) => {
    failure ??= error
  }

  const onEntry = (entry: ReadEntry) => {
    entries += 1
    if (entries > limits.maxEntries) {
      fail(new ArchiveError('too-large', 'Tarball has too many entries'))
    }
    const path = REGULAR_FILE_TYPES.has(entry.type)
      ? toPackagePath(entry.path, limits.maxPathLength)
      : null
    if (failure || path === null) {
      entry.resume()
      return
    }

    // Header sizes are untrusted: reserve the space before allocating it.
    reserved += entry.size
    if (reserved > limits.maxExpandedBytes) {
      fail(new ArchiveError('too-large', 'Tarball contents are too large'))
      entry.resume()
      return
    }

    const content = new Uint8Array(entry.size)
    let offset = 0
    incomplete = path
    entry.on('end', () => {
      incomplete = undefined
      if (offset === content.length) files.set(path, content)
    })
    entry.on('data', (chunk: Uint8Array) => {
      if (offset + chunk.length > content.length) {
        fail(new ArchiveError('invalid', 'Tar entry is longer than its header'))
        return
      }
      content.set(chunk, offset)
      offset += chunk.length
    })
  }

  const parser = new Parser({
    strict: false,
    maxMetaEntrySize: MAX_META_ENTRY_BYTES,
    onReadEntry: onEntry,
    onwarn: (code, message) => {
      if (code === 'TAR_BAD_ARCHIVE') fail(new ArchiveError('invalid', String(message)))
    },
  })
  const parsed = new Promise<void>(resolve => {
    parser.on('end', resolve)
    parser.on('error', (error: Error) => {
      fail(new ArchiveError('invalid', error.message))
      resolve()
    })
  })

  let expanded = 0
  let first = true
  for await (const chunk of gzipped.pipeThrough(new DecompressionStream('gzip'))) {
    if (first && (startsWith(chunk, GZIP_MAGIC) || startsWith(chunk, ZSTD_MAGIC))) {
      throw new ArchiveError('invalid', 'Tarball is compressed more than once')
    }
    first = false
    expanded += chunk.length
    if (expanded > limits.maxExpandedBytes) {
      throw new ArchiveError('too-large', 'Tarball contents are too large')
    }
    parser.write(Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength))
    // Leaving the loop cancels the source stream, so a failure stops the download.
    if (failure) throw failure
  }
  parser.end()
  await parsed

  if (failure) throw failure
  if (incomplete !== undefined) throw new ArchiveError('invalid', 'Tarball is truncated')
  return files
}

/**
 * Runs at most `concurrency` tasks at once; up to `maxQueued` more wait their
 * turn, and any beyond that are rejected.
 */
export function createTaskLimiter(concurrency: number, maxQueued: number) {
  let active = 0
  const queue: (() => void)[] = []

  return async function run<T>(task: () => Promise<T>): Promise<T> {
    if (active >= concurrency) {
      if (queue.length >= maxQueued) throw new Error('Too many tasks queued')
      // A finishing task hands its slot over without decrementing `active`.
      await new Promise<void>(resolve => queue.push(resolve))
    } else {
      active += 1
    }
    try {
      return await task()
    } finally {
      const next = queue.shift()
      if (next) next()
      else active -= 1
    }
  }
}

/** Builds a jsDelivr-style nested file listing from flat file paths. */
export function buildFileNodes(files: ReadonlyMap<string, Uint8Array>): JsDelivrFileNode[] {
  const root: JsDelivrFileNode = { type: 'directory', name: '', files: [] }
  const directories = new Map<string, JsDelivrFileNode>([['', root]])

  for (const [path, content] of files) {
    const segments = path.split('/')
    let directory = root
    let directoryPath = ''
    for (const segment of segments.slice(0, -1)) {
      directoryPath = directoryPath ? `${directoryPath}/${segment}` : segment
      let child = directories.get(directoryPath)
      if (!child) {
        child = { type: 'directory', name: segment, files: [] }
        directories.set(directoryPath, child)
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

function decodeSegments(path: string): string[] | null {
  try {
    return path.split('/').filter(Boolean).map(decodeURIComponent)
  } catch {
    return null
  }
}

/** Parses the path after `/npm/` in a jsDelivr URL: `<name>[@<spec>][/<file>]`. */
export function parseCdnPath(path: string): CdnFileRequest | null {
  const segments = decodeSegments(path)
  if (!segments) return null
  const nameLength = segments[0]?.startsWith('@') ? 2 : 1
  if (segments.length < nameLength) return null

  const spec = parsePackageSpec(segments.slice(0, nameLength).join('/'))
  return { ...spec, file: segments.slice(nameLength).join('/') }
}

export interface PackageVersion {
  name: string
  version: string
}

/** Parses the path after the download route: `<name>/v/<version>`, name optionally scoped. */
export function parseDownloadPath(path: string): PackageVersion | null {
  const segments = decodeSegments(path)
  if (!segments) return null
  const nameLength = segments[0]?.startsWith('@') ? 2 : 1
  if (segments.length !== nameLength + 2 || segments[nameLength] !== 'v') return null
  return { name: segments.slice(0, nameLength).join('/'), version: segments[nameLength + 1]! }
}

/** The file name npmx gives a downloaded tarball, such as `@scope__name-1.0.0.tgz`. */
export function tarballFileName({ name, version }: PackageVersion): string {
  return `${name.replace(/\//g, '__')}-${version}.tgz`.replace(/[^\w.@+-]/g, '_')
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
