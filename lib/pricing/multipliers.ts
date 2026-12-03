import { diffDays, isoWeekday } from "./dates"
import type { DemandEvent, PricingContext, RouteInfo } from "./types"

export function dowMultiplier(ctx: PricingContext, depDate: string): number {
  return ctx.dow.get(isoWeekday(depDate)) ?? 1
}

export function todMultiplier(ctx: PricingContext, depHour: number): number {
  return ctx.tod.find((b) => depHour >= b.startHour && depHour < b.endHour)?.multiplier ?? 1
}

/**
 * Multiplier of one event on one date for one route (doc 4.2), or null when the date is outside
 * both of the event's travel windows.
 *   outbound window: [start - pre_days, start]   peak on start - 1
 *   return window:   [end, end + post_days]      peak on end + 1
 * A route earns the linear ramp in its own window and the counter multiplier in the opposite one.
 */
export function eventMultiplier(event: DemandEvent, route: RouteInfo, d: string): number | null {
  const { peak, counter } = event.mults[route.profile]
  const toStart = diffDays(d, event.startDate) // > 0 before the holiday
  const fromEnd = diffDays(event.endDate, d) // > 0 after the holiday
  const inOutbound = toStart >= 0 && toStart <= event.preDays
  const inReturn = fromEnd >= 0 && fromEnd <= event.postDays
  if (!inOutbound && !inReturn) return null

  const ownWindow = route.isOutbound ? inOutbound : inReturn
  if (!ownWindow) return counter

  const distanceToPeak = route.isOutbound ? Math.abs(toStart - 1) : Math.abs(fromEnd - 1)
  const ramp = route.isOutbound ? event.preDays : event.postDays
  const w = Math.max(0, 1 - distanceToPeak / Math.max(ramp, 1))
  return 1 + (peak - 1) * w
}

/** Max over all events covering the date, or 1.0 when none does. */
export function demandMultiplier(
  ctx: PricingContext,
  route: RouteInfo,
  d: string,
): { mult: number; event: DemandEvent | null } {
  let best: { mult: number; event: DemandEvent | null } | null = null
  for (const event of ctx.events) {
    const m = eventMultiplier(event, route, d)
    if (m === null) continue
    if (!best || m > best.mult) best = { mult: m, event }
  }
  return best ?? { mult: 1, event: null }
}
