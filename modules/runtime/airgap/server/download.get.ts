import { parseDownloadPath, tarballFileName } from '../tarball'
import { fetchVerifiedTarball, getPackument } from './package-files'

/** Root-relative path of this route. */
const DOWNLOAD_PATH = '/_download'

/**
 * Serves a package version's tarball from the registry, so browsers can
 * download packages without reaching the registry themselves:
 * `/_download/<name>/v/<version>`, where `<version>` is an exact version.
 *
 * The tarball streams through as it arrives. If it turns out larger than the
 * limit or doesn't match its published digest, the response is cut off with an
 * error instead of completing.
 */
export default defineEventHandler(async event => {
  const request = parseDownloadPath(getRequestURL(event).pathname.slice(DOWNLOAD_PATH.length))
  if (!request) throw createError({ statusCode: 404, message: 'Not found' })

  const packument = await getPackument(request.name)
  const manifest = Object.hasOwn(packument.versions, request.version)
    ? packument.versions[request.version]
    : undefined
  if (!manifest?.dist?.tarball) {
    throw createError({ statusCode: 404, message: 'Package version not found' })
  }

  const body = await fetchVerifiedTarball(manifest)
  return new Response(body, {
    headers: {
      'content-type': 'application/octet-stream',
      'content-disposition': `attachment; filename="${tarballFileName(request)}"`,
      'cache-control': 'private, max-age=3600',
      'x-content-type-options': 'nosniff',
    },
  })
})
