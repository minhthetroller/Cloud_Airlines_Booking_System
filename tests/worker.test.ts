import path from "path"
import { sql } from "drizzle-orm"
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest"
import { db, pool } from "@/lib/db"
import { bookings } from "@/lib/db/schema"
import { decodeLadder, LADDER_EPOCH_KEY, ladderKey } from "@/lib/pricing/cache-codec"
import { addDays, todayIct } from "@/lib/pricing/dates"
import { redis } from "@/lib/redis/client"
import { createBooking } from "@/lib/server/bookings"
import { fareOptions, searchFlights } from "@/lib/server/flights"
import { pushLadders, sweepUnsynced } from "@/worker/src/cache/ladder-cache"
import { env } from "@/worker/src/env"
import { priceFull } from "@/worker/src/fanout"
import { pool as workerPool } from "@/worker/src/db"
import { pricePlan } from "@/worker/src/handlers/price-plan"
import { tick } from "@/worker/src/handlers/tick"
import { calendarBuild } from "@/worker/src/jobs/calendar-build"
import { configSync } from "@/worker/src/jobs/config-sync"
import { priceDateRange, priceDirtyFlights } from "@/worker/src/pricing/run"
import { redis as workerRedis } from "@/worker/src/redis"
import { addDailyFlights, count, type Fixture, makeDraft, resetFixture, sellSeats } from "./helpers"

let fx: Fixture
const RANGE = ["2030-01-10", "2030-01-13"] as const

const ladderRow = async (flightId: number) =>
  (
    await db.execute<{ ladder_id: number; version: number; cache_synced: boolean; snapshot: any }>(sql`
      select cl.ladder_id, cl.version, cl.cache_synced, fl.snapshot
      from current_ladders cl join fare_ladders fl using (ladder_id)
      where cl.flight_id = ${flightId} and cl.cabin_code = 'ECO'
    `)
  ).rows[0]

beforeAll(() => {
  process.env.REVENUE_CONFIG_DIR = path.resolve(import.meta.dirname, "fixtures/revenue")
})

beforeEach(async () => {
  fx = await resetFixture()
  await configSync()
  await calendarBuild()
})

afterAll(async () => {
  delete process.env.PRICING_SOURCE
  await Promise.all([redis.quit(), workerRedis.quit(), pool.end(), workerPool.end()])
})

describe("price plan", () => {
  it("covers the window exactly once with non-overlapping shards", () => {
    const shards = pricePlan({ today: "2026-12-02", horizonDays: 330, shardDays: 28 })
    expect(shards[0].from).toBe("2026-12-02")
    expect(shards[shards.length - 1].to).toBe(addDays("2026-12-02", 331))
    for (let i = 1; i < shards.length; i++) expect(shards[i].from).toBe(shards[i - 1].to)
    expect(new Set(shards.map((s) => s.runId)).size).toBe(1)
  })
})

describe("pricer", () => {
  it("writes ladders once and skips unchanged ones on a re-run", async () => {
    const first = await priceDateRange(...RANGE, "test")
    expect(first.written).toBe(2) // 2 flights x 1 cabin (fixture has economy seats only)
    expect(first.cached).toBe(2)
    const again = await priceDateRange(...RANGE, "test")
    expect(again).toMatchObject({ written: 0, skipped: 2 })
    expect((await ladderRow(fx.flightId)).cache_synced).toBe(true)
  })

  it("never lets an older computation replace a newer pointer", async () => {
    await priceDateRange(...RANGE, "test")
    const before = await ladderRow(fx.flightId)
    // Pretend a newer computation already landed with different content
    await db.execute(sql`update current_ladders set computed_at = now() + interval '1 hour', content_hash = 'newer'`)
    const r = await priceDateRange(...RANGE, "test")
    expect(r.written).toBe(0)
    expect((await ladderRow(fx.flightId)).ladder_id).toBe(before.ladder_id)
  })

  it("marks a flight dirty on booking and reprices it on the next tick", async () => {
    await priceDateRange(...RANGE, "test")
    process.env.PRICING_SOURCE = "legacy"
    await createBooking(await makeDraft(fx.flightId, fx.seatIds.slice(0, 2), "dirty"), null)
    expect((await db.execute(sql`select flight_id from pricing_dirty`)).rows).toEqual([{ flight_id: fx.flightId }])

    const r = await tick()
    expect(r.dirty_claimed).toBe(1)
    expect(await count("tickets")).toBe(2)
    expect((await db.execute(sql`select count(*)::int as n from pricing_dirty`)).rows[0]).toEqual({ n: 0 })
  })

  it("splits the dirty set between parallel runs without double pricing", async () => {
    await db.execute(sql`insert into pricing_dirty (flight_id) values (${fx.flightId}), (${fx.returnFlightId})`)
    const [a, b] = await Promise.all([priceDirtyFlights(1), priceDirtyFlights(1)])
    expect(a.claimed + b.claimed).toBe(2)
    const { rows } = await db.execute(sql`select count(*)::int as n from fare_ladders`)
    expect(rows[0]).toEqual({ n: 2 })
  })
})

