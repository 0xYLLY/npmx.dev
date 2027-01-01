import { getTransitiveDependencyCount } from '~/utils/npm/dependency-count'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeEach, describe, expect, it, vi } from 'vite-plus/test'
import {
  advisoryStatus,
  loadAdvisorySnapshot,
  matchAdvisories,
  parseAdvisorySnapshot,
} from '#server/utils/airgap-advisories'
import { checkAirgapCoverage } from '#server/utils/airgap-coverage'

const directory = await mkdtemp(join(tmpdir(), 'airgap-advisories-'))
const path = join(directory, 'test.json')
afterAll(() => rm(directory, { recursive: true }))
const config = { public: { airgap: true }, airgapAdvisoryPath: path }
const fetchPackage = vi.fn()
const fetchOsv = vi.fn()
vi.stubGlobal('useRuntimeConfig', () => config)
vi.stubGlobal('defineCachedFunction', (fn: unknown) => fn)
vi.stubGlobal('fetchNpmPackage', fetchPackage)
vi.stubGlobal('$fetch', fetchOsv)
const { analyzeDependencyTree, analyzeDirectDependencyHealth } =
  await import('#server/utils/dependency-analysis')

const entry = { id: 'TEST-1', range: '>=1.0.0 <1.3.0 || 2.0.0', severity: 'high' }
const snapshot = {
  schemaVersion: 1,
  updatedAt: new Date(Date.now() - 8 * 86400000).toISOString(),
  packages: [
    { name: '@sample/dep', advisories: [entry] },
    { name: 'root', advisories: [] },
  ],
}

beforeEach(async () => {
  vi.resetAllMocks()
  config.airgapAdvisoryPath = path
  await writeFile(path, JSON.stringify(snapshot))
})

describe('offline advisory coverage', () => {
  it('reports freshness, ranges, exclusions, explicit empty lists and missing data separately', async () => {
    const index = await loadAdvisorySnapshot(path)
    expect(advisoryStatus(index, true)).toMatchObject({ state: 'stale', count: 1, packages: 2 })
    expect(matchAdvisories(index, '@sample/dep', '1.2.0')?.counts.high).toBe(1)
    expect(matchAdvisories(index, '@sample/dep', '2.0.0')?.counts.high).toBe(1)
    expect(matchAdvisories(index, '@sample/dep', '1.3.0')?.counts.total).toBe(0)
    expect(matchAdvisories(index, 'root', '1.0.0')?.counts.total).toBe(0)
    expect(matchAdvisories(index, 'other', '1.0.0')).toBeNull()
    expect(matchAdvisories(null, 'root', '1.0.0')).toBeNull()
    expect(advisoryStatus(null, false).state).toBe('disabled')
    await writeFile(path, '{')
    expect(advisoryStatus(await loadAdvisorySnapshot(path), true).state).toBe('unavailable')
    await writeFile(path, JSON.stringify({ ...snapshot, updatedAt: new Date().toISOString() }))
    expect(advisoryStatus(await loadAdvisorySnapshot(path), true).state).toBe('ready')
  })

  it('rejects incompatible snapshots, duplicate entries, invalid dates, unsafe IDs and ranges', () => {
    for (const changes of [
      { schemaVersion: 2 },
      { updatedAt: 'yesterday' },
      { updatedAt: new Date(Date.now() + 86400000).toISOString() },
      { packages: [...snapshot.packages, ...snapshot.packages] },
      ...[[entry, entry], [{ ...entry, range: 'invalid' }], [{ ...entry, id: '../bad' }]].map(
        advisories => ({
          packages: [{ name: 'root', advisories }],
        }),
      ),
    ]) {
      expect(() => parseAdvisorySnapshot({ ...snapshot, ...changes })).toThrow(/invalid|duplicate/i)
    }
  })
})

function fixture(name: string) {
  if (name === 'root')
    return {
      'dist-tags': { latest: '1.0.0' },
      'versions': {
        '1.0.0': {
          dependencies: {
            first: 'npm:@sample/dep@^1',
            second: 'npm:@sample/dep@2.x',
            tarball: 'https://example.invalid/private.tgz',
            invalid: 'npm:../bad@1',
            denied: 'latest',
          },
          optionalDependencies: { offline: '*' },
        },
      },
    }
  if (name === '@sample/dep')
    return {
      versions: {
        '1.0.0': {},
        '1.2.0': {
          deprecated: 'Test warning',
          dependencies: { missing: '^1.0.0', root: '1', absent: '~1' },
        },
        '2.0.0': {},
      },
    }
  if (name === 'absent') return { versions: { '2.0.0': {} } }
  throw Object.assign(new Error('private error'), {
    statusCode: name === 'denied' ? 403 : name === 'missing' ? 404 : 503,
  })
}

