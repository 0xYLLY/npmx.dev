import { createTaskLimiter } from '#shared/utils/async'
import type { JsDelivrFileNode, Packument, PackumentVersion } from '#shared/types/npm-registry'
import {
  ArchiveError,
  buildFileNodes,
  DEFAULT_ARCHIVE_LIMITS,
  extractTarball,
  verifyTarball,
} from '../tarball'
import { resolveSpecifier } from '../version-meta'
import { registryFetch } from './registry-client'

export interface PackageFiles {
  version: string
  files: ReadonlyMap<string, Uint8Array<ArrayBuffer>>
  /** The jsDelivr-style listing of `files`, built on first use. */
  listing: () => JsDelivrFileNode[]
}

// Charge for retained maps, views, path strings and the lazy directory listing,
// even when all files are empty. Also bound the number of empty archives.
const CACHE_MAX_PACKAGES = 256
const CACHE_LIMIT_BYTES = 200 * 1024 * 1024
/** Larger packages are extracted for each request instead of evicting the whole cache. */
const CACHE_ENTRY_LIMIT_BYTES = CACHE_LIMIT_BYTES / 2

/** Extractions hold a package's contents in memory, so few run at once. */
const extractionLimiter = createTaskLimiter(2, 32)

const cache = new Map<string, { entry: PackageFiles; bytes: number }>()
const pending = new Map<string, Promise<PackageFiles>>()
let cachedBytes = 0

function remember(key: string, entry: PackageFiles): void {
  let bytes = 1024 + key.length * 2
  for (const [path, file] of entry.files) {
    bytes += file.byteLength + 1024 + path.length * 4
    for (const char of path) if (char === '/') bytes += 256
  }
  if (bytes > CACHE_ENTRY_LIMIT_BYTES) return

  cache.set(key, { entry, bytes })
  cachedBytes += bytes
  // Map iteration order is insertion order, so the first key is the least recently used.
  for (const [oldestKey, oldest] of cache) {
    if (cache.size <= CACHE_MAX_PACKAGES && cachedBytes <= CACHE_LIMIT_BYTES) break
    cache.delete(oldestKey)
    cachedBytes -= oldest.bytes
  }
}

function archiveErrorStatus(error: ArchiveError): number {
  return error.reason === 'too-large' ? 413 : 502
}

/** Converts tarball and registry failures into HTTP errors. */
function toHttpError(error: unknown): Error {
  if (error instanceof ArchiveError) {
    return createError({ statusCode: archiveErrorStatus(error), message: error.message })
  }
  if (isError(error)) return error
  return createError({ statusCode: 502, message: 'Tarball request failed' })
}

/** Looks up a package's packument, reporting a missing package as a 404. */
export async function getPackument(name: string): Promise<Packument> {
  try {
    return await fetchNpmPackage(name)
  } catch (error) {
    const status = (error as { statusCode?: number }).statusCode
    throw createError({
      statusCode: status === 404 ? 404 : 502,
      message: status === 404 ? 'Package not found' : 'Package metadata request failed',
    })
  }
}

/**
 * Requests a version's tarball from the registry. The returned stream fails
 * if the tarball is too large or doesn't match the version's published digest.
 */
export async function fetchVerifiedTarball(
  manifest: Pick<PackumentVersion, 'dist'>,
): Promise<ReadableStream<Uint8Array<ArrayBuffer>>> {
  const { maxCompressedBytes } = DEFAULT_ARCHIVE_LIMITS
  const verifier = verifyTarball(manifest.dist, maxCompressedBytes)
  const response = await registryFetch(manifest.dist.tarball).catch(() => {
    throw createError({ statusCode: 502, message: 'Tarball request failed' })
  })
  if (!response.ok || !response.body) {
    await response.body?.cancel()
    throw createError({
      statusCode: response.status === 404 ? 404 : 502,
      message: 'Tarball request failed',
    })
  }
  if (Number(response.headers.get('content-length')) > maxCompressedBytes) {
    await response.body.cancel()
    throw createError({ statusCode: 413, message: 'Tarball is too large' })
  }
  return response.body.pipeThrough(verifier)
}

async function extract(manifest: PackumentVersion): Promise<PackageFiles> {
  try {
    const files = await extractTarball(await fetchVerifiedTarball(manifest))
    let listing: JsDelivrFileNode[] | undefined
    return {
      version: manifest.version,
      files,
      listing: () => (listing ??= buildFileNodes(files)),
    }
  } catch (error) {
    throw toHttpError(error)
  }
}

/**
 * Returns the files of a package version, resolving dist-tags and ranges the
 * way npm does. Tarballs come from the registry, are verified against their
 * published digest, and are cached in memory.
 */
export async function getPackageFiles(name: string, specifier: string): Promise<PackageFiles> {
  const packument = await getPackument(name)
  const version = resolveSpecifier(packument, specifier)
  const manifest = version ? packument.versions[version] : undefined
  if (!version || !manifest?.dist?.tarball) {
    throw createError({ statusCode: 404, message: 'Package version not found' })
  }

  const key = `${name}@${version}`
  const hit = cache.get(key)
  if (hit) {
    // Re-insert to mark as most recently used.
    cache.delete(key)
    cache.set(key, hit)
    return hit.entry
  }

  let request = pending.get(key)
  if (!request) {
    request = extractionLimiter(() => extract(manifest))
      .catch(error => {
        // `extract` reports its own failures as HTTP errors; anything else is the limiter's.
        throw isError(error)
          ? error
          : createError({ statusCode: 503, message: 'Too many package extractions in progress' })
      })
      .then(entry => {
        remember(key, entry)
        return entry
      })
      .finally(() => pending.delete(key))
    pending.set(key, request)
  }
  return request
}
