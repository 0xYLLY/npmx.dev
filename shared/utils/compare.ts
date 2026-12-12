import type { ComparisonPackage } from '../types/comparison'
import { parsePackageSpec } from './parse-package-param'

/** Special identifier for the "What Would James Do?" comparison column */
export const NO_DEPENDENCY_ID = '__no_dependency__'

const VERSION_COMPARISON_EXCLUDED_FACETS = [
  'downloads',
  'githubStars',
  'githubForks',
  'githubIssues',
  'totalLikes',
  'createdAt',
] as const

export function shouldHideFacetInVersionComparison(facetId: string): boolean {
  return (VERSION_COMPARISON_EXCLUDED_FACETS as readonly string[]).includes(facetId)
}

/** Facets whose data comes from public services that air-gapped builds can't reach. */
const AIRGAP_UNAVAILABLE_FACETS = [
  'downloads',
  'vulnerabilities',
  'totalLikes',
  'githubStars',
  'githubForks',
  'githubIssues',
] as const

export interface FacetVisibility {
  /** The build runs without internet access. */
  airgap?: boolean
  /** Every compared entry is a version of the same package. */
  versionComparison?: boolean
}

/** Whether a facet can be shown and selected in the given comparison. */
export function isFacetVisible(
  facetId: string,
  { airgap = false, versionComparison = false }: FacetVisibility,
): boolean {
  if (airgap && (AIRGAP_UNAVAILABLE_FACETS as readonly string[]).includes(facetId)) return false
  if (versionComparison && shouldHideFacetInVersionComparison(facetId)) return false
  return true
}

function getRealPackages(packages: string[]): string[] {
  return packages.filter(p => p !== NO_DEPENDENCY_ID)
}

export function getUniqueBasePackages(packages: string[]): string[] {
  return [...new Set(getRealPackages(packages).map(p => parsePackageSpec(p).name))]
}

export function isVersionComparison(packages: string[]): boolean {
  const real = getRealPackages(packages)
  const uniqueBase = getUniqueBasePackages(packages)
  return uniqueBase.length === 1 && real.length > 1
}

export function getPackageDisplayInfo(packageData: { package?: ComparisonPackage }, spec: string) {
  const parsed = parsePackageSpec(spec)
  const name = packageData.package?.name || parsed.name
  const version = packageData.package?.version || parsed.version
  const displayName = version ? `${name}@${version}` : name

  return { name, displayName }
}
