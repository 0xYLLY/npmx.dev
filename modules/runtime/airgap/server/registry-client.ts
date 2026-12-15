import { createTaskLimiter } from '#shared/utils/async'
import { parsePrivateRegistryBaseUrl } from '#shared/utils/registry-source'
import { NPM_REGISTRY_ORIGIN } from '../outbound'

// Imported by the outbound plugin before it restricts global fetch to local routes.
// Keep the network transport private and construct every destination here.
const networkFetch = globalThis.fetch
const UNSAFE_URL = /[?#\\\s]|%(?:25|2e|5c)|\/\.{1,2}(?:\/|$)/i
const MAX_CONCURRENT = 16
const MAX_IN_FLIGHT_BYTES = 128 * 1024 * 1024
const MAX_METADATA_BYTES = 32 * 1024 * 1024
const MAX_TARBALL_BYTES = 64 * 1024 * 1024
const runRead = createTaskLimiter(MAX_CONCURRENT, 64, () =>
  createError({ statusCode: 503, message: 'Registry busy' }),
)
let inFlightBytes = 0

export const INSTALL_V1 = 'application/vnd.npm.install-v1+json'

export function registryBaseUrl(): string {
  const { registryUrl } = useRuntimeConfig()
  const baseUrl = parsePrivateRegistryBaseUrl(registryUrl)
  if (!baseUrl) {
    throw new Error('Set NUXT_REGISTRY_URL to a private registry URL without credentials')
  }
  return baseUrl
}

interface PackageRequest {
  name: string
  specifier?: string
  tarball?: string
}

/** Decode once, then rebuild from safe components. Encoded scoped names are common. */
export function parsePackagePath(path: string): PackageRequest | null {
  let decoded: string
  try {
    decoded = decodeURIComponent(path)
  } catch {
    return null
  }
  const match =
    /^\/((?:@[a-z\d][\w.-]*\/)?[a-z\d][\w.-]*)(?:\/(?:-\/([\w+.-]+\.tgz)|([\w~^+.-]+)))?$/i.exec(
      decoded,
    )
  if (!match) return null
  const [, name, tarball, specifier] = match
  if (!name || name.length > 214 || specifier === '-' || specifier === '.' || specifier === '..') {
    return null
  }
  if (tarball && !tarball.startsWith(`${name.split('/').at(-1)}-`)) return null
  return { name, tarball, specifier }
}

function registryTarget(url: string) {
  const base = registryBaseUrl()
  const parsed = URL.parse(url)
  if (!parsed || parsed.username || parsed.password || UNSAFE_URL.test(url)) return null

  const prefix = parsed.origin === NPM_REGISTRY_ORIGIN ? NPM_REGISTRY_ORIGIN : base
  if (!parsed.href.startsWith(`${prefix}/`)) return null
  const path = parsed.href.slice(prefix.length)
  if (path === '/-/ping') return { url: base + path, tarball: false }

  const pkg = parsePackagePath(path)
  if (!pkg?.tarball) return null
  return { url: `${base}/${pkg.name}/-/${pkg.tarball}`, tarball: true }
}

/** Tarball URLs come from untrusted manifests. Only accept tarballs and the health probe. */
export async function registryFetch(url: string, init: RequestInit = {}): Promise<Response> {
  const target = registryTarget(url)
  if (!target || (init.method && init.method.toUpperCase() !== 'GET') || init.body != null) {
    throw createError({ statusCode: 400, message: 'Unsupported registry request' })
  }
  return readRegistry(
    target.url,
    target.tarball ? 'application/octet-stream' : 'application/json',
    init.signal,
  )
}

export async function registryMetadata(name: string, abbreviated: boolean): Promise<Response> {
  if (parsePackagePath(`/${name}`)?.name !== name) {
    throw createError({ statusCode: 404, message: 'Invalid package name' })
  }
  return readRegistry(
    `${registryBaseUrl()}/${encodePackageName(name)}`,
    abbreviated ? INSTALL_V1 : 'application/json',
  )
}

export async function registrySearch(
  query: { text: string; size: number; from: number },
  signal?: AbortSignal | null,
): Promise<Response> {
  const text = query.text.trim()
  if (!text || text.length > 256) {
    throw createError({ statusCode: 400, message: 'Invalid search query' })
  }
  const size = Math.max(1, Math.min(Math.floor(query.size) || 20, 250))
  const from = Math.max(0, Math.min(Math.floor(query.from) || 0, 10_000))
  const url = new URL(`${registryBaseUrl()}/-/v1/search`)
  url.searchParams.set('text', text)
  url.searchParams.set('size', String(size))
  url.searchParams.set('from', String(from))
  return readRegistry(url.href, 'application/json', signal, 10_000)
}

/** Caller headers, upstream errors and redirects stay private. */
async function readRegistry(
  url: string,
  accept: string,
  signal?: AbortSignal | null,
  timeoutMs?: number,
): Promise<Response> {
  const tarball = accept === 'application/octet-stream'
  const limit = tarball ? MAX_TARBALL_BYTES : MAX_METADATA_BYTES
  const timeout = AbortSignal.timeout(timeoutMs ?? (tarball ? 30_000 : 15_000))
  // Queue time counts against the deadline, including time spent behind other searches.
  return runRead(async () => {
    let bytes = 0
    try {
      const headers = new Headers({ accept })
      const { registryToken } = useRuntimeConfig()
      if (registryToken) headers.set('authorization', `Bearer ${registryToken}`)

      const response = await networkFetch(url, {
        headers,
        redirect: 'error',
        credentials: 'omit',
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      })
      if (!response.ok) {
        await response.body?.cancel()
        return new Response(null, { status: response.status >= 400 ? response.status : 502 })
      }
      if (!response.body) return new Response(null, { status: url.endsWith('/-/ping') ? 204 : 502 })

      // Count decoded bytes as they arrive, including chunked and compressed responses.
      if (Number(response.headers.get('content-length')) > limit) {
        await response.body.cancel()
        return new Response(null, { status: 413 })
      }
      const reader = response.body.getReader()
      const chunks: Uint8Array[] = []
      while (true) {
        const { value, done } = await reader.read()
        if (done) break
        bytes += value.byteLength
        inFlightBytes += value.byteLength
        if (bytes > limit || inFlightBytes > MAX_IN_FLIGHT_BYTES) {
          await reader.cancel()
          return new Response(null, { status: bytes > limit ? 413 : 503 })
        }
        chunks.push(value)
      }
      // Reuse the bounded chunks without a second contiguous copy of large tarballs.
      const body = new ReadableStream({
        start(controller) {
          for (const chunk of chunks) controller.enqueue(chunk)
          controller.close()
        },
      })
      return new Response(body, {
        headers: { 'content-type': tarball ? 'application/octet-stream' : 'application/json' },
      })
    } catch {
      throw createError({
        statusCode: timeout.aborted ? 504 : 502,
        message: 'Registry request failed',
      })
    } finally {
      inFlightBytes -= bytes
    }
  })
}
