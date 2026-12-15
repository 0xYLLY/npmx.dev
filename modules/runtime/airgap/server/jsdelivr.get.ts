import { JSDELIVR_PATH } from '../outbound'
import { contentTypeFor, parseCdnPath } from '../tarball'
import { getPackageFiles } from './package-files'

/**
 * Serves the two jsDelivr endpoints npmx uses, from registry tarballs:
 *
 * - `/_jsdelivr/cdn/npm/<name>[@<spec>]/<file>` returns a file from the package.
 * - `/_jsdelivr/data/v1/packages/npm/<name>@<spec>` lists the package's files.
 */
export default defineEventHandler(async event => {
  const path = getRequestURL(event).pathname.slice(JSDELIVR_PATH.length)

  const cdnPath = path.startsWith('/cdn/npm/') ? path.slice('/cdn/npm/'.length) : undefined
  const dataPath = path.startsWith('/data/v1/packages/npm/')
    ? path.slice('/data/v1/packages/npm/'.length)
    : undefined

  const request = parseCdnPath(cdnPath ?? dataPath ?? '')
  if (!request) throw createError({ statusCode: 404, message: 'Not found' })

  const { version, files, listing } = await getPackageFiles(request.name, request.specifier)

  if (dataPath !== undefined) {
    return {
      type: 'npm',
      name: request.name,
      version,
      default: null,
      files: listing(),
    }
  }

  const content = files.get(request.file)
  if (!content) throw createError({ statusCode: 404, message: 'File not found' })

  return new Response(content, {
    headers: {
      'content-type': contentTypeFor(request.file),
      'content-length': String(content.length),
      // Package files are served from npmx's own origin, so they must not run as pages.
      'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; sandbox",
      'x-content-type-options': 'nosniff',
    },
  })
})
