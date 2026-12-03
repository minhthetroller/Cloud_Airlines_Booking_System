import { type SQL, sql } from "drizzle-orm"
import type { SqlExecutor } from "@/lib/booking/expire"
import { addDays, todayIct } from "@/lib/pricing/dates"
import { hashLadder } from "@/lib/pricing/hash"
import { computeLadder, PricingInputError } from "@/lib/pricing/ladder"
import type { LadderSnapshot, LadderTarget, PricingContext } from "@/lib/pricing/types"
import { type LadderToCache, pushLadders } from "../cache/ladder-cache"
import { db } from "../db"
import { log } from "../log"
import { loadPricingContext } from "./context"

export interface PriceStats extends Record<string, unknown> {
  targets: number
  written: number
  skipped: number
  errors: number
  cached: number
}

const emptyStats = (): PriceStats => ({ targets: 0, written: 0, skipped: 0, errors: 0, cached: 0 })
const add = (a: PriceStats, b: PriceStats) => {
  for (const k of Object.keys(a) as (keyof PriceStats)[]) (a[k] as number) += b[k] as number
}

interface TargetRow extends Record<string, unknown> {
  flight_id: number
  origin: string
  dest: string
  dep_date: string
  dep_hour: number
  cabin_code: string
  capacity: number
  sold: number
  content_hash: string | null
  read_at: string
}

/**
 * Every flight x cabin matching the filter, with live seats sold and the hash of its current
 * ladder. read_at (DB clock) stamps the inputs: the newest read wins the pointer swap.
 */
async function readTargets(executor: SqlExecutor, where: SQL): Promise<TargetRow[]> {
  const { rows } = await executor.execute(sql`
    with f as (
      select flightid, departureairportcode, arrivalairportcode, dep_date, departuredatetime, airplanetypeid
      from flights
      where ${where}
        and status = 'Scheduled'
        and departuredatetime > (now() at time zone 'Asia/Ho_Chi_Minh')
    ), cap as (
      select s.airplanetypeid, coalesce(tc.cabin_code, legacy_class_cabin(s.classid)) as cabin_code, count(*)::int as capacity
      from seats s left join ticketclasses tc on tc.classid = s.classid
      where s.seattype <> 'blocked' and s.airplanetypeid in (select distinct airplanetypeid from f)
      group by 1, 2
    ), sold as (
      select t.flightid, t.cabin_code, count(*)::int as sold
      from tickets t
      where t.flightid in (select flightid from f) and t.status <> 'Cancelled'
      group by 1, 2
    )
    select f.flightid as flight_id, f.departureairportcode as origin, f.arrivalairportcode as dest,
      f.dep_date::text as dep_date, extract(hour from f.departuredatetime)::int as dep_hour,
      cap.cabin_code, cap.capacity, coalesce(sold.sold, 0) as sold, cl.content_hash,
      (extract(epoch from clock_timestamp()) * 1000)::bigint::text as read_at
    from f
    join cap on cap.airplanetypeid = f.airplanetypeid
    left join sold on sold.flightid = f.flightid and sold.cabin_code = cap.cabin_code
    left join current_ladders cl on cl.flight_id = f.flightid and cl.cabin_code = cap.cabin_code
    order by f.flightid, cap.cabin_code
  `)
  return rows as TargetRow[]
}

interface Computed {
  flight_id: number
  cabin_code: string
  dep_date: string
  content_hash: string
  snapshot: LadderSnapshot
  inputs: unknown
}

function computeAll(ctx: PricingContext, rows: TargetRow[], today: string, stats: PriceStats): Computed[] {
  const changed: Computed[] = []
  for (const r of rows) {
    stats.targets++
    const target: LadderTarget = {
      flightId: r.flight_id,
      origin: r.origin,
      dest: r.dest,
      cabin: r.cabin_code,
      depDate: r.dep_date,
      depHour: r.dep_hour,
      capacity: r.capacity,
      sold: r.sold,
    }
    try {
      const { snapshot, inputs } = computeLadder(ctx, target, today)
      const hash = hashLadder(snapshot)
      if (hash === r.content_hash) {
        stats.skipped++
        continue
      }
      changed.push({ flight_id: r.flight_id, cabin_code: r.cabin_code, dep_date: r.dep_date, content_hash: hash, snapshot, inputs })
    } catch (err) {
      if (!(err instanceof PricingInputError)) throw err
      stats.errors++
      log("price.input_missing", { flight_id: r.flight_id, cabin: r.cabin_code, error: err.message })
    }
  }
  return changed
}

/**
 * Appends the new ladders to fare_ladders (the source of truth) and swaps current_ladders to
 * them, in the caller's transaction. The pointer only moves forward: a write computed from an
 * older read never replaces a newer ladder. Returns what must be pushed to the cache after commit.
 */
