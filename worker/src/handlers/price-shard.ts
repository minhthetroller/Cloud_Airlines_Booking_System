import { timed } from "../log"
import { priceDateRange } from "../pricing/run"
import type { Shard } from "./price-plan"

/** Reprices one shard of the window. Idempotent: a retry only rewrites ladders that changed. */
export async function priceShard(shard: Shard) {
  return timed("price.shard", { run_id: shard.runId, from: shard.from, to: shard.to }, () =>
    priceDateRange(shard.from, shard.to, shard.reason, shard.today),
  )
}
