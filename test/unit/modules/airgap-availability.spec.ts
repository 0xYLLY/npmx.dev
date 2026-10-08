import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, onTestFinished } from 'vitest'
import {
  availablePage,
  type Availability,
  type AvailabilityStore,
} from '../../../modules/runtime/airgap/availability'
import type { SearchIndexEntry, SearchMatch } from '../../../modules/runtime/airgap/search'
import { createAvailabilityStore } from '../../../modules/runtime/airgap/server/availability-store'

function entry(name: string, extra: Partial<SearchIndexEntry> = {}): SearchIndexEntry {
  return {
    name,
    version: '1.0.0',
    description: '',
    keywords: [],
    modified: '2026-01-01T00:00:00.000Z',
    weeklyDownloads: 100,
    ...extra,
  }
}

const matches = (...names: string[]): SearchMatch[] =>
  names.map((name, index) => ({ entry: entry(name), score: names.length - index }))

/** A store that knows `known` already and answers `check` from `answers`. */
function fakeStore(
  answers: Record<string, Availability | undefined>,
  known: Record<string, Availability> = {},
) {
  const checked: string[] = []
  const store: AvailabilityStore = {
    get: async name => known[name],
    check: async name => {
      checked.push(name)
      return answers[name]
    },
  }
  return { store, checked }
}

const options = { from: 0, size: 10, maxChecks: 10, concurrency: 2 }
const names = (page: { results: { package: { name: string } }[] }) =>
  page.results.map(result => result.package.name)

describe('availablePage', () => {
  it('leaves out packages the registry does not have', async () => {
    const { store } = fakeStore({ a: entry('a'), b: null, c: entry('c') })

    const page = await availablePage(matches('a', 'b', 'c'), store, options)

    expect(names(page)).toEqual(['a', 'c'])
    expect(page.total).toBe(2)
  })

  it('shows the registry version and keeps the index download count', async () => {
    const { store } = fakeStore({ a: entry('a', { version: '0.9.0', weeklyDownloads: 0 }) })

    const page = await availablePage(matches('a'), store, options)

    expect(page.results[0]?.package.version).toBe('0.9.0')
    expect(page.results[0]?.downloads.weekly).toBe(100)
  })

  it('fills the page past missing packages and stops once it is full', async () => {
    const { store, checked } = fakeStore({ a: null, b: null, c: entry('c'), d: entry('d') })

    const page = await availablePage(matches('a', 'b', 'c', 'd', 'e', 'f'), store, {
      ...options,
      size: 2,
    })

    expect(names(page)).toEqual(['c', 'd'])
    expect(checked).toEqual(['a', 'b', 'c', 'd'])
  })

  it('pages over the available packages only', async () => {
    const { store } = fakeStore({ a: entry('a'), b: null, c: entry('c'), d: entry('d') })

    const page = await availablePage(matches('a', 'b', 'c', 'd'), store, {
      ...options,
      from: 1,
      size: 2,
    })

    expect(names(page)).toEqual(['c', 'd'])
  })

  it('does not ask the registry about packages it already knows', async () => {
    const { store, checked } = fakeStore({ c: entry('c') }, { a: entry('a'), b: null })

    const page = await availablePage(matches('a', 'b', 'c'), store, options)

    expect(names(page)).toEqual(['a', 'c'])
    expect(checked).toEqual(['c'])
  })

  it('lists packages it could not check', async () => {
    const { store, checked } = fakeStore({ a: undefined, b: null, c: entry('c') })

    const page = await availablePage(matches('a', 'b', 'c'), store, {
      ...options,
      maxChecks: 2,
      concurrency: 1,
    })

    expect(checked).toEqual(['a', 'b'])
    expect(names(page)).toEqual(['a', 'c'])
  })
})

async function temporaryDir() {
  const dir = await mkdtemp(join(tmpdir(), 'npmx-availability-'))
  onTestFinished(() => rm(dir, { recursive: true, force: true }))
  return dir
}

function registry(packages: Record<string, Availability | undefined>) {
  const calls: string[] = []
  const lookup = async (name: string) => {
    calls.push(name)
    return packages[name]
  }
  return { lookup, calls }
}

describe('createAvailabilityStore', () => {
  it('remembers answers, including missing packages', async () => {
    const { lookup, calls } = registry({ 'a': entry('a'), '@scope/b': null })
    const store = createAvailabilityStore({ dir: await temporaryDir(), ttlMs: 1000, lookup })

    expect(await store.get('a')).toBeUndefined()
    expect(await store.check('a')).toEqual(entry('a'))
    expect(await store.check('@scope/b')).toBeNull()

    expect(await store.get('a')).toEqual(entry('a'))
    expect(await store.get('@scope/b')).toBeNull()
    expect(calls).toEqual(['a', '@scope/b'])
  })

  it('shares answers with another server using the same directory', async () => {
    const dir = await temporaryDir()
    const first = createAvailabilityStore({ dir, ttlMs: 1000, ...registry({ a: entry('a') }) })
    const second = createAvailabilityStore({ dir, ttlMs: 1000, ...registry({}) })

    await first.check('a')

    expect(await second.get('a')).toEqual(entry('a'))
    expect((await readdir(dir)).filter(file => file.endsWith('.tmp'))).toEqual([])
  })

  it('forgets answers older than the time to live', async () => {
    let now = 0
    const { lookup } = registry({ a: entry('a') })
    const store = createAvailabilityStore({
      dir: await temporaryDir(),
      ttlMs: 1000,
      lookup,
      now: () => now,
    })

    await store.check('a')
    now = 999
    expect(await store.get('a')).toEqual(entry('a'))
    now = 1000
    expect(await store.get('a')).toBeUndefined()
  })

  it('does not remember a failed lookup', async () => {
    const { lookup, calls } = registry({ a: undefined })
    const store = createAvailabilityStore({ dir: await temporaryDir(), ttlMs: 1000, lookup })

    expect(await store.check('a')).toBeUndefined()
    expect(await store.get('a')).toBeUndefined()
    await store.check('a')
    expect(calls).toEqual(['a', 'a'])
  })

  it('asks the registry once for simultaneous checks of the same package', async () => {
    const { lookup, calls } = registry({ a: entry('a') })
    const store = createAvailabilityStore({ dir: await temporaryDir(), ttlMs: 1000, lookup })

    await Promise.all([store.check('a'), store.check('a')])

    expect(calls).toEqual(['a'])
  })

  it('ignores a record it cannot read', async () => {
    const dir = await temporaryDir()
    await writeFile(join(dir, 'a.json'), '{"checkedAt":')
    const store = createAvailabilityStore({ dir, ttlMs: 1000, ...registry({}) })

    expect(await store.get('a')).toBeUndefined()
  })

  it('keeps answers in memory when the directory cannot be written', async () => {
    const dir = await temporaryDir()
    const blocked = join(dir, 'file')
    await writeFile(blocked, '')
    const { lookup } = registry({ a: entry('a') })
    const store = createAvailabilityStore({ dir: join(blocked, 'nested'), ttlMs: 1000, lookup })

    expect(await store.check('a')).toEqual(entry('a'))
    expect(await store.get('a')).toEqual(entry('a'))
  })
})