describe('registry coverage', () => {
  it('resolves aliases and multiple versions, stops cycles and classifies gaps without disclosing URLs', async () => {
    fetchPackage.mockImplementation(fixture)
    const report = await checkAirgapCoverage('root', 'latest', path)
    expect(report.packages.map(pkg => pkg.version)).toEqual(['1.0.0', '1.2.0', '2.0.0'])
    expect(report.issues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          name: 'missing',
          parent: '@sample/dep@1.2.0',
          reason: 'missing',
        }),
        expect.objectContaining({ name: 'absent', range: '~1', reason: 'missingVersion' }),
        expect.objectContaining({ name: 'offline', optional: true, reason: 'unreachable' }),
        expect.objectContaining({ name: 'denied', reason: 'denied' }),
        expect.objectContaining({ name: 'invalid', reason: 'unsupported' }),
        expect.objectContaining({ name: 'tarball', reason: 'unsupported' }),
      ]),
    )
    expect(JSON.stringify(report)).not.toMatch(/private|https:|\.\.\/bad/)
    expect(fetchPackage).not.toHaveBeenCalledWith('first')
    expect(fetchPackage).not.toHaveBeenCalledWith('../bad')
    expect(report.truncated).toBe(false)
  })

  it('caps both broad and deep graphs and flags partial results', async () => {
    fetchPackage.mockImplementation((name: string) => ({
      versions: {
        '1.0.0': {
          dependencies:
            name === 'root'
              ? Object.fromEntries(Array.from({ length: 300 }, (_, i) => [`dep-${i}`, '*']))
              : {},
        },
      },
    }))
    const tree = await analyzeDependencyTree('root', '*')
    expect(tree.truncated).toBe(true)
    expect(getTransitiveDependencyCount(tree, 300)).toBeNull()
    expect(fetchPackage).toHaveBeenCalledTimes(120)
    fetchPackage.mockClear().mockImplementation((name: string) => ({
      versions: { '1.0.0': { dependencies: { [`${name}-next`]: '*' } } },
    }))
    expect((await checkAirgapCoverage('root', '*', '')).truncated).toBe(true)
    expect(fetchPackage).toHaveBeenCalledTimes(13)
  })

  it('bypasses the endpoint cache across replacements of the same advisory file', async () => {
    fetchPackage.mockImplementation(fixture)
    const header = vi.fn()
    vi.stubGlobal('setResponseHeader', header)
    vi.stubGlobal('getRouterParam', () => 'root/v/1.0.0')
    vi.stubGlobal('parsePackageParams', () => ({ rawPackageName: 'root', rawVersion: '1.0.0' }))
    vi.stubGlobal('analyzeDependencyTree', analyzeDependencyTree)
    vi.stubGlobal(
      'defineCachedEventHandler',
      (
        handler: (event: unknown) => Promise<unknown>,
        options: { shouldBypassCache: (event: unknown) => boolean },
      ) => {
        let cached: Promise<unknown> | undefined
        return (event: unknown) =>
          options.shouldBypassCache(event) ? handler(event) : (cached ??= handler(event))
      },
    )
    const { default: handler } = await import('#server/api/registry/vulnerabilities/[...pkg].get')
    await expect(handler({} as never)).resolves.toMatchObject({ totalCounts: { high: 2 } })
    await writeFile(path, 'invalid')
    await expect(handler({} as never)).resolves.toMatchObject({
      advisory: { state: 'unavailable' },
      totalCounts: { high: 0 },
    })
    expect(header).toHaveBeenCalledWith(expect.anything(), 'cache-control', 'no-store')
  })

  it('keeps deprecations and skips all OSV calls for both dependency health paths', async () => {
    fetchPackage.mockImplementation(fixture)
    const deps = { alias: 'npm:@sample/dep@^1' }
    const tree = await analyzeDependencyTree('root', '1.0.0')
    expect(tree.totalCounts.high).toBe(2)
    expect(tree.deprecatedPackages[0]?.message).toBe('Test warning')
    expect((await analyzeDirectDependencyHealth(deps)).vulnerable.alias?.counts.high).toBe(1)
    config.airgapAdvisoryPath = ''
    const unknown = await analyzeDependencyTree('root', '1.0.0')
    expect(unknown.totalPackages).toBe(3)
    expect(unknown.unresolvedPackages).toBeGreaterThan(0)
    expect(unknown.failedQueries).toBe(unknown.totalPackages + unknown.unresolvedPackages!)
    expect(getTransitiveDependencyCount(unknown)).toBeNull()
    expect(unknown.deprecatedPackages).toEqual(tree.deprecatedPackages)
    expect(await analyzeDirectDependencyHealth(deps)).toMatchObject({
      unknown: ['alias'],
      deprecated: { alias: { message: 'Test warning' } },
      vulnerable: {},
    })
    expect(fetchOsv).not.toHaveBeenCalled()
  })
})
