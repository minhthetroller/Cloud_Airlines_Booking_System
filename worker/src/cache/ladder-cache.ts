import { sql } from "drizzle-orm"
import { encodeLadder, LADDER_EPOCH_KEY, ladderKey } from "@/lib/pricing/cache-codec"
import { addDays, parseDate, todayIct } from "@/lib/pricing/dates"
import type { LadderSnapshot } from "@/lib/pricing/types"
import { db } from "../db"
import { log } from "../log"
import { redis } from "../redis"

export interface LadderToCache {
  flightId: number
  cabin: string
  ladderId: number
  computedAtMs: number
  depDate: string
  snapshot: LadderSnapshot
}

// Compare-and-set: only replace a cabin's ladder with a newer one, so out-of-order pushes
// (a slow full run finishing after an incremental one) can never roll a price back.
// KEYS[1] = ladder:{flightId}   ARGV = cabin, computedAtMs, encoded, expireAtSeconds
const CAS_SET = `
local cur = redis.call('HGET', KEYS[1], ARGV[1])
if cur then
  local at = tonumber(string.match(cur, '"at":(%d+)'))
  if at and at > tonumber(ARGV[2]) then return 0 end
end
redis.call('HSET', KEYS[1], ARGV[1], ARGV[3])
redis.call('EXPIREAT', KEYS[1], ARGV[4])
return 1
`

redis.defineCommand("ladderCasSet", { numberOfKeys: 1, lua: CAS_SET })
declare module "ioredis" {
  interface ChainableCommander {
    ladderCasSet(key: string, cabin: string, at: number, value: string, expireAt: number): ChainableCommander
  }
}

/** Keys clean themselves up a day after departure. */
const expireAtSeconds = (depDate: string) => Math.floor(parseDate(addDays(depDate, 2)) / 1000)

/**
 * Pushes committed ladders to Redis, then marks them synced in Postgres. Only call after the
 * Postgres transaction committed. On any failure the rows stay cache_synced = false and the
 * tick sweep pushes them again. Returns how many were synced.
 */
export async function pushLadders(ladders: LadderToCache[]): Promise<number> {
  if (ladders.length === 0) return 0
  try {
    const pipeline = redis.pipeline()
    for (const l of ladders) {
      pipeline.ladderCasSet(
        ladderKey(l.flightId),
        l.cabin,
        l.computedAtMs,
        encodeLadder({ ladderId: l.ladderId, computedAtMs: l.computedAtMs, snapshot: l.snapshot }),
        expireAtSeconds(l.depDate),
      )
    }
    const replies = (await pipeline.exec()) ?? []
    const failed = replies.filter(([err]) => err).length
    if (failed > 0) throw new Error(`${failed} cache writes failed`)

    // Match ladder_id too: a newer, not yet pushed version must stay unsynced
    const keys = ladders.map((l) => ({ f: l.flightId, c: l.cabin, l: l.ladderId }))
    await db.execute(sql`
      update current_ladders cl set cache_synced = true
      from jsonb_to_recordset(${JSON.stringify(keys)}::jsonb) as k(f int, c text, l int)
      where cl.flight_id = k.f and cl.cabin_code = k.c and cl.ladder_id = k.l and not cl.cache_synced
    `)
    return ladders.length
  } catch (err) {
    log("cache.push_failed", { count: ladders.length, error: err instanceof Error ? err.message : String(err) })
    return 0
  }
}

interface LadderRow extends Record<string, unknown> {
  flight_id: number
  cabin_code: string
  ladder_id: number
  computed_at_ms: string
  dep_date: string
  snapshot: LadderSnapshot
}

const toCache = (r: LadderRow): LadderToCache => ({
  flightId: r.flight_id,
  cabin: r.cabin_code,
  ladderId: r.ladder_id,
  computedAtMs: Number(r.computed_at_ms),
  depDate: r.dep_date,
  snapshot: r.snapshot,
})

/** Re-pushes ladders whose earlier push failed. */
export async function sweepUnsynced(limit = 2000): Promise<number> {
  const { rows } = await db.execute<LadderRow>(sql`
    select cl.flight_id, cl.cabin_code, cl.ladder_id,
      (extract(epoch from cl.computed_at) * 1000)::bigint as computed_at_ms,
      f.dep_date::text as dep_date, fl.snapshot
    from current_ladders cl
    join fare_ladders fl on fl.ladder_id = cl.ladder_id
    join flights f on f.flightid = cl.flight_id
    where not cl.cache_synced
    limit ${limit}
  `)
  return pushLadders(rows.map(toCache))
}

/**
 * Rebuilds the whole cache from Postgres when the epoch key is missing (Redis restarted,
 * flushed or failed over). Returns how many ladders were loaded, or null when nothing was needed.
 */
export async function warmIfLost(batch = 2000): Promise<number | null> {
  if (await redis.exists(LADDER_EPOCH_KEY)) return null
  let loaded = 0
  let after = 0
  for (;;) {
    const { rows } = await db.execute<LadderRow>(sql`
      select cl.flight_id, cl.cabin_code, cl.ladder_id,
        (extract(epoch from cl.computed_at) * 1000)::bigint as computed_at_ms,
        f.dep_date::text as dep_date, fl.snapshot
      from current_ladders cl
      join fare_ladders fl on fl.ladder_id = cl.ladder_id
      join flights f on f.flightid = cl.flight_id
      where f.dep_date >= ${todayIct()}::date and cl.flight_id > ${after}
      order by cl.flight_id, cl.cabin_code
      limit ${batch}
    `)
    if (rows.length === 0) break
    // Never split one flight across batches, so the keyset cursor stays exact
    const lastFlight = rows[rows.length - 1].flight_id
    const page = rows.length === batch ? rows.filter((r) => r.flight_id !== lastFlight) : rows
    const chunk = page.length > 0 ? page : rows
    const pushed = await pushLadders(chunk.map(toCache))
    if (pushed !== chunk.length) throw new Error("Cache warm failed, will retry on the next tick")
    loaded += pushed
    after = chunk[chunk.length - 1].flight_id
    if (rows.length < batch) break
  }
  await redis.set(LADDER_EPOCH_KEY, String(Date.now()))
  log("cache.warmed", { loaded })
  return loaded
}
