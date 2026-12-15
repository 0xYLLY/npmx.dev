import { describe, expect, it } from 'vite-plus/test'
import type { Packument } from '#shared/types/npm-registry'
import {
  listVersions,
  parsePackageSpec,
  resolveLatestVersion,
  resolveSpecifier,
} from '../../../modules/runtime/airgap/version-meta'

const packument = {
  'name': 'demo',
  'dist-tags': { latest: '1.2.0', next: '2.0.0-beta.1' },
  'time': {
    'created': '2024-01-01T00:00:00.000Z',
    'modified': '2024-06-01T00:00:00.000Z',
    '1.0.0': '2024-01-01T00:00:00.000Z',
    '1.2.0': '2024-03-01T00:00:00.000Z',
    '1.3.0': '2024-04-01T00:00:00.000Z',
    '2.0.0-beta.1': '2024-05-01T00:00:00.000Z',
  },
  'versions': {
    '1.0.0': { name: 'demo', version: '1.0.0', dist: {}, deprecated: 'use 1.2' },
    '1.2.0': {
      name: 'demo',
      version: '1.2.0',
      engines: { node: '>=18' },
      dist: { integrity: 'sha512-x', attestations: { provenance: {} } },
    },
    '1.3.0': { name: 'demo', version: '1.3.0', dist: {} },
    '2.0.0-beta.1': { name: 'demo', version: '2.0.0-beta.1', dist: {} },
  },
} as unknown as Packument

const now = 1_700_000_000_000

describe('parsePackageSpec', () => {
  it('splits names and specifiers, including scoped names', () => {
    expect(parsePackageSpec('vue')).toEqual({ name: 'vue', specifier: 'latest' })
    expect(parsePackageSpec('vue@^3')).toEqual({ name: 'vue', specifier: '^3' })
    expect(parsePackageSpec('@nuxt/kit')).toEqual({ name: '@nuxt/kit', specifier: 'latest' })
    expect(parsePackageSpec('@nuxt/kit@next')).toEqual({ name: '@nuxt/kit', specifier: 'next' })
  })
})

describe('resolveSpecifier', () => {
  it('resolves dist-tags and exact versions', () => {
    expect(resolveSpecifier(packument, 'next')).toBe('2.0.0-beta.1')
    expect(resolveSpecifier(packument, '1.0.0')).toBe('1.0.0')
  })

  it('prefers latest when it satisfies the range, like npm', () => {
    expect(resolveSpecifier(packument, '^1.0.0')).toBe('1.2.0')
  })

  it('falls back to the highest satisfying version', () => {
    expect(resolveSpecifier(packument, '>=1.3.0 <2')).toBe('1.3.0')
    expect(resolveSpecifier(packument, '^9')).toBeNull()
  })
})

describe('resolveLatestVersion', () => {
  it('handles a mirror without publish times or distribution metadata', () => {
    const sparse = {
      'name': 'demo',
      'dist-tags': { latest: '1.0.0' },
      'versions': { '1.0.0': { version: '1.0.0' } },
    } as unknown as Packument
    expect(resolveLatestVersion(sparse, 'latest', { metadata: true, now })).toMatchObject({
      version: '1.0.0',
      publishedAt: null,
      provenance: false,
      integrity: undefined,
    })
  })

  it('reports the resolved version with its publish time and optional metadata', () => {
    expect(resolveLatestVersion(packument, 'latest', { metadata: true, now })).toEqual({
      name: 'demo',
      version: '1.2.0',
      specifier: 'latest',
      publishedAt: '2024-03-01T00:00:00.000Z',
      lastSynced: now,
      time: '2024-03-01T00:00:00.000Z',
      engines: { node: '>=18' },
      deprecated: undefined,
      provenance: true,
      trustedPublisher: false,
      integrity: 'sha512-x',
    })
  })
})

describe('listVersions', () => {
  it('lists versions and publish times', () => {
    const info = listVersions(packument, { metadata: false, now })
    expect(info).toMatchObject({
      name: 'demo',
      distTags: packument['dist-tags'],
      versions: ['1.0.0', '1.2.0', '1.3.0', '2.0.0-beta.1'],
      time: { 'created': '2024-01-01T00:00:00.000Z', '1.3.0': '2024-04-01T00:00:00.000Z' },
    })
  })

  it('filters by publish date and returns per-version metadata', () => {
    const info = listVersions(packument, {
      metadata: true,
      after: '2024-03-15T00:00:00.000Z',
      now,
    })
    expect(info).toMatchObject({ timeCreated: '2024-01-01T00:00:00.000Z' })
    expect('versionsMeta' in info && Object.keys(info.versionsMeta)).toEqual([
      '1.3.0',
      '2.0.0-beta.1',
    ])
  })
})
