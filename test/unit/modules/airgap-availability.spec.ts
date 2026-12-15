import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, onTestFinished } from 'vite-plus/test'
import {
  availablePage,
  type Availability,
  type AvailabilityStore,
} from '../../../modules/runtime/airgap/availability'
import type { SearchIndexEntry, SearchMatch } from '../../../modules/runtime/airgap/search'
import {
  createAvailabilityStore,
  type AvailabilityStoreOptions,
} from '../../../modules/runtime/airgap/server/availability-store'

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

  it('shows the registry version without public download estimates', async () => {
    const { store } = fakeStore({ a: entry('a', { version: '0.9.0', weeklyDownloads: 0 }) })

    const page = await availablePage(matches('a'), store, options)

    expect(page.results[0]?.package.version).toBe('0.9.0')
    expect(page.results[0]?.downloads).toBeUndefined()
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

  it('resumes after an entirely missing batch without listing unchecked packages', async () => {
    const { store, checked } = fakeStore({ a: null, b: null, c: entry('c') })

    const page = await availablePage(matches('a', 'b', 'c'), store, {
      ...options,
      maxChecks: 2,
      concurrency: 1,
    })

    expect(checked).toEqual(['a', 'b'])
    expect(names(page)).toEqual([])
    expect(page.total).toBe(0)
    expect(page.continuation).toBeDefined()
    const next = await availablePage(matches('a', 'b', 'c'), store, {
      ...options,
      continuation: page.continuation,
    })
    expect(names(next)).toEqual(['c'])
    expect(next.continuation).toBeUndefined()
    expect(checked).toEqual(['a', 'b', 'c'])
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

function makeStore(config: Omit<AvailabilityStoreOptions, 'registryUrl'>) {
  return createAvailabilityStore({ ...config, registryUrl: 'https://registry.example' })
}

describe('createAvailabilityStore', () => {
  it('isolates persistent records and expires misses before hits', async () => {
    const dir = await temporaryDir()
    let now = 0
    const config = {
      dir,
      ttlMs: 1000,
      negativeTtlMs: 100,
      now: () => now,
      ...registry({ a: entry('a'), b: null }),
    }
    const first = makeStore(config)
    await first.check('a')
    await first.check('b')
    const other = createAvailabilityStore({ ...config, registryUrl: 'https://other.example' })
    expect(await other.get('a')).toBeUndefined()
    expect(await other.get('b')).toBeUndefined()
    now = 100
    const second = makeStore(config)
    expect(await second.get('a')).toMatchObject({ name: 'a' })
    expect(await second.get('b')).toBeUndefined()
  })

  it('reuses an expired miss slot without confusing colliding names or losing other hits', async () => {
    // Both package names hash to the b581 slot.
    const dir = await temporaryDir()
    let now = 0
    const config = {
      dir,
      ttlMs: 1000,
      negativeTtlMs: 100,
      now: () => now,
      ...registry({ 'pkg-290': null, 'pkg-413': entry('pkg-413'), 'a': entry('a') }),
    }
    const store = makeStore(config)
    await store.check('a')
    await store.check('pkg-290')
    expect(await makeStore(config).get('pkg-413')).toBeUndefined()
    now = 101
    await store.check('pkg-413')
    const restarted = makeStore(config)
    expect(await restarted.get('pkg-290')).toBeUndefined()
    expect(await restarted.get('pkg-413')).toMatchObject({ name: 'pkg-413' })
    expect(await restarted.get('a')).toMatchObject({ name: 'a' })
    expect(
      (await readdir(dir, { recursive: true })).filter(name => name.endsWith('.json')),
    ).toHaveLength(2)
  })

  it('remembers answers, including missing packages', async () => {
    const { lookup, calls } = registry({ 'a': entry('a'), '@scope/b': null })
    const store = makeStore({ dir: await temporaryDir(), ttlMs: 1000, lookup })

    expect(await store.get('a')).toBeUndefined()
    expect(await store.check('a')).toEqual(entry('a'))
    expect(await store.check('@scope/b')).toBeNull()

    expect(await store.get('a')).toEqual(entry('a'))
    expect(await store.get('@scope/b')).toBeNull()
    expect(calls).toEqual(['a', '@scope/b'])
  })

  it('shares answers with another server using the same directory', async () => {
    const dir = await temporaryDir()
    const first = makeStore({ dir, ttlMs: 1000, ...registry({ a: entry('a') }) })
    const second = makeStore({ dir, ttlMs: 1000, ...registry({}) })

    await first.check('a')

    expect(await second.get('a')).toEqual(entry('a'))
    expect((await readdir(dir, { recursive: true })).filter(file => file.endsWith('.tmp'))).toEqual(
      [],
    )
  })

  it('forgets answers older than the time to live', async () => {
    let now = 0
    const { lookup } = registry({ a: entry('a') })
    const store = makeStore({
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
    const store = makeStore({ dir: await temporaryDir(), ttlMs: 1000, lookup })

    expect(await store.check('a')).toBeUndefined()
    expect(await store.get('a')).toBeUndefined()
    await store.check('a')
    expect(calls).toEqual(['a', 'a'])
  })

  it('asks the registry once for simultaneous checks of the same package', async () => {
    const { lookup, calls } = registry({ a: entry('a') })
    const store = makeStore({ dir: await temporaryDir(), ttlMs: 1000, lookup })

    await Promise.all([store.check('a'), store.check('a')])

    expect(calls).toEqual(['a'])
  })

  it('ignores a record it cannot read', async () => {
    const dir = await temporaryDir()
    await makeStore({ dir, ttlMs: 1000, ...registry({ a: entry('a') }) }).check('a')
    const file = (await readdir(dir, { recursive: true })).find(name => name.endsWith('.json'))
    await writeFile(join(dir, file!), '{"checkedAt":')
    const store = makeStore({ dir, ttlMs: 1000, ...registry({}) })

    expect(await store.get('a')).toBeUndefined()
  })

  it('keeps answers in memory when the directory cannot be written', async () => {
    const dir = await temporaryDir()
    const blocked = join(dir, 'file')
    await writeFile(blocked, '')
    const { lookup } = registry({ a: entry('a') })
    const store = makeStore({ dir: join(blocked, 'nested'), ttlMs: 1000, lookup })

    expect(await store.check('a')).toEqual(entry('a'))
    expect(await store.get('a')).toEqual(entry('a'))
  })

  it('persists remembered packages across restarts, merges richer metadata, and drops misses', async () => {
    const dir = await temporaryDir()
    let now = 100
    const first = makeStore({ dir, ttlMs: 60_000, now: () => now, ...registry({}) })
    await first.remember?.(
      entry('@corp/widget', {
        version: '2.0.0',
        description: 'Full description',
        keywords: ['ui'],
        maintainers: ['alice'],
      }),
    )
    // Sparse abbreviated update with the same version preserves fuller metadata.
    await first.remember?.(
      entry('@corp/widget', { version: '2.0.0', description: '', keywords: [] }),
    )

    const restarted = makeStore({
      dir,
      ttlMs: 60_000,
      now: () => now,
      ...registry({ '@corp/widget': null }),
    })
    expect(await restarted.list?.()).toEqual([
      expect.objectContaining({
        name: '@corp/widget',
        version: '2.0.0',
        description: 'Full description',
        keywords: ['ui'],
        maintainers: ['alice'],
      }),
    ])
    expect(
      (await readdir(dir, { recursive: true })).filter(name => name.endsWith('.json')),
    ).toHaveLength(1)

    // A later peer write is picked up when the sync interval elapses.
    const peer = makeStore({ dir, ttlMs: 60_000, now: () => now, ...registry({}) })
    await peer.remember?.(entry('private-core', { version: '1.0.0', description: 'Peer entry' }))
    now += 31_000
    const listed = await restarted.list?.()
    expect(listed?.map(item => item.name).sort()).toEqual(['@corp/widget', 'private-core'])

    // Expired positive entries stay discoverable in list() while get() requires re-verification.
    now += 61_000
    expect(await restarted.get('@corp/widget')).toBeUndefined()
    expect((await restarted.list?.())?.map(item => item.name).sort()).toEqual([
      '@corp/widget',
      'private-core',
    ])

    // A 404 check removes the package from the discovered list.
    await restarted.check('@corp/widget')
    expect((await restarted.list?.())?.map(item => item.name)).toEqual(['private-core'])
  })
})
