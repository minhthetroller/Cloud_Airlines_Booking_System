import { diffDays } from "./dates"
import { demandMultiplier, dowMultiplier, todMultiplier } from "./multipliers"
import type { LadderBucket, LadderInputs, LadderSnapshot, LadderTarget, PricingContext } from "./types"

const ROUND_TO = 10_000

/** Round half up to the nearest 10,000 VND (epsilon absorbs float noise such as 1064999.9999). */
export const roundFare = (raw: number): number => Math.floor(raw / ROUND_TO + 0.5 + 1e-9) * ROUND_TO

const clamp = (x: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, x))

export class PricingInputError extends Error {}

/**
 * Builds the fare ladder of one flight x cabin (doc 4.2 to 4.4):
 *   price(k, family) = round(base x r_k x m_dow x m_tod x m_event x uplift), capped for ECO
 *   threshold(k)     = round(C x theta'_k) with booking pace and holiday cut applied
 * Buckets whose capped price is not above the previous bucket's are merged into it.
 */
export function computeLadder(
  ctx: PricingContext,
  target: LadderTarget,
  today: string,
): { snapshot: LadderSnapshot; inputs: LadderInputs } {
  const route = ctx.routes.get(`${target.origin}-${target.dest}`)
  if (!route) throw new PricingInputError(`No route ${target.origin}-${target.dest}`)
  const baseFare = ctx.baseFares.get(`${route.routeId}:${target.cabin}`)
  if (baseFare === undefined) throw new PricingInputError(`No base fare for route ${route.routeId} cabin ${target.cabin}`)
  const templates = ctx.buckets.get(target.cabin)
  const families = ctx.families.get(target.cabin)
  if (!templates?.length || !families?.length) throw new PricingInputError(`No buckets or families for cabin ${target.cabin}`)

  const daysOut = diffDays(today, target.depDate)
  const mDow = dowMultiplier(ctx, target.depDate)
  const mTod = todMultiplier(ctx, target.depHour)
  const { mult: mEvent, event } = demandMultiplier(ctx, route, target.depDate)
  const dateMult = mDow * mTod * mEvent
  const cap =
    ctx.caps.get(target.cabin)?.find((c) => route.distanceKm >= c.minKm && (c.maxKm === null || route.distanceKm < c.maxKm))
      ?.maxFare ?? null

  // 4.4 seat thresholds
  const C = target.capacity
  const p = ctx.pace
  let theta = templates.map((b) => b.thresholdShare)
  const top = theta.length - 1

  let rho = 1
  if (daysOut > 0 && daysOut <= p.horizonDays && C > 0) {
    const lfExp = p.lfTarget * Math.exp(-daysOut / p.tauDays)
    const lfAct = target.sold / C
    rho = clamp(lfAct / Math.max(lfExp, p.lfExpFloor), p.rhoMin, p.rhoMax)
    theta = theta.map((t, k) => (k === top ? t : clamp(t - p.beta * (rho - 1), 0, 1)))
  }

  // Holiday cut is applied after pace so slow sales can never reopen a closed cheap bucket
  let holidayCut = 0
  if (event && mEvent >= p.holidayCutMult) {
    holidayCut = Math.min(event.cheapCutN, top)
    for (let k = 0; k < holidayCut; k++) theta[k] = 0
  }

  // Thresholds never decrease with rank, and the top bucket sells the whole cabin
  for (let k = 1; k < theta.length; k++) theta[k] = Math.max(theta[k], theta[k - 1])
  theta[top] = 1

  const primary = families[0].code
  const buckets: LadderBucket[] = []
  templates.forEach((tpl, k) => {
    const prices: Record<string, number> = {}
    for (const fam of families) {
      let amount = roundFare(baseFare * tpl.fareRatio * dateMult * fam.uplift)
      if (cap !== null) amount = Math.min(amount, cap)
      prices[fam.code] = amount
    }
    const bucket: LadderBucket = {
      code: tpl.code,
      rank: tpl.rank,
      threshold: Math.round(C * theta[k]),
      minDaysOut: tpl.minDaysOut,
      prices,
    }

    // 4.3 strictly increasing prices: merge a flattened bucket into the previous one
    const prev = buckets[buckets.length - 1]
    if (prev && bucket.prices[primary] <= prev.prices[primary]) {
      prev.threshold = Math.max(prev.threshold, bucket.threshold)
      prev.minDaysOut = Math.min(prev.minDaysOut, bucket.minDaysOut)
      for (const fam of families) prev.prices[fam.code] = Math.max(prev.prices[fam.code], bucket.prices[fam.code])
      return
    }
    buckets.push(bucket)
  })

  return {
    snapshot: { capacity: C, buckets },
    inputs: {
      today,
      daysOut,
      baseFare,
      mDow,
      mTod,
      mEvent: Number(mEvent.toFixed(6)),
      eventKey: event?.key ?? null,
      dateMult: Number(dateMult.toFixed(6)),
      cap,
      sold: target.sold,
      capacity: C,
      rho: Number(rho.toFixed(6)),
      holidayCut,
    },
  }
}
