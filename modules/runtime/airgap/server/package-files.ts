import { gunzipSync } from 'node:zlib'
import { extractTarFiles } from '../tarball'
import { resolveSpecifier } from '../version-meta'

export interface PackageFiles {
  version: string
  files: Map<string, Uint8Array<ArrayBuffer>>
}

/** Upper bound on unpacked package contents kept in memory. */
const CACHE_LIMIT_BYTES = 200 * 1024 * 1024

const cache = new Map<string, { entry: PackageFiles; bytes: number }>()
const pending = new Map<string, Promise<PackageFiles>>()
let cachedBytes = 0

function remember(key: string, entry: PackageFiles): void {
  const bytes = [...entry.files.values()].reduce((total, file) => total + file.length, 0)
  if (bytes > CACHE_LIMIT_BYTES) return

  cache.set(key, { entry, bytes })
  cachedBytes += bytes
  // Map iteration order is insertion order, so the first key is the least recently used.
  for (const [oldestKey, oldest] of cache) {
    if (cachedBytes <= CACHE_LIMIT_BYTES) break
    cache.delete(oldestKey)
    cachedBytes -= oldest.bytes
  }
}

async function download(name: string, version: string, tarball: string): Promise<PackageFiles> {
  const response = await fetch(tarball)
  if (!response.ok) {
    throw createError({ statusCode: response.status, message: `Tarball request failed` })
  }
  const archive = gunzipSync(new Uint8Array(await response.arrayBuffer()))
  return { version, files: extractTarFiles(archive) }
}

/**
 * Returns the files of a package version, resolving dist-tags and ranges the
 * way npm does. Tarballs come from the registry and are cached in memory.
 */
export async function getPackageFiles(name: string, specifier: string): Promise<PackageFiles> {
  const packument = await fetchNpmPackage(name)
  const version = resolveSpecifier(packument, specifier)
  const tarball = version ? packument.versions[version]?.dist.tarball : undefined
  if (!version || !tarball) {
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
    request = download(name, version, tarball)
      .then(entry => {
        remember(key, entry)
        return entry
      })
      .finally(() => pending.delete(key))
    pending.set(key, request)
  }
  return request
}
