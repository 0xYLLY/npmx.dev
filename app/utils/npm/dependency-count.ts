export function getDependencyCount(version: PackumentVersion | null): number {
  if (!version?.dependencies) return 0
  return Object.keys(version.dependencies).length
}

export function getTransitiveDependencyCount(
  tree:
    | Pick<VulnerabilityTreeResult, 'totalPackages' | 'truncated' | 'unresolvedPackages'>
    | null
    | undefined,
  installCount?: number,
): number | null {
  if (!tree) return installCount ?? null
  if (tree.truncated || tree.unresolvedPackages) return null
  return Math.max(0, tree.totalPackages - 1)
}
