import { describe, expect, it } from 'vitest'
import {
  getPackageDisplayInfo,
  getUniqueBasePackages,
  isFacetVisible,
  isVersionComparison,
  NO_DEPENDENCY_ID,
  shouldHideFacetInVersionComparison,
} from '#shared/utils/compare'

describe('shouldHideFacetInVersionComparison', () => {
  it('hides package-level facets', () => {
    for (const facet of [
      'downloads',
      'githubStars',
      'githubForks',
      'githubIssues',
      'totalLikes',
      'createdAt',
    ]) {
      expect(shouldHideFacetInVersionComparison(facet)).toBe(true)
    }
  })

  it('keeps version-specific facets', () => {
    for (const facet of ['packageSize', 'installSize', 'dependencies', 'license', 'types']) {
      expect(shouldHideFacetInVersionComparison(facet)).toBe(false)
    }
  })
})

describe('getUniqueBasePackages', () => {
  it('removes versions, duplicates, and the no-dependency column', () => {
    expect(getUniqueBasePackages(['vue@3.0.0', 'vue@3.5.0', 'react', NO_DEPENDENCY_ID])).toEqual([
      'vue',
      'react',
    ])
  })

  it('keeps scoped package names', () => {
    expect(getUniqueBasePackages(['@nuxt/kit@3.0.0', '@nuxt/kit'])).toEqual(['@nuxt/kit'])
  })
})

describe('isVersionComparison', () => {
  it('is true for several versions of one package', () => {
    expect(isVersionComparison(['vue@3.0.0', 'vue@3.5.0'])).toBe(true)
    expect(isVersionComparison(['vue', 'vue@2.7.16', NO_DEPENDENCY_ID])).toBe(true)
  })

  it('is false for different packages or a single entry', () => {
    expect(isVersionComparison(['vue@3.0.0', 'react@18.0.0'])).toBe(false)
    expect(isVersionComparison(['vue@3.0.0'])).toBe(false)
    expect(isVersionComparison(['vue', NO_DEPENDENCY_ID])).toBe(false)
  })
})

describe('getPackageDisplayInfo', () => {
  it('prefers the resolved package name and version', () => {
    expect(
      getPackageDisplayInfo({ package: { name: 'vue', version: '3.5.0' } }, 'vue@latest'),
    ).toEqual({
      name: 'vue',
      displayName: 'vue@3.5.0',
    })
  })

  it('falls back to the requested spec', () => {
    expect(getPackageDisplayInfo({}, '@scope/pkg@1.2.3')).toEqual({
      name: '@scope/pkg',
      displayName: '@scope/pkg@1.2.3',
    })
    expect(getPackageDisplayInfo({}, 'lodash')).toEqual({ name: 'lodash', displayName: 'lodash' })
  })
})

describe('isFacetVisible', () => {
  it('shows every facet in a connected comparison of different packages', () => {
    for (const facet of ['downloads', 'vulnerabilities', 'githubStars', 'createdAt', 'license']) {
      expect(isFacetVisible(facet, {})).toBe(true)
    }
  })

  it('hides facets from public services when air-gapped', () => {
    for (const facet of [
      'downloads',
      'vulnerabilities',
      'totalLikes',
      'githubStars',
      'githubForks',
      'githubIssues',
    ]) {
      expect(isFacetVisible(facet, { airgap: true })).toBe(false)
    }
    for (const facet of ['packageSize', 'installSize', 'dependencies', 'createdAt', 'license']) {
      expect(isFacetVisible(facet, { airgap: true })).toBe(true)
    }
  })

  it('hides package-level facets in a version comparison', () => {
    expect(isFacetVisible('createdAt', { versionComparison: true })).toBe(false)
    expect(isFacetVisible('vulnerabilities', { versionComparison: true })).toBe(true)
    expect(isFacetVisible('vulnerabilities', { airgap: true, versionComparison: true })).toBe(false)
  })
})
