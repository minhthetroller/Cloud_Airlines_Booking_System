import { sweepUnsynced, warmIfLost } from "../cache/ladder-cache"
import { expireBookings } from "../jobs/expire"
import { timed } from "../log"
import { priceDirtyFlights } from "../pricing/run"

// Time budget per tick for draining the dirty set, well inside a 1-minute schedule
const DIRTY_BUDGET_MS = 30_000

/**
 * Runs every minute: expire unpaid bookings, reprice flights whose sales changed, repair the
 * ladder cache. Finishes in seconds and keeps no state between runs.
 */
export async function tick() {
  return timed("tick", {}, async () => {
    const { expired } = await expireBookings()

    const started = Date.now()
    let claimed = 0
    let written = 0
    for (;;) {
      const r = await priceDirtyFlights()
      claimed += r.claimed
      written += r.written
      if (r.claimed === 0 || Date.now() - started > DIRTY_BUDGET_MS) break
    }

    const warmed = await warmIfLost()
    const swept = warmed === null ? await sweepUnsynced() : 0
    return { expired, dirty_claimed: claimed, ladders_written: written, cache_warmed: warmed ?? 0, cache_swept: swept }
  })
}
