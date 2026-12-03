import { describe, expect, it } from "vitest"
import { addDays, diffDays, isoWeekday } from "@/lib/pricing/dates"
import { hashLadder } from "@/lib/pricing/hash"
import { computeLadder, roundFare } from "@/lib/pricing/ladder"
import { openBucket, quoteFare } from "@/lib/pricing/sale"
import type { DemandEvent, LadderTarget, PricingContext, RouteInfo } from "@/lib/pricing/types"

const ECO_BUCKETS = [
  { code: "L", rank: 1, fareRatio: 0.7, thresholdShare: 0.2, minDaysOut: 21 },
  { code: "K", rank: 2, fareRatio: 0.85, thresholdShare: 0.4, minDaysOut: 14 },
  { code: "M", rank: 3, fareRatio: 1.0, thresholdShare: 0.6, minDaysOut: 7 },
  { code: "H", rank: 4, fareRatio: 1.2, thresholdShare: 0.75, minDaysOut: 3 },
  { code: "B", rank: 5, fareRatio: 1.45, thresholdShare: 0.9, minDaysOut: 0 },
  { code: "Y", rank: 6, fareRatio: 1.8, thresholdShare: 1.0, minDaysOut: 0 },
]

const TET: DemandEvent = {
  key: "tet-2027",
  startDate: "2027-02-05",
  endDate: "2027-02-10",
  preDays: 10,
  postDays: 8,
  mults: {
    homebound: { peak: 1.6, counter: 0.85 },
    leisure: { peak: 1.4, counter: 1.2 },
    neutral: { peak: 1.15, counter: 1.0 },
  },
  cheapCutN: 2,
  priority: 0,
}

function context(over: Partial<PricingContext> = {}): PricingContext {
  const routes: RouteInfo[] = [
    { routeId: 1, origin: "SGN", dest: "HAN", distanceKm: 1160, profile: "homebound", isOutbound: true },
    { routeId: 2, origin: "HAN", dest: "SGN", distanceKm: 1160, profile: "homebound", isOutbound: false },
  ]
  return {
    routes: new Map(routes.map((r) => [`${r.origin}-${r.dest}`, r])),
    baseFares: new Map([
      ["1:ECO", 1_600_000],
      ["2:ECO", 1_600_000],
    ]),
    buckets: new Map([["ECO", ECO_BUCKETS]]),
    families: new Map([["ECO", [{ code: "SAVER", uplift: 1 }, { code: "FLEX", uplift: 1.3 }]]]),
    dow: new Map([
      [1, 1],
      [2, 0.95],
      [3, 0.95],
      [4, 1],
      [5, 1.1],
      [6, 1.05],
      [7, 1.1],
    ]),
    tod: [{ startHour: 0, endHour: 24, multiplier: 1 }],
    caps: new Map([["ECO", [{ minKm: 0, maxKm: null, maxFare: 4_000_000 }]]]),
    events: [],
    pace: {
      lfTarget: 0.85,
      tauDays: 30,
      beta: 0.15,
      horizonDays: 120,
      rhoMin: 0.5,
      rhoMax: 2,
      lfExpFloor: 0.02,
      holidayCutMult: 1.3,
    },
    ...over,
  }
}

// Doc 4.6: SGN->HAN, Tuesday 14:00, 20 days out, C = 108, sold 56
const TODAY = "2026-12-02"
const TUESDAY = "2026-12-22"
const example: LadderTarget = {
  flightId: 1,
  origin: "SGN",
  dest: "HAN",
  cabin: "ECO",
  depDate: TUESDAY,
  depHour: 14,
  capacity: 108,
  sold: 56,
}

describe("dates", () => {
  it("does calendar arithmetic", () => {
    expect(isoWeekday(TUESDAY)).toBe(2)
    expect(diffDays(TODAY, TUESDAY)).toBe(20)
    expect(addDays("2026-12-31", 1)).toBe("2027-01-01")
  })
})

