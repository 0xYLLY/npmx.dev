import { getInventoryStatus } from './catalog'

// Keep serving cached data during registry outages. The dashboard separately
// checks registry connectivity, which should not take every replica out of service.
export default defineEventHandler(async event => {
  setResponseHeader(event, 'cache-control', 'no-store')
  const inventory = await getInventoryStatus()
  if (inventory.state === 'unavailable') {
    setResponseStatus(event, 503)
    return { status: 'inventory unavailable' }
  }
  return { status: 'ready' }
})
