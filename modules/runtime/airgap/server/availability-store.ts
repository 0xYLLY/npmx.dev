import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { Availability, AvailabilityRecord, AvailabilityStore } from '../availability'
import { isFresh } from '../availability'

export interface AvailabilityStoreOptions {
  /** Directory holding one record file per package. It may be shared by several servers. */
  dir: string
  /** How long an answer is trusted before the registry is asked again. */
  ttlMs: number
  /** Asks the registry. `null` means it doesn't have the package; `undefined` means it couldn't be asked. */
  lookup: (name: string) => Promise<Availability | undefined>
  now?: () => number
}

/**
 * Remembers which packages the registry has, in memory and in one small file
 * per package. Files are replaced by renaming a finished temporary file, so
 * servers sharing the directory never read a partly written record.
 */
export function createAvailabilityStore({
  dir,
  ttlMs,
  lookup,
  now = Date.now,
}: AvailabilityStoreOptions): AvailabilityStore {
  const records = new Map<string, AvailabilityRecord>()
  const pending = new Map<string, Promise<Availability | undefined>>()
  let dirReady: Promise<unknown> | undefined

  const fileFor = (name: string) => join(dir, `${encodeURIComponent(name)}.json`)

  async function read(name: string): Promise<AvailabilityRecord | undefined> {
    try {
      const record = JSON.parse(await readFile(fileFor(name), 'utf8')) as AvailabilityRecord
      return typeof record?.checkedAt === 'number' ? record : undefined
    } catch {
      // No record yet, or one that can't be read: the registry is asked again.
      return undefined
    }
  }

  async function write(name: string, record: AvailabilityRecord): Promise<void> {
    const temporary = join(dir, `.${randomUUID()}.tmp`)
    try {
      await (dirReady ??= mkdir(dir, { recursive: true }))
      await writeFile(temporary, JSON.stringify(record))
      await rename(temporary, fileFor(name))
    } catch (error) {
      dirReady = undefined
      await rm(temporary, { force: true }).catch(() => {})
      // The answer stays in memory, so search keeps working without the directory.
      // eslint-disable-next-line no-console
      console.warn(`[airgap] could not save the availability of ${name} in ${dir}:`, error)
    }
  }

  async function check(name: string): Promise<Availability | undefined> {
    const entry = await lookup(name)
    if (entry === undefined) return undefined

    const record = { checkedAt: now(), entry }
    records.set(name, record)
    await write(name, record)
    return entry
  }

  return {
    async get(name) {
      let record = records.get(name)
      if (!record || !isFresh(record, now(), ttlMs)) {
        // Another server sharing the directory may have a newer answer.
        record = await read(name)
        if (record) records.set(name, record)
      }
      return record && isFresh(record, now(), ttlMs) ? record.entry : undefined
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
