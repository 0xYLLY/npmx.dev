import * as v from 'valibot'
import { isValid, isValidRange } from 'verkit'
import { PackageNameSchema } from '#shared/schemas/package'
import type { DependencyDepth } from '#shared/types/dependency-analysis'
import type { Packument, PackumentVersion } from '#shared/types/npm-registry'
import { mapWithConcurrency } from '#shared/utils/async'
import { parseDependencyVersion } from '#shared/utils/npm'
import { resolveSpecifier } from '../../modules/runtime/airgap/version-meta'
import { advisoryStatus, loadAdvisorySnapshot, matchAdvisories } from './airgap-advisories'

const MAX_REQUESTS = 120
const MAX_DEPTH = 12
const CONCURRENCY = 4

export function isRegistryName(name: string) {
  return (
    name.length <= 214 &&
    /^(?:@[\w-][\w.-]*\/)?[\w-][\w.-]*$/.test(name) &&
    v.is(PackageNameSchema, name)
  )
}

function isSpecifier(range: string) {
  return (
    range.length <= 256 &&
    (/^[a-z][\w.-]*$/i.test(range) || (/^[\da-z.+*^~<>=| -]+$/i.test(range) && isValidRange(range)))
  )
}

interface DependencyRequest {
  name: string
  range: string
  path: string[]
  optional: boolean
}

type Failure = 'missing' | 'missingVersion' | 'denied' | 'unreachable' | 'unsupported'

interface Issue {
  name: string
  range: string
  parent?: string
  optional: boolean
  reason: Failure
}

type Resolution = { name: string; range: string } & (
  | { reason: Failure }
  | { version: string; manifest: PackumentVersion }
)

export async function resolveAirgapDependency(name: string, spec: string): Promise<Resolution> {
  const parsed = parseDependencyVersion(spec)
  const target = parsed.name ?? name
  const range = parsed.range ?? (parsed.name ? 'latest' : null)
  // Never echo git, file or tarball references (which can contain credentials).
  if (!isRegistryName(name) || !isRegistryName(target) || !range || !isSpecifier(range)) {
    return { name: isRegistryName(name) ? name : '', range: '', reason: 'unsupported' }
  }
  const request = { name: target, range }
  let packument: Packument
  try {
    packument = await fetchNpmPackage(target)
  } catch (error) {
    const status = (error as { statusCode?: number } | null)?.statusCode
    const reason: Failure =
      status === 404 ? 'missing' : status === 401 || status === 403 ? 'denied' : 'unreachable'
    return { ...request, reason }
  }
  if (
    !packument?.versions ||
    typeof packument.versions !== 'object' ||
    Array.isArray(packument.versions)
  ) {
    return { ...request, reason: 'unreachable' }
  }
  if (packument.name && packument.name !== target) return { ...request, reason: 'unreachable' }
  const version = resolveSpecifier(packument, range)
  if (!version || typeof version !== 'string' || !Object.hasOwn(packument.versions, version)) {
    return { ...request, reason: 'missingVersion' }
  }
  const manifest = packument.versions[version]
  if (
    !manifest ||
    typeof manifest !== 'object' ||
    Array.isArray(manifest) ||
    (manifest.deprecated && typeof manifest.deprecated !== 'string') ||
    !isValid(version) ||
    (manifest.version && manifest.version !== version)
  ) {
    return { ...request, reason: 'unreachable' }
  }
  return { ...request, version, manifest }
}

export async function checkAirgapCoverage(
  packageName: string,
  rootVersion: string,
  advisoryPath: string,
) {
  const snapshot = await loadAdvisorySnapshot(advisoryPath)
  const issues: Issue[] = []
  const packages: Array<{
    name: string
    version: string
    depth: DependencyDepth
    path: string[]
    deprecated?: string
    advisory: ReturnType<typeof matchAdvisories>
  }> = []
  const visited = new Set<string>()
  let level: DependencyRequest[] = [
    { name: packageName, range: rootVersion, path: [], optional: false },
  ]
  let scheduled = 1
  let truncated = false

  // Limit edges as well as unique versions. A single manifest can declare thousands of aliases.
  while (level.length) {
    const results = await mapWithConcurrency(
      level,
      ({ name, range }) => resolveAirgapDependency(name, range),
      CONCURRENCY,
    )
    const next: DependencyRequest[] = []
    for (const [i, result] of results.entries()) {
      const request = level[i]!
      const { name, range } = result
      if ('reason' in result) {
        issues.push({
          name,
          range,
          parent: request.path.at(-1),
          optional: request.optional,
          reason: result.reason,
        })
        continue
      }
      const { version, manifest } = result
      const key = `${name}@${version}`
      if (visited.has(key)) continue
      visited.add(key)
      const path = [...request.path, key]
      packages.push({
        name,
        version,
        path,
        depth: path.length === 1 ? 'root' : path.length === 2 ? 'direct' : 'transitive',
        deprecated: manifest.deprecated || undefined,
        advisory: matchAdvisories(snapshot, name, version),
      })

      for (const deps of [manifest.dependencies, manifest.optionalDependencies]) {
        if (!deps) continue
        for (const dep in deps) {
          if (!Object.hasOwn(deps, dep)) continue
          if (scheduled >= MAX_REQUESTS || path.length > MAX_DEPTH) {
            truncated = true
            break
          }
          const optional = deps === manifest.optionalDependencies
          if (!optional && Object.hasOwn(manifest.optionalDependencies ?? {}, dep)) continue
          const spec = deps[dep]
          next.push({ name: dep, range: typeof spec === 'string' ? spec : '', path, optional })
          scheduled++
        }
      }
    }
    level = next
  }
  return {
    packages,
    issues,
    truncated,
    advisory: advisoryStatus(snapshot, Boolean(advisoryPath)),
  }
}
