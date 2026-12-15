import type { Packument } from '#shared/types/npm-registry'
import { NPM_REGISTRY_ORIGIN, REGISTRY_PROXY_PATH } from '../outbound'
import { resolveSpecifier } from '../version-meta'
import { rememberPackument, searchCatalog } from './catalog'
import {
  INSTALL_V1,
  parsePackagePath,
  registryBaseUrl,
  registryFetch,
  registryMetadata,
  registrySearch,
} from './registry-client'

const MISSING_PACKAGE_TTL_MS = 5 * 60 * 1000
const MAX_MISSING_PACKAGES = 10_000
const missingPackages = new Map<string, number>()

const fetchPackument = defineCachedFunction(
  async (name: string, abbreviated: boolean): Promise<Packument> => {
    const response = await registryMetadata(name, abbreviated)
    if (!response.ok) {
      throw createError({ statusCode: response.status, message: 'Registry request failed' })
    }

    // Neither JSON parse errors nor registry error documents should reach callers or logs.
    const data = (await response.json().catch(() => null)) as Packument | null
    if (
      data?.name !== name ||
      !data.versions ||
      typeof data.versions !== 'object' ||
      Array.isArray(data.versions)
    ) {
      throw createError({
        statusCode: abbreviated ? 406 : 502,
        message: 'Invalid registry metadata',
      })
    }
    return data
  },
  {
    maxAge: 60 * 5,
    swr: true,
    name: 'airgap-packument',
    getKey: (name: string, abbreviated: boolean) => `${abbreviated ? 'install' : 'full'}:${name}`,
  },
)

async function getPackument(name: string, abbreviated = false, record = true): Promise<Packument> {
  if ((missingPackages.get(name) ?? 0) > Date.now()) {
    throw createError({ statusCode: 404, message: 'Package not found' })
  }

  try {
    const packument = await fetchPackument(name, abbreviated)
    if (record) {
      void rememberPackument(
        packument,
        registryBaseUrl(),
        useRuntimeConfig().availabilityDir,
      ).catch(() => {})
    }
    return packument
  } catch (error) {
    const statusCode = (error as { statusCode?: number }).statusCode ?? 502
    // Some repositories only support the full media type. Reuse the full cache
    // and only negative-cache a miss after a full lookup.
    if (abbreviated && [400, 404, 406, 415, 501].includes(statusCode)) {
      return getPackument(name, false, record)
    }
    if (statusCode === 404) {
      if (missingPackages.size >= MAX_MISSING_PACKAGES) missingPackages.clear()
      missingPackages.set(name, Date.now() + MISSING_PACKAGE_TTL_MS)
    }
    throw createError({ statusCode, message: 'Registry request failed' })
  }
}

export default defineEventHandler(async event => {
  const { pathname, searchParams } = getRequestURL(event)
  const path = pathname.slice(REGISTRY_PROXY_PATH.length)
  if (path === '/-/v1/search') {
    const { availabilityDir } = useRuntimeConfig(event)
    return searchCatalog(
      searchParams,
      name => getPackument(name, false, false),
      registryBaseUrl(),
      availabilityDir,
      (query, signal) => registrySearch(query, signal),
    )
  }

  const pkg = parsePackagePath(path)
  if (!pkg) throw createError({ statusCode: 404, message: 'Unsupported registry path' })

  const { name, specifier, tarball } = pkg
  if (tarball) {
    const response = await registryFetch(`${NPM_REGISTRY_ORIGIN}/${name}/-/${tarball}`)
    if (!response.ok) {
      throw createError({ statusCode: response.status, message: 'Tarball request failed' })
    }
    return response
  }

  if (!specifier) {
    setResponseHeader(event, 'vary', 'Accept')
    const accept = getRequestHeader(event, 'accept')
    const abbreviated = accept?.split(',').some(type => {
      const [media, ...params] = type.toLowerCase().split(';')
      return (
        media?.trim() === INSTALL_V1 && !params.some(param => /^q=0(?:\.0+)?$/.test(param.trim()))
      )
    })
    return getPackument(name, abbreviated)
  }

  const packument = await getPackument(name)
  const version = resolveSpecifier(packument, specifier)
  if (!version || !Object.hasOwn(packument.versions, version)) {
    throw createError({ statusCode: 404, message: 'Version not found' })
  }
  return packument.versions[version]
})
