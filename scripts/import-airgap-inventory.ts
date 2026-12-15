import { randomUUID } from 'node:crypto'
import { rename, rm, writeFile } from 'node:fs/promises'
import process from 'node:process'
import { createInterface } from 'node:readline'
import * as v from 'valibot'
import { inventorySchema } from '../modules/runtime/airgap/search.ts'

const metadata = v.object({
  description: v.nullish(v.string()),
  maintainers: v.optional(v.array(v.object({ name: v.string() }))),
  keywords: v.optional(v.array(v.string())),
})

const packument = v.object({
  ...metadata.entries,
  'name': v.string(),
  'dist-tags': v.object({ latest: v.string() }),
  'versions': v.record(v.string(), v.unknown()),
  'time': v.optional(v.record(v.string(), v.string())),
})

async function run(destination: string) {
  const packages = []
  const input = createInterface({ input: process.stdin, crlfDelay: Infinity })
  for await (const line of input) {
    if (!line.trim()) continue
    const pkg = v.parse(packument, JSON.parse(line))
    const version = pkg['dist-tags'].latest
    const manifest = v.parse(metadata, pkg.versions[version])
    packages.push({
      name: pkg.name,
      version,
      versions: Object.keys(pkg.versions),
      description: pkg.description ?? manifest.description ?? '',
      keywords: manifest.keywords ?? pkg.keywords ?? [],
      maintainers: (pkg.maintainers ?? manifest.maintainers ?? []).map(person => person.name),
      modified: pkg.time?.[version],
    })
  }
  if (!packages.length) throw new Error('Empty input')
  const snapshot = v.parse(inventorySchema, {
    schemaVersion: 1,
    updatedAt: new Date().toISOString(),
    packages,
  })
  const temporary = `${destination}.${randomUUID()}.tmp`
  try {
    await writeFile(temporary, JSON.stringify(snapshot), { flag: 'wx', mode: 0o600 })
    await rename(temporary, destination)
  } finally {
    await rm(temporary, { force: true })
  }
}

const destination = process.argv[2]
if (!destination) {
  console.error('Usage: node scripts/import-airgap-inventory.ts OUTPUT < packuments.ndjson')
  process.exitCode = 1
} else {
  try {
    await run(destination)
  } catch {
    console.error('Could not import inventory. Check input packuments and output permissions.')
    process.exitCode = 1
  }
}