describe("full window (correctness over the whole rolling horizon, not a benchmark)", () => {
  // Today is a fixed future date so every flight is ahead of now() and the run is deterministic
  // apart from the calendar (calendar.build covers this year + 2, so the window has real holidays).
  const today = addDays(todayIct(), 1)
  const H = env.horizonDays
  const last = addDays(today, H)

  const windowFlights = async () =>
    (await db.execute<{ n: number }>(sql`select count(*)::int as n from flights where dep_date between ${today}::date and ${last}::date`))
      .rows[0].n
  const flightAt = async (daysOut: number) =>
    (
      await db.execute<{ flightid: number }>(sql`
        select flightid from flights where dep_date = ${addDays(today, daysOut)}::date and flightnumber = 'CA100'
      `)
    ).rows[0].flightid
  const inputsOf = async (flightId: number) =>
    (
      await db.execute<{ inputs: any }>(sql`
        select fl.inputs from current_ladders cl join fare_ladders fl using (ladder_id) where cl.flight_id = ${flightId}
      `)
    ).rows[0].inputs

  beforeEach(async () => {
    // One day before the window (departed side), the whole window, and one day past it
    await addDailyFlights(addDays(today, -1), addDays(last, 1))
    await sellSeats(await flightAt(10), 5, fx.userId) // well ahead of the pace curve
    await db.execute(sql`truncate pricing_dirty`)
  })

  it("prices every flight in [today, today+H] exactly once, across all shards, and nothing outside", async () => {
    const n = await windowFlights()
    expect(n).toBe(2 * (H + 1))

    const r = await priceFull("test", 4, { today })
    expect(r.failed).toEqual([])
    expect(r.shards).toBe(Math.ceil((H + 1) / env.shardDays))
    expect(r).toMatchObject({ targets: n, written: n, errors: 0 })

    const { rows } = await db.execute<{ inside: number; outside: number; versions: number }>(sql`
      select
        count(*) filter (where f.dep_date between ${today}::date and ${last}::date)::int as inside,
        count(*) filter (where f.dep_date not between ${today}::date and ${last}::date)::int as outside,
        (select count(*)::int from fare_ladders) as versions
      from current_ladders cl join flights f on f.flightid = cl.flight_id
    `)
    expect(rows[0]).toEqual({ inside: n, outside: 0, versions: n }) // shard boundaries priced once
  })

  it("applies holidays and booking pace inside the window", async () => {
    await priceFull("test", 4, { today })

    const { rows } = await db.execute<{ holiday: number; maxEvent: number }>(sql`
      select count(*) filter (where fl.inputs->>'eventKey' is not null)::int as holiday,
        max((fl.inputs->>'mEvent')::numeric)::float as "maxEvent"
      from current_ladders cl join fare_ladders fl using (ladder_id)
    `)
    expect(rows[0].holiday).toBeGreaterThan(0)
    expect(rows[0].maxEvent).toBeGreaterThan(1)

    const sold = await inputsOf(await flightAt(10))
    expect(sold).toMatchObject({ daysOut: 10, sold: 5 })
    expect(sold.rho).toBeGreaterThan(1)
    expect((await inputsOf(await flightAt(200))).rho).toBe(1) // beyond the pace horizon
  })

  it("skips everything on a re-run and only rewrites near-term ladders the next night", async () => {
    const first = await priceFull("test", 4, { today })
    expect(await priceFull("test", 4, { today })).toMatchObject({ written: 0, skipped: first.targets })

    const roll = await priceFull("roll", 4, { today: addDays(today, 1) })
    expect(roll.failed).toEqual([])
    expect(roll.written).toBeLessThan(roll.targets)
    const { rows } = await db.execute<{ far: number }>(sql`
      select count(*)::int as far from fare_ladders
      where reason = 'roll' and version > 1 and (inputs->>'daysOut')::int > 121
    `)
    expect(rows[0].far).toBe(0) // far-out ladders depend on nothing that moves day to day (new date H+1 is version 1)
  })
})