describe("computeLadder", () => {
  it("reproduces the worked example of doc 4.6 exactly", () => {
    const { snapshot, inputs } = computeLadder(context(), example, TODAY)
    expect(inputs.daysOut).toBe(20)
    expect(inputs.rho).toBeCloseTo(1.188, 3)
    expect(snapshot.buckets.map((b) => [b.code, b.prices.SAVER, b.threshold])).toEqual([
      ["L", 1_060_000, 19],
      ["K", 1_290_000, 40],
      ["M", 1_520_000, 62],
      ["H", 1_820_000, 78],
      ["B", 2_200_000, 94],
      ["Y", 2_740_000, 108],
    ])
    // taken = 56 sold + 2 pax: L fenced (20 < 21), K full (58 > 40), M open
    expect(quoteFare(snapshot, "SAVER", 56, 2, 20)).toEqual({ bucket: "M", amount: 1_520_000 })
    // five more seats sell: M closes, price steps up with no worker run
    expect(quoteFare(snapshot, "SAVER", 61, 2, 20)).toEqual({ bucket: "H", amount: 1_820_000 })
  })

  it("uses base thresholds without pace far from departure", () => {
    const { snapshot } = computeLadder(context(), { ...example, depDate: "2027-06-01", sold: 0 }, TODAY)
    expect(snapshot.buckets.map((b) => b.threshold)).toEqual([22, 43, 65, 81, 97, 108])
  })

  it("never exceeds the cap and keeps prices strictly increasing", () => {
    const ctx = context({ events: [TET] })
    ctx.baseFares.set("1:ECO", 2_500_000)
    const { snapshot, inputs } = computeLadder(ctx, { ...example, depDate: "2027-02-04", sold: 0 }, TODAY)
    expect(inputs.mEvent).toBeCloseTo(1.6)
    const saver = snapshot.buckets.map((b) => b.prices.SAVER)
    for (const b of snapshot.buckets) for (const v of Object.values(b.prices)) expect(v).toBeLessThanOrEqual(4_000_000)
    for (let i = 1; i < saver.length; i++) expect(saver[i]).toBeGreaterThan(saver[i - 1])
    expect(snapshot.buckets.length).toBeLessThan(ECO_BUCKETS.length) // capped top buckets merged
    expect(snapshot.buckets[snapshot.buckets.length - 1].threshold).toBe(108)
  })

  it("prices Tet by direction: outbound peaks before, counter-direction is cheap", () => {
    const ctx = context({ events: [TET] })
    const price = (origin: string, dest: string, depDate: string) =>
      computeLadder(ctx, { ...example, origin, dest, depDate, sold: 0 }, TODAY).snapshot.buckets.find((b) => b.code === "M")
        ?.prices.SAVER ?? 0
    const before = "2027-02-03"
    const after = "2027-02-12"
    expect(price("SGN", "HAN", before)).toBeGreaterThan(price("HAN", "SGN", before))
    expect(price("HAN", "SGN", after)).toBeGreaterThan(price("SGN", "HAN", after))
  })

  it("closes the cheapest buckets on a big holiday", () => {
    const ctx = context({ events: [TET] })
    const { snapshot, inputs } = computeLadder(ctx, { ...example, depDate: "2027-02-04", sold: 0 }, TODAY)
    expect(inputs.holidayCut).toBe(2)
    expect(snapshot.buckets[0].threshold).toBe(0)
    expect(openBucket(snapshot, 0, 1, 64)?.code).not.toBe("L")
  })

  it("closes cheap buckets earlier when selling ahead of the curve", () => {
    const slow = computeLadder(context(), { ...example, sold: 10 }, TODAY).snapshot
    const fast = computeLadder(context(), { ...example, sold: 90 }, TODAY).snapshot
    expect(fast.buckets[2].threshold).toBeLessThan(slow.buckets[2].threshold)
  })

  it("hashes identical ladders identically", () => {
    const a = computeLadder(context(), example, TODAY).snapshot
    const b = computeLadder(context(), example, TODAY).snapshot
    expect(hashLadder(a)).toBe(hashLadder(b))
    expect(hashLadder(a)).not.toBe(hashLadder(computeLadder(context(), { ...example, sold: 90 }, TODAY).snapshot))
  })

  it("rounds half up to 10,000", () => {
    expect(roundFare(1_064_000)).toBe(1_060_000)
    expect(roundFare(1_065_000)).toBe(1_070_000)
  })
})
