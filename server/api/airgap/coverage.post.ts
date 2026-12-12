import * as v from 'valibot'
import { checkAirgapCoverage, isRegistryName } from '#server/utils/airgap-coverage'
import { VersionSchema } from '#shared/schemas/package'

const coverageSchema = v.strictObject({
  packageName: v.pipe(v.string(), v.check(isRegistryName)),
  version: v.optional(v.pipe(VersionSchema, v.maxLength(128)), 'latest'),
})

export default defineEventHandler(async event => {
  const config = useRuntimeConfig(event)
  if (!config.public.airgap) throw createError({ statusCode: 404 })
  setResponseHeader(event, 'cache-control', 'no-store')
  const body = v.safeParse(coverageSchema, await readBody(event))
  if (!body.success) throw createError({ statusCode: 400, message: 'Invalid package or version' })
  return checkAirgapCoverage(
    body.output.packageName,
    body.output.version,
    config.airgapAdvisoryPath,
  )
})