async function commitLadders(executor: SqlExecutor, changed: Computed[], reason: string, readAtMs: string): Promise<LadderToCache[]> {
  if (changed.length === 0) return []
  const payload = JSON.stringify(
    changed.map((c) => ({ f: c.flight_id, c: c.cabin_code, h: c.content_hash, s: c.snapshot, i: c.inputs })),
  )
  const { rows } = await executor.execute(sql`
    with input as (
      select * from jsonb_to_recordset(${payload}::jsonb) as u(f int, c text, h text, s jsonb, i jsonb)
    ), ins as (
      insert into fare_ladders (flight_id, cabin_code, version, reason, content_hash, snapshot, inputs)
      select u.f, u.c,
        coalesce((select max(version) from fare_ladders x where x.flight_id = u.f and x.cabin_code = u.c), 0) + 1,
        ${reason}, u.h, u.s, u.i
      from input u
      returning ladder_id, flight_id, cabin_code, version, content_hash
    )
    insert into current_ladders (flight_id, cabin_code, ladder_id, version, content_hash, computed_at, cache_synced)
    select flight_id, cabin_code, ladder_id, version, content_hash, to_timestamp(${readAtMs}::bigint / 1000.0), false
    from ins
    on conflict (flight_id, cabin_code) do update set
      ladder_id = excluded.ladder_id, version = excluded.version, content_hash = excluded.content_hash,
      computed_at = excluded.computed_at, cache_synced = false
    where current_ladders.computed_at <= excluded.computed_at
      and current_ladders.content_hash <> excluded.content_hash
    returning flight_id, cabin_code, ladder_id
  `)
  const byKey = new Map(changed.map((c) => [`${c.flight_id}:${c.cabin_code}`, c]))
  return (rows as Array<{ flight_id: number; cabin_code: string; ladder_id: number }>).map((r) => {
    const c = byKey.get(`${r.flight_id}:${r.cabin_code}`) as Computed
    return {
      flightId: r.flight_id,
      cabin: r.cabin_code,
      ladderId: r.ladder_id,
      computedAtMs: Number(readAtMs),
      depDate: c.dep_date,
      snapshot: c.snapshot,
    }
  })
}

/** Reprices one batch of targets in its own transaction, then pushes to the cache. */
async function priceBatch(ctx: PricingContext, where: SQL, reason: string, today: string): Promise<PriceStats> {
  const stats = emptyStats()
  const toCache = await db.transaction(async (tx) => {
    const rows = await readTargets(tx, where)
    if (rows.length === 0) return []
    const changed = computeAll(ctx, rows, today, stats)
    const committed = await commitLadders(tx, changed, reason, rows[0].read_at)
    stats.written += committed.length
    stats.skipped += changed.length - committed.length
    return committed
  })
  stats.cached += await pushLadders(toCache)
  return stats
}

/**
 * Reprices every flight departing in [from, to), one transaction per departure date, so a
 * crash or retry only redoes unfinished dates (finished ones are skipped by the hash check).
 * `today` defaults to the ICT date; tests and the bench override it to simulate a later night.
 */
export async function priceDateRange(from: string, to: string, reason: string, today = todayIct()): Promise<PriceStats> {
  const ctx = await loadPricingContext(db, from, to)
  const stats = emptyStats()
  for (let d = from; d < to; d = addDays(d, 1)) {
    add(stats, await priceBatch(ctx, sql`dep_date = ${d}::date`, reason, today))
  }
  return stats
}

/**
 * Incremental repricing: claims flights marked dirty by the tickets trigger (SKIP LOCKED, so
 * parallel ticks split the work), reprices them and clears the marks in one transaction.
 * A crash leaves the marks in place for the next tick.
 */
export async function priceDirtyFlights(limit = 500): Promise<PriceStats & { claimed: number }> {
  const today = todayIct()
  const stats = emptyStats()
  let claimed = 0
  // Cheap early exit so an idle tick doesn't load the context for nothing
  const { rows: any } = await db.execute(sql`select 1 from pricing_dirty limit 1`)
  if (any.length === 0) return { ...stats, claimed }
  // Load the config before taking the transaction's connection: the loader borrows several pool
  // connections in parallel, and borrowing while holding one could exhaust the pool (each holder
  // waiting on the others). Dates aren't known until the claim, so load every event from today on
  // (a few rows per year); this also covers flights beyond the window.
  const ctx = await loadPricingContext(db, today, "infinity")
  const toCache = await db.transaction(async (tx) => {
    const { rows: dirty } = await tx.execute<{ flight_id: number }>(sql`
      select flight_id from pricing_dirty order by marked_at limit ${limit} for update skip locked
    `)
    claimed = dirty.length
    if (claimed === 0) return []
    const ids = sql.join(
      dirty.map((d) => sql`${d.flight_id}`),
      sql`, `,
    )
    const rows = await readTargets(tx, sql`flightid in (${ids})`)
    let committed: LadderToCache[] = []
    if (rows.length > 0) {
      const changed = computeAll(ctx, rows, today, stats)
      committed = await commitLadders(tx, changed, "incremental", rows[0].read_at)
      stats.written += committed.length
      stats.skipped += changed.length - committed.length
    }
    await tx.execute(sql`delete from pricing_dirty where flight_id in (${ids})`)
    return committed
  })
  stats.cached += await pushLadders(toCache)
  return { ...stats, claimed }
}

export { emptyStats, add as addStats }
