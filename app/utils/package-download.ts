interface DownloadablePackageVersion {
  version: string
  dist?: {
    tarball?: string | null
  }
}

export interface PackageDownloadOptions {
  /**
   * Download through npmx's own server (`/_download`) instead of from the
   * tarball URL, for air-gapped builds whose registry browsers can't reach.
   */
  airgap?: boolean
}

/** The same-origin URL that serves a package version's tarball in air-gapped builds. */
export function packageDownloadPath(packageName: string, version: string): string {
  const name = packageName.split('/').map(encodeURIComponent).join('/')
  return `/_download/${name}/v/${encodeURIComponent(version)}`
}

async function getDownloadUrl(tarballUrl: string) {
  try {
    const response = await fetch(tarballUrl)
    if (!response.ok) {
      throw new Error(`Failed to fetch tarball (${response.status})`)
    }
    const blob = await response.blob()
    return URL.createObjectURL(blob)
  } catch (error) {
    // oxlint-disable-next-line no-console -- error logging
    console.error('failed to fetch tarball', { cause: error })
    return null
  }
}

/**
 * Saves a package version's tarball. Returns whether the download started.
 *
 * Air-gapped builds save the tarball only once npmx has fully served it, so a
 * tarball that fails its integrity check is never saved.
 */
export async function downloadPackageTarball(
  packageName: string,
  version: DownloadablePackageVersion,
  { airgap = false }: PackageDownloadOptions = {},
): Promise<boolean> {
  if (!version.dist?.tarball) return false
  const tarballUrl = airgap
    ? packageDownloadPath(packageName, version.version)
    : version.dist.tarball

  const downloadUrl = await getDownloadUrl(tarballUrl)
  // A direct link would save whatever the server sent, including a cut-off response.
  if (!downloadUrl && airgap) return false

  downloadFileLink(
    downloadUrl ?? tarballUrl,
    `${packageName.replace(/\//g, '__')}-${version.version}.tgz`,
  )

  if (downloadUrl) {
    URL.revokeObjectURL(downloadUrl)
  }
  return true
}
