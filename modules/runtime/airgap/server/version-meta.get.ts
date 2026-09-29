import { VERSION_META_PATH } from '../outbound'
import { listVersions, packageError, parsePackageSpec, resolveLatestVersion } from '../version-meta'

/**
 * Serves the subset of the fast-npm-meta API that npmx uses:
 *
 * - `/_meta/<spec>[+<spec>...]` resolves the version each spec points to.
 * - `/_meta/versions/<name>[+<name>...]` lists the versions of each package.
 *
 * Both accept `metadata=true` and `throw=false`; `versions` also accepts `after`.
 */
export default defineEventHandler(async event => {
  const query = getQuery(event)
  const metadata = query.metadata === 'true'
  const after = typeof query.after === 'string' ? query.after : undefined
  const now = Date.now()

  let path = decodeURIComponent(getRequestURL(event).pathname.slice(VERSION_META_PATH.length + 1))
  const isVersionList = path.startsWith('versions/')
  if (isVersionList) path = path.slice('versions/'.length)

  const specs = path.split('+').filter(Boolean).map(parsePackageSpec)
  if (!specs.length) {
    throw createError({ statusCode: 400, statusMessage: 'No package name given' })
  }

  const results = await Promise.all(
    specs.map(async ({ name, specifier }) => {
      try {
        const packument = await fetchNpmPackage(name)
        return isVersionList
          ? listVersions(packument, { metadata, after, now })
          : resolveLatestVersion(packument, specifier, { metadata, now })
      } catch (error) {
        const status = (error as { statusCode?: number }).statusCode ?? 502
        if (status !== 404) {
          // Surfaces TLS, DNS, proxy, and authentication problems reaching the registry.
          // eslint-disable-next-line no-console
          // The error names registry.npmjs.org, the URL before it was routed to the registry.
          console.error(
            `[airgap] request for ${name} to ${useRuntimeConfig(event).registryUrl} failed:`,
            error,
          )
        }
        return packageError(name, status, status === 404 ? 'Package not found' : 'Registry error')
      }
    }),
  )

  // Like the public API, report failures with an error status unless `throw=false`.
  const failure = query.throw === 'false' ? undefined : results.find(result => 'error' in result)
  if (failure && 'status' in failure) setResponseStatus(event, failure.status)

  return results.length === 1 ? results[0] : results
})
