import { readFile, stat } from 'node:fs/promises'
import * as v from 'valibot'
import { isValid, isValidRange, satisfies } from 'verkit'
import { PackageNameSchema } from '#shared/schemas/package'
import type { VulnerabilityCounts, VulnerabilitySummary } from '#shared/types/dependency-analysis'

const MAX_BYTES = 16 * 1024 * 1024
const WEEK = 7 * 24 * 60 * 60 * 1000

const advisorySchema = v.strictObject({
  id: v.pipe(v.string(), v.regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/)),
  range: v.pipe(
    v.string(),
    v.trim(),
    v.nonEmpty(),
    v.maxLength(256),
    v.check(s => isValidRange(s)),
  ),
  severity: v.picklist(['critical', 'high', 'moderate', 'low', 'unknown']),
  summary: v.optional(v.pipe(v.string(), v.maxLength(500))),
  fixedIn: v.optional(
    v.pipe(
      v.string(),
      v.maxLength(128),
      v.check(s => isValid(s)),
    ),
  ),
})

const snapshotSchema = v.strictObject({
  schemaVersion: v.literal(1),
  updatedAt: v.pipe(v.string(), v.isoTimestamp()),
  packages: v.array(
    v.strictObject({
      name: v.pipe(PackageNameSchema, v.maxLength(214)),
      advisories: v.pipe(v.array(advisorySchema), v.maxLength(100)),
    }),
  ),
})

type Advisory = v.InferOutput<typeof advisorySchema>
type Snapshot = {
  updatedAt: string
  index: Map<string, Advisory[]>
  count: number
}

export function parseAdvisorySnapshot(data: unknown): Snapshot {
  const { updatedAt, packages } = v.parse(snapshotSchema, data)
  if (!Number.isFinite(Date.parse(updatedAt)) || Date.parse(updatedAt) > Date.now()) {
    throw new Error('Invalid snapshot date')
  }
  const index = new Map<string, Advisory[]>()
  let count = 0
  for (const { name, advisories } of packages) {
    if (index.has(name) || new Set(advisories.map(a => a.id)).size !== advisories.length) {
      throw new Error('Duplicate snapshot entry')
    }
    index.set(name, advisories)
    count += advisories.length
  }
  return { updatedAt, index, count }
}

// A replacement file invalidates the parsed index. Never serve the previous index on error.
let cached: { path: string; revision: string; snapshot: Promise<Snapshot> } | undefined

export async function loadAdvisorySnapshot(path: string): Promise<Snapshot | null> {
  if (!path) return null
  try {
    const file = await stat(path)
    if (!file.isFile() || file.size > MAX_BYTES) return null
    const revision = `${file.ino}:${file.size}:${file.mtimeMs}:${file.ctimeMs}`
    if (cached?.path !== path || cached.revision !== revision) {
      const snapshot = readFile(path, 'utf8').then(raw => parseAdvisorySnapshot(JSON.parse(raw)))
      cached = { path, revision, snapshot }
    }
    return await cached.snapshot
  } catch {
    // Filesystem and validation errors can include private paths or advisory content.
    return null
  }
}

export function advisoryStatus(snapshot: Snapshot | null, configured: boolean) {
  const updatedAt = snapshot?.updatedAt ?? null
  return {
    state: updatedAt
      ? Date.now() - Date.parse(updatedAt) > WEEK
        ? 'stale'
        : 'ready'
      : configured
        ? 'unavailable'
        : 'disabled',
    updatedAt,
    count: snapshot?.count ?? null,
    packages: snapshot?.index.size ?? null,
  } as const
}

/** An explicit empty package entry certifies zero matches. An absent package is unknown. */
export function matchAdvisories(snapshot: Snapshot | null, name: string, version: string) {
  const advisories = snapshot?.index.get(name)
  if (!advisories || !isValid(version)) return null
  const counts: VulnerabilityCounts = { total: 0, critical: 0, high: 0, moderate: 0, low: 0 }
  const vulnerabilities: VulnerabilitySummary[] = []
  for (const { id, range, severity, summary, fixedIn } of advisories) {
    if (!satisfies(version, range)) continue
    counts.total++
    if (severity !== 'unknown') counts[severity]++
    vulnerabilities.push({
      id,
      severity,
      summary: summary || id,
      fixedIn,
      aliases: [],
      url: '/airgap',
    })
  }
  return { counts, vulnerabilities }
}
