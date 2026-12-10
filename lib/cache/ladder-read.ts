import "server-only"

import { sql } from "drizzle-orm"
import { db } from "@/lib/db"
import { type CachedLadder, decodeLadder, ladderKey } from "@/lib/pricing/cache-codec"
import type { LadderSnapshot } from "@/lib/pricing/types"
import { redis } from "@/lib/redis/client"

// A slow cache must never be slower than the database it fronts
const CACHE_TIMEOUT_MS = 100

export type LaddersByFlight = Map<number, Map<string, CachedLadder>>

async function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined
  try {
    return await Promise.race([p, new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new Error("cache timeout")), ms)))])
  } finally {
    clearTimeout(timer)
  }
}

/**
 * Current ladder of every cabin of the flights: Redis first (one pipeline), Postgres for misses.
 * Next.js never writes the cache; the worker is its only writer and Postgres stays the truth.
 */
export async function currentLadders(flightIds: number[], cabins: string[]): Promise<LaddersByFlight> {
  const result: LaddersByFlight = new Map()
  if (flightIds.length === 0) return result

  let missing = flightIds
  try {
    // Only the cabins this request prices are fetched and decoded
    const pipeline = redis.pipeline()
    for (const id of flightIds) pipeline.hmget(ladderKey(id), ...cabins)
    const replies = (await withTimeout(pipeline.exec(), CACHE_TIMEOUT_MS)) ?? []
    missing = []
    flightIds.forEach((id, i) => {
      const [err, values] = replies[i] ?? []
      const raws = (values ?? []) as Array<string | null>
      if (err || raws.every((v) => v === null)) {
        missing.push(id)
        return
      }
      const byCabin = new Map<string, CachedLadder>()
      raws.forEach((raw, c) => raw && byCabin.set(cabins[c], decodeLadder(raw)))
      result.set(id, byCabin)
    })
  } catch {
    missing = flightIds // Redis down or slow: serve everything from Postgres
  }

  if (missing.length > 0) {
    const { rows } = await db.execute<{
      flight_id: number
      cabin_code: string
      ladder_id: number
      computed_at_ms: string
      snapshot: LadderSnapshot
    }>(sql`
      select cl.flight_id, cl.cabin_code, cl.ladder_id,
        (extract(epoch from cl.computed_at) * 1000)::bigint as computed_at_ms, fl.snapshot
      from current_ladders cl join fare_ladders fl on fl.ladder_id = cl.ladder_id
      where cl.flight_id in (${sql.join(
        missing.map((id) => sql`${id}`),
        sql`, `,
      )})
        and cl.cabin_code in (${sql.join(
          cabins.map((c) => sql`${c}`),
          sql`, `,
        )})
    `)
    for (const r of rows) {
      const byCabin = result.get(r.flight_id) ?? new Map<string, CachedLadder>()
      byCabin.set(r.cabin_code, { ladderId: r.ladder_id, computedAtMs: Number(r.computed_at_ms), snapshot: r.snapshot })
      result.set(r.flight_id, byCabin)
    }
  }
  return result
}
