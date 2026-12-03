import path from "path"
import { sql } from "drizzle-orm"
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest"
import { db, pool } from "@/lib/db"
import { bookings } from "@/lib/db/schema"
import { decodeLadder, LADDER_EPOCH_KEY, ladderKey } from "@/lib/pricing/cache-codec"
import { addDays } from "@/lib/pricing/dates"
import { redis } from "@/lib/redis/client"
import { createBooking } from "@/lib/server/bookings"
import { fareOptions, searchFlights } from "@/lib/server/flights"
import { pushLadders, sweepUnsynced } from "@/worker/src/cache/ladder-cache"
import { pool as workerPool } from "@/worker/src/db"
import { pricePlan } from "@/worker/src/handlers/price-plan"
import { tick } from "@/worker/src/handlers/tick"
import { calendarBuild } from "@/worker/src/jobs/calendar-build"
import { configSync } from "@/worker/src/jobs/config-sync"
import { priceDateRange, priceDirtyFlights } from "@/worker/src/pricing/run"
import { redis as workerRedis } from "@/worker/src/redis"
import { count, type Fixture, makeDraft, resetFixture } from "./helpers"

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