describe("ladder cache", () => {
  it("only lets a newer ladder replace a cached one", async () => {
    await priceDateRange(...RANGE, "test")
    const cached = decodeLadder((await redis.hget(ladderKey(fx.flightId), "ECO")) as string)
    await pushLadders([
      { flightId: fx.flightId, cabin: "ECO", ladderId: 999, computedAtMs: cached.computedAtMs - 1, depDate: "2030-01-10", snapshot: cached.snapshot },
    ])
    expect(decodeLadder((await redis.hget(ladderKey(fx.flightId), "ECO")) as string).ladderId).toBe(cached.ladderId)
  })

  it("re-pushes ladders whose push failed", async () => {
    await priceDateRange(...RANGE, "test")
    await redis.del(ladderKey(fx.flightId))
    await db.execute(sql`update current_ladders set cache_synced = false where flight_id = ${fx.flightId}`)
    expect(await sweepUnsynced()).toBe(1)
    expect(await redis.hexists(ladderKey(fx.flightId), "ECO")).toBe(1)
  })

  it("rebuilds the cache from Postgres after Redis loses it, serving from Postgres meanwhile", async () => {
    process.env.PRICING_SOURCE = "ladder"
    await priceDateRange(...RANGE, "test")
    const before = await searchFlights("HAN", "SGN", "2030-01-10")
    await redis.flushdb()
    expect(await searchFlights("HAN", "SGN", "2030-01-10")).toEqual(before) // DB fallback
    const r = await tick()
    expect(r.cache_warmed).toBe(2)
    expect(await redis.exists(LADDER_EPOCH_KEY)).toBe(1)
  })
})

describe("sale-time read path (PRICING_SOURCE=ladder)", () => {
  beforeEach(async () => {
    process.env.PRICING_SOURCE = "ladder"
    await priceDateRange(...RANGE, "test")
  })

  it("prices search from the ladder and steps up as seats are taken", async () => {
    const snapshot = (await ladderRow(fx.flightId)).snapshot
    const [flight] = await searchFlights("HAN", "SGN", "2030-01-10")
    expect(flight.economyPrice).toBe(snapshot.buckets[0].prices.SAVER)
    expect(flight.economyAvailability).toBe(6)

    // Sell past the cheapest bucket's threshold: price shown steps up without any worker run
    process.env.PRICING_SOURCE = "legacy"
    const n = snapshot.buckets[0].threshold
    await createBooking(await makeDraft(fx.flightId, fx.seatIds.slice(0, n), "fill"), null)
    process.env.PRICING_SOURCE = "ladder"
    const [after] = await searchFlights("HAN", "SGN", "2030-01-10")
    expect(after.economyPrice).toBeGreaterThan(flight.economyPrice as number)
    expect(after.economyAvailability).toBe(6 - n)
  })

  it("books at a quoted fare and records bucket and ladder on the tickets", async () => {
    const draftId = await makeDraft(fx.flightId, [fx.seatIds[0]], "q")
    const fares = await fareOptions(fx.flightId, [1], 1, draftId)
    const price = fares!.fares[0].price
    const { patchDraft, loadDraft } = await import("@/lib/redis/booking-draft")
    const draft = (await loadDraft(draftId))!
    await patchDraft(draftId, { flights: { ...draft.flights, departure: { ...draft.flights.departure!, price } } })

    const created = await createBooking(draftId, null)
    expect(created.totalPrice).toBe(price)
    const { rows } = await db.execute(sql`select cabin_code, family_code, bucket_code, ladder_id from tickets`)
    expect(rows[0]).toMatchObject({ cabin_code: "ECO", family_code: "SAVER", bucket_code: (fares!.fares[0] as { bucket?: string }).bucket })
    expect((rows[0] as { ladder_id: number }).ladder_id).toBe((await ladderRow(fx.flightId)).ladder_id)
  })

  it("rejects a price that matches neither a quote nor the current fare", async () => {
    const draftId = await makeDraft(fx.flightId, [fx.seatIds[0]], "bad") // draft price = legacy FARE
    await expect(createBooking(draftId, null)).rejects.toMatchObject({ status: 409 })
  })
})

describe("booking expiry without the worker", () => {
  it("frees an abandoned booking's seat on conflict and books it", async () => {
    process.env.PRICING_SOURCE = "legacy"
    const seat = fx.seatIds[0]
    const first = await createBooking(await makeDraft(fx.flightId, [seat], "gone"), null)
    await db.execute(sql`update bookings set expiresat = now() - interval '1 second' where bookingid = ${first.bookingId}`)

    const second = await createBooking(await makeDraft(fx.flightId, [seat], "next"), null)
    expect(second.bookingId).not.toBe(first.bookingId)
    const { rows } = await db.execute(sql`select bookingstatus from bookings order by bookingid`)
    expect(rows.map((r) => (r as { bookingstatus: string }).bookingstatus)).toEqual(["Expired", "Pending"])
    void bookings
  })
})
