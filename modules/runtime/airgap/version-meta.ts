import type {
  PackageError,
  PackageVersionMeta,
  PackageVersionsInfo,
  PackageVersionsInfoWithMetadata,
  ResolvedPackageVersionWithMetadata,
} from 'fast-npm-meta'
import type { Packument } from '#shared/types/npm-registry'
import { findMaxSatisfying, satisfies } from 'verkit'

/**
 * Computes the responses of the fast-npm-meta API (npm.antfu.dev) from a
 * packument, so version lookups work against a private registry.
 */

export interface PackageSpec {
  name: string
  specifier: string
}

/** Splits `name@specifier` (including scoped names) into its parts. */
export function parsePackageSpec(spec: string): PackageSpec {
  const at = spec.indexOf('@', 1)
  if (at === -1) return { name: spec, specifier: 'latest' }
  return { name: spec.slice(0, at), specifier: spec.slice(at + 1) || 'latest' }
}

/**
 * Resolves a dist-tag, exact version, or range the way npm does: the `latest`
 * tag wins when it satisfies the range, otherwise the highest matching version.
 */
export function resolveSpecifier(packument: Packument, specifier: string): string | null {
  const tagged = packument['dist-tags']?.[specifier]
  if (tagged) return tagged
  if (packument.versions[specifier]) return specifier

  const latest = packument['dist-tags']?.latest
  if (latest && satisfies(latest, specifier)) return latest
  return findMaxSatisfying(Object.keys(packument.versions), specifier)
}

export function getVersionMeta(packument: Packument, version: string): PackageVersionMeta {
  const manifest = packument.versions[version]
  return {
    time: packument.time?.[version],
    engines: manifest?.engines,
    deprecated: manifest?.deprecated,
    provenance: !!manifest?.dist?.attestations?.provenance,
    // oxlint-disable-next-line eslint/no-underscore-dangle -- npm's manifest field
    trustedPublisher: !!manifest?._npmUser?.trustedPublisher,
    integrity: manifest?.dist?.integrity,
  }
}

export function resolveLatestVersion(
  packument: Packument,
  specifier: string,
  options: { metadata: boolean; now: number },
): ResolvedPackageVersionWithMetadata {
  const version = resolveSpecifier(packument, specifier)
  return {
    name: packument.name,
    version,
    specifier,
    publishedAt: (version && packument.time?.[version]) || null,
    lastSynced: options.now,
    ...(options.metadata && version ? getVersionMeta(packument, version) : {}),
  }
}

export function listVersions(
  packument: Packument,
  options: { metadata: boolean; after?: string; now: number },
): PackageVersionsInfo | PackageVersionsInfoWithMetadata {
  const time = packument.time ?? {}
  const after = options.after ? Date.parse(options.after) : Number.NaN
  const versions = Object.keys(packument.versions).filter(
    version => Number.isNaN(after) || Date.parse(time[version] ?? '') > after,
  )
  const common = {
    name: packument.name,
    distTags: packument['dist-tags'] as PackageVersionsInfo['distTags'],
    specifier: '*',
    lastSynced: options.now,
  }

  if (options.metadata) {
    return {
      ...common,
      versionsMeta: Object.fromEntries(
        versions.map(version => [version, getVersionMeta(packument, version)]),
      ),
      timeCreated: time.created ?? '',
      timeModified: time.modified ?? '',
    }
  }

  return {
    ...common,
    versions,
    time: {
      created: time.created ?? '',
      modified: time.modified ?? '',
      ...Object.fromEntries(versions.map(version => [version, time[version] ?? ''])),
    },
  }
}

export function packageError(name: string, status: number, error: string): PackageError {
  return { name, status, error }
}
