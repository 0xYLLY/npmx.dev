/** Keep external identity clients and session storage out of isolated requests. */
export default defineEventHandler(event => {
  if (!useRuntimeConfig(event).public.airgap) return
  const path = getRequestURL(event).pathname
  if (/^\/api\/auth\/session\/?$/i.test(path) && event.method === 'GET') {
    return sendNoContent(event)
  }
  if (/^\/api\/(?:auth|atproto|social|leaderboard\/likes)(?:\/|$)/i.test(path)) {
    throw createError({ statusCode: 404, message: 'Unavailable in air-gapped mode' })
  }
})
