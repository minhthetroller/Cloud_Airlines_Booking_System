// pnpm bench:reprice [--fresh] [--roll] [--dirty N] [--concurrency 1,4,8] [--allow-partial]
//
// Times the pricer over the whole rolling window. Run it against a disposable database seeded for
// the full horizon, ideally with sales so the pace path does real work:
//   createdb cabs_bench && DATABASE_URL=postgres://cabs:cabs@localhost:5433/cabs_bench pnpm db:migrate
//   DATABASE_URL=... SEED_FORCE=1 pnpm db:seed --sales
//   DATABASE_URL=... pnpm bench:reprice --fresh --roll --dirty 500 --concurrency 1,4,8
//
// Scenarios, per concurrency value:
//   fresh   (--fresh)  delete every ladder first, so all of them are written (worst case)
//   steady             nothing changed since the last run: pure read + hash skip
//   roll    (--roll)   pricing date = today + 1: the realistic nightly run (pace/fences move)
//   dirty   (--dirty N) N flights marked dirty, drained like the 5-minute tick does
// The run refuses to start when flights don't cover the window (a 90-day seed would understate the
// cost by ~3.6x); --allow-partial overrides that.
import { sql } from "drizzle-orm"
import { addDays, diffDays, todayIct } from "@/lib/pricing/dates"
import { db, pool } from "../src/db"
import { env } from "../src/env"
import { priceFull } from "../src/fanout"
import { priceDirtyFlights } from "../src/pricing/run"
import { redis } from "../src/redis"

const args = process.argv.slice(2)
const flag = (name: string) => args.includes(name)
const value = (name: string) => {
  const i = args.indexOf(name)
  return i >= 0 ? args[i + 1] : undefined
}

const pct = (sorted: number[], p: number) => (sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))] : 0)

async function preflight() {
  const today = todayIct()
  const { rows } = await db.execute<{ flights: number; last: string | null; sold: number }>(sql`
    select count(*)::int as flights, max(dep_date)::text as last,
      (select count(*)::int from tickets t join flights f using (flightid)
       where f.dep_date >= ${today}::date and t.status <> 'Cancelled') as sold
    from flights where dep_date >= ${today}::date and status = 'Scheduled'
  `)
  const { flights, last, sold } = rows[0]
  const coveredDays = last ? diffDays(today, last) : 0
  const info = { today, horizon_days: env.horizonDays, covered_days: coveredDays, last_dep_date: last, flights, sold_tickets: sold }
  console.log(JSON.stringify({ preflight: info }))
  if (coveredDays < env.horizonDays - 7 && !flag("--allow-partial")) {
    throw new Error(
      `Flights cover ${coveredDays} of ${env.horizonDays} days. Seed the full window (pnpm db:seed) or pass --allow-partial.`,
    )
  }
  if (sold === 0) console.warn("No sold tickets in the window: the pace path is idle. Seed with --sales for realistic numbers.")
  return info
}

async function timeFull(scenario: string, concurrency: number, today?: string) {
  const r = await priceFull(`bench-${scenario}`, concurrency, { today })
  return {
    scenario,
    concurrency,
    shards: r.shards,
    failed: r.failed.length,
    ladders: r.targets,
    written: r.written,
    skipped: r.skipped,
    errors: r.errors,
    duration_ms: r.duration_ms,
    ladders_per_s: Math.round((r.targets / Math.max(r.duration_ms, 1)) * 1000),
    shard_p50_ms: pct(r.shard_ms, 0.5),
    shard_p95_ms: pct(r.shard_ms, 0.95),
  }
}

async function timeDirty(n: number) {
  const today = todayIct()
  await db.execute(sql`
    insert into pricing_dirty (flight_id)
    select flightid from flights
    where dep_date between ${today}::date and ${addDays(today, env.horizonDays)}::date and status = 'Scheduled'
    order by random() limit ${n}
    on conflict do nothing
  `)
  const started = performance.now()
  let claimed = 0
  let written = 0
  let ticks = 0
  for (;;) {
    const r = await priceDirtyFlights(500)
    if (r.claimed === 0) break
    claimed += r.claimed
    written += r.written
    ticks++
  }
  const duration_ms = Math.round(performance.now() - started)
  return { scenario: "dirty", flights: claimed, ticks, written, duration_ms, flights_per_s: Math.round((claimed / Math.max(duration_ms, 1)) * 1000) }
}

async function main() {
  await preflight()
  const concurrencies = (value("--concurrency") ?? String(env.shardConcurrency)).split(",").map(Number)
  const results: unknown[] = []
  const report = (r: unknown) => {
    results.push(r)
    console.log(JSON.stringify(r))
  }

  for (const c of concurrencies) {
    if (flag("--fresh")) {
      await db.execute(sql`truncate pricing_dirty, current_ladders, fare_ladders`)
      await redis.flushdb()
      report(await timeFull("fresh", c))
    }
    report(await timeFull("steady", c))
    if (flag("--roll")) {
      report(await timeFull("roll", c, addDays(todayIct(), 1)))
      // Put the ladders back on today's pricing date so the next concurrency starts from the same state
      await timeFull("reset", c)
    }
  }
  const dirty = Number(value("--dirty") ?? 0)
  if (dirty > 0) report(await timeDirty(dirty))
}

main()
  .catch((err) => {
    console.error(err instanceof Error ? err.message : err)
    process.exitCode = 1
  })
  .finally(() => Promise.allSettled([pool.end(), redis.quit()]))
