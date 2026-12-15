import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import * as v from 'valibot'
import type { Availability, AvailabilityRecord, AvailabilityStore } from '../availability'
import type { SearchIndexEntry } from '../search'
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

const MAX_RECORDS = 10_000
const SYNC_INTERVAL_MS = 30_000
const READ_CONCURRENCY = 16

function mergeEntry(
  existing: SearchIndexEntry | undefined,
  incoming: SearchIndexEntry,
): SearchIndexEntry {
  if (!existing || existing.version !== incoming.version) return incoming
  return {
    ...incoming,
    description: incoming.description || existing.description,
    keywords: incoming.keywords.length ? incoming.keywords : existing.keywords,
    maintainers: incoming.maintainers?.length ? incoming.maintainers : existing.maintainers,
    modified: incoming.modified || existing.modified,
    homepage: incoming.homepage || existing.homepage,
    repository: incoming.repository || existing.repository,
  }
}

function hasMetadataGain(existing: SearchIndexEntry, merged: SearchIndexEntry): boolean {
  if (existing.version !== merged.version) return true
  if (!existing.description && merged.description) return true
  if (existing.keywords.length === 0 && merged.keywords.length > 0) return true
  if (!existing.maintainers?.length && merged.maintainers?.length) return true
  if (!existing.modified && merged.modified) return true
  if (!existing.homepage && merged.homepage) return true
  if (!existing.repository && merged.repository) return true
  return false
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
  const discovered = new Map<string, { checkedAt: number; entry: SearchIndexEntry }>()
  const pending = new Map<string, Promise<Availability | undefined>>()
  let dirReady: Promise<unknown> | undefined
  let warned = false
  let lastSyncedAt = Number.NEGATIVE_INFINITY
  let lastDirSignature = ''
  let syncing: Promise<void> | undefined

  // Direct-mapped slots bound storage per registry even for arbitrary misses.
  // A collision is a cache miss, including for records with a null entry.
  const dir = join(root, 'v3', digest(registryUrl))
  const fileFor = (name: string) => join(dir, `${digest(name).slice(0, 4)}.json`)
  const fresh = (record: AvailabilityRecord) =>
    isFresh(record, now(), record.entry === null ? negativeTtlMs : ttlMs)

  function remember(name: string, record: AvailabilityRecord) {
    if (records.size >= MAX_RECORDS) records.delete(records.keys().next().value!)
    records.set(name, record)
  }

  function trackDiscovered(name: string, entry: Availability, checkedAt: number) {
    const key = name.toLowerCase()
    if (!entry) {
      discovered.delete(key)
      return
    }
    if (discovered.has(key)) discovered.delete(key)
    else if (discovered.size >= MAX_RECORDS) discovered.delete(discovered.keys().next().value!)
    discovered.set(key, { checkedAt, entry })
  }

  async function read(name: string): Promise<AvailabilityRecord | undefined> {
    try {
      const record = v.parse(recordSchema, JSON.parse(await readFile(fileFor(name), 'utf8')))
      if (record.name !== name) return
      if (record.entry && record.entry.name.toLowerCase() !== name.toLowerCase()) return
      if (fresh(record)) trackDiscovered(name, record.entry, record.checkedAt)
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

  async function syncFromDisk(): Promise<void> {
    let info: Awaited<ReturnType<typeof stat>>
    try {
      info = await stat(dir, { bigint: true })
    } catch {
      lastSyncedAt = now()
      return
    }
    const signature = `${info.mtimeNs}:${info.ctimeNs}`
    if (signature === lastDirSignature) {
      lastSyncedAt = now()
      return
    }
    let files: string[]
    try {
      files = (await readdir(dir)).filter(name => name.endsWith('.json') && !name.startsWith('.'))
    } catch {
      lastSyncedAt = now()
      return
    }

    for (let offset = 0; offset < files.length; offset += READ_CONCURRENCY) {
      const batch = files.slice(offset, offset + READ_CONCURRENCY)
      const parsed = await Promise.all(
        batch.map(async file => {
          try {
            return v.parse(recordSchema, JSON.parse(await readFile(join(dir, file), 'utf8')))
          } catch {
            return undefined
          }
        }),
      )
      for (const record of parsed) {
        if (!record) continue
        const inMem = records.get(record.name)
        if (record.entry === null) {
          if (fresh(record) && (!inMem || inMem.checkedAt <= record.checkedAt)) {
            discovered.delete(record.name.toLowerCase())
          }
          continue
        }
        if (record.entry.name.toLowerCase() !== record.name.toLowerCase()) continue
        if (inMem && inMem.checkedAt > record.checkedAt) continue
        const existing = discovered.get(record.name.toLowerCase())
        if (existing && existing.checkedAt > record.checkedAt) continue
        trackDiscovered(
          record.name,
          mergeEntry(existing?.entry, record.entry),
          Math.max(existing?.checkedAt ?? 0, record.checkedAt),
        )
      }
    }
    lastDirSignature = signature
    lastSyncedAt = now()
  }

  async function check(name: string): Promise<Availability | undefined> {
    const entry = await lookup(name)
    if (entry === undefined) return undefined

    const existing = records.get(name)?.entry ?? discovered.get(name.toLowerCase())?.entry
    const merged = entry ? mergeEntry(existing ?? undefined, entry) : null
    const checkedAt = now()
    const record = { checkedAt, entry: merged }
    remember(name, record)
    trackDiscovered(name, merged, checkedAt)
    await write(name, record)
    return merged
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

    async remember(entry) {
      if (!entry.name || !entry.version) return
      let existingRecord = records.get(entry.name)
      if (!existingRecord) {
        existingRecord = await read(entry.name)
        if (existingRecord && fresh(existingRecord)) remember(entry.name, existingRecord)
      }
      const existingEntry = existingRecord?.entry ?? discovered.get(entry.name.toLowerCase())?.entry
      const merged = mergeEntry(existingEntry ?? undefined, entry)
      if (
        existingRecord &&
        fresh(existingRecord) &&
        existingRecord.entry &&
        !hasMetadataGain(existingRecord.entry, merged)
      ) {
        trackDiscovered(entry.name, existingRecord.entry, existingRecord.checkedAt)
        return
      }
      const checkedAt = now()
      const record: AvailabilityRecord = { checkedAt, entry: merged }
      remember(entry.name, record)
      trackDiscovered(entry.name, merged, checkedAt)
      await write(entry.name, record)
    },

    async list() {
      if (now() - lastSyncedAt >= SYNC_INTERVAL_MS) {
        syncing ??= syncFromDisk().finally(() => {
          syncing = undefined
        })
        await syncing
      }
      return Array.from(discovered.values(), item => item.entry)
    },
  }
}
