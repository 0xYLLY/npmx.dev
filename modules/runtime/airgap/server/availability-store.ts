import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import * as v from 'valibot'
import type { Availability, AvailabilityRecord, AvailabilityStore } from '../availability'
import { isFresh } from '../availability'

export interface AvailabilityStoreOptions {
  /** Directory holding one record file per package. It may be shared by several servers. */
  dir: string
  registryUrl: string
  /** How long an answer is trusted before the registry is asked again. */
  ttlMs: number
  negativeTtlMs?: number
  /** Asks the registry. `null` means it doesn't have the package; `undefined` means it couldn't be asked. */
  lookup: (name: string) => Promise<Availability | undefined>
  now?: () => number
}

const recordSchema = v.object({
  name: v.string(),
  checkedAt: v.number(),
  entry: v.nullable(
    v.object({
      name: v.string(),
      version: v.pipe(v.string(), v.nonEmpty()),
      versions: v.optional(v.array(v.string())),
      weeklyDownloads: v.optional(v.number()),
      description: v.string(),
      keywords: v.array(v.string()),
      modified: v.string(),
      maintainers: v.optional(v.array(v.string())),
      homepage: v.optional(v.string()),
      repository: v.optional(v.string()),
    }),
  ),
})

function digest(value: string) {
  return createHash('sha256').update(value).digest('hex')
}

/**
 * Remembers which packages the registry has, in memory and in one small file
 * per package. Files are replaced by renaming a finished temporary file, so
 * servers sharing the directory never read a partly written record.
 */
export function createAvailabilityStore({
  dir: root,
  registryUrl,
  ttlMs,
  negativeTtlMs = Math.min(ttlMs, 5 * 60 * 1000),
  lookup,
  now = Date.now,
}: AvailabilityStoreOptions): AvailabilityStore {
  const records = new Map<string, AvailabilityRecord>()
  const pending = new Map<string, Promise<Availability | undefined>>()
  let dirReady: Promise<unknown> | undefined
  let warned = false

  // Direct-mapped slots bound storage per registry even for arbitrary misses.
  // A collision is a cache miss, including for records with a null entry.
  const dir = join(root, 'v3', digest(registryUrl))
  const fileFor = (name: string) => join(dir, `${digest(name).slice(0, 4)}.json`)
  const fresh = (record: AvailabilityRecord) =>
    isFresh(record, now(), record.entry === null ? negativeTtlMs : ttlMs)

  function remember(name: string, record: AvailabilityRecord) {
    if (records.size >= 10_000) records.delete(records.keys().next().value!)
    records.set(name, record)
  }

  async function read(name: string): Promise<AvailabilityRecord | undefined> {
    try {
      const record = v.parse(recordSchema, JSON.parse(await readFile(fileFor(name), 'utf8')))
      if (record.name !== name) return
      if (record.entry && record.entry.name.toLowerCase() !== name.toLowerCase()) return
      return record
    } catch {
      // No record yet, or one that can't be read: the registry is asked again.
      return undefined
    }
  }

  async function write(name: string, record: AvailabilityRecord): Promise<void> {
    const data = JSON.stringify({ name, ...record })
    if (Buffer.byteLength(data) > 8192) return
    const temporary = join(dir, `.${randomUUID()}.tmp`)
    try {
      await (dirReady ??= mkdir(dir, { recursive: true }))
      await writeFile(temporary, data)
      await rename(temporary, fileFor(name))
    } catch {
      dirReady = undefined
      await rm(temporary, { force: true }).catch(() => {})
      // The answer stays in memory, so search keeps working without the directory.
      if (!warned) console.warn('[airgap] Could not save the availability cache')
      warned = true
    }
  }

  async function check(name: string): Promise<Availability | undefined> {
    const entry = await lookup(name)
    if (entry === undefined) return undefined

    const record = { checkedAt: now(), entry }
    remember(name, record)
    await write(name, record)
    return entry
  }

  return {
    async get(name) {
      let record = records.get(name)
      if (!record || !fresh(record)) {
        // Another server sharing the directory may have a newer answer.
        record = await read(name)
        if (record && fresh(record)) remember(name, record)
      }
      return record && fresh(record) ? record.entry : undefined
    },

    check(name) {
      let request = pending.get(name)
      if (!request) {
        request = check(name).finally(() => pending.delete(name))
        pending.set(name, request)
      }
      return request
    },
  }
}
