// pnpm bench:reprice [--fresh]
// Times a full sharded reprice of the window. --fresh first deletes every ladder so all of them
// are written (worst case); without it, the run measures the steady state (hash skip).
// Run it against a disposable database: DATABASE_URL=postgres://.../cabs_bench pnpm bench:reprice --fresh
import { sql } from "drizzle-orm"
import { db, pool } from "../src/db"
import { priceFull } from "../src/fanout"
import { redis } from "../src/redis"

async function main() {
  if (process.argv.includes("--fresh")) {
    await db.execute(sql`truncate pricing_dirty, current_ladders, fare_ladders`)
    await redis.flushdb()
  }
  const { rows } = await db.execute<{ n: number }>(sql`select count(*)::int as n from flights where dep_date >= current_date`)
  const result = await priceFull("bench")
  console.log(
    JSON.stringify({ flights: rows[0].n, shards: result.shards, ladders: result.targets, written: result.written, skipped: result.skipped, duration_ms: result.duration_ms }),
  )
}

main().finally(() => Promise.allSettled([pool.end(), redis.quit()]))
