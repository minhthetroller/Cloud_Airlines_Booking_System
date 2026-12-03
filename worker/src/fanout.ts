import { addStats, emptyStats, type PriceStats } from "./pricing/run"
import { log } from "./log"
import { priceShard } from "./handlers/price-shard"
import { pricePlan } from "./handlers/price-plan"
import { env } from "./env"

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

/**
 * Full reprice: plan shards, price them with bounded concurrency, retry a failed shard alone
 * (3 attempts with backoff). Locally this is the fan-out; a deployed setup can put each shard
 * on a queue instead and call priceShard per message.
 */
export async function priceFull(
  reason = "full",
  concurrency = env.shardConcurrency,
  opts: { today?: string; horizonDays?: number } = {},
) {
  const shards = pricePlan({ reason, ...opts })
  const shardMs: number[] = []
  const total = emptyStats()
  const failed: string[] = []
  let next = 0
  const started = performance.now()

  async function lane() {
    while (next < shards.length) {
      const shard = shards[next++]
      for (let attempt = 1; ; attempt++) {
        try {
          const t0 = performance.now()
          addStats(total, (await priceShard(shard)) as PriceStats)
          shardMs.push(Math.round(performance.now() - t0))
          break
        } catch (err) {
          if (attempt >= 3) {
            failed.push(`${shard.from}..${shard.to}`)
            break
          }
          await sleep(500 * 2 ** attempt)
        }
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, shards.length) }, lane))

  const result = {
    reason,
    shards: shards.length,
    failed,
    duration_ms: Math.round(performance.now() - started),
    shard_ms: shardMs.sort((a, b) => a - b),
    ...total,
  }
  log(failed.length ? "price.full.partial" : "price.full.done", result)
  return result
}
