import { sql } from "drizzle-orm"
import type { DemandEvent, HolidayProfile, PaceParams, PricingContext } from "@/lib/pricing/types"
import type { SqlExecutor } from "@/lib/booking/expire"

const DEFAULT_PACE: PaceParams = {
  lfTarget: 0.85,
  tauDays: 30,
  beta: 0.15,
  horizonDays: 120,
  rhoMin: 0.5,
  rhoMax: 2,
  lfExpFloor: 0.02,
  holidayCutMult: 1.3,
}

const PARAM_KEYS: Record<string, keyof PaceParams> = {
  lf_target: "lfTarget",
  tau_days: "tauDays",
  beta: "beta",
  pace_horizon_days: "horizonDays",
  rho_min: "rhoMin",
  rho_max: "rhoMax",
  lf_exp_floor: "lfExpFloor",
  holiday_cut_mult: "holidayCutMult",
}

async function rows<T>(executor: SqlExecutor, query: ReturnType<typeof sql>): Promise<T[]> {
  return (await executor.execute(query)).rows as T[]
}

/** Loads every pricing input (a few KB) once per run. */
export async function loadPricingContext(executor: SqlExecutor, eventsFrom: string, eventsTo: string): Promise<PricingContext> {
  const [routeRows, fareRows, bucketRows, familyRows, dowRows, todRows, capRows, paramRows, eventRows] = await Promise.all([
    rows<{ route_id: number; origin: string; dest: string; distance_km: number; holiday_profile: HolidayProfile; is_outbound: boolean }>(
      executor,
      sql`select route_id, origin, dest, distance_km, holiday_profile, is_outbound from routes`,
    ),
    rows<{ route_id: number; cabin_code: string; base_fare: string }>(executor, sql`select route_id, cabin_code, base_fare from route_fares`),
    rows<{ cabin_code: string; bucket_code: string; rank: number; fare_ratio: string; threshold_share: string; min_days_out: number }>(
      executor,
      sql`select * from bucket_templates order by cabin_code, rank`,
    ),
    rows<{ cabin_code: string; family_code: string; price_uplift: string }>(
      executor,
      sql`select cabin_code, family_code, price_uplift from fare_families order by cabin_code, price_uplift, family_code`,
    ),
    rows<{ dow: number; multiplier: string }>(executor, sql`select dow, multiplier from dow_multipliers`),
    rows<{ start_hour: number; end_hour: number; multiplier: string }>(executor, sql`select * from tod_multipliers order by start_hour`),
    rows<{ cabin_code: string; min_km: number; max_km: number | null; max_fare: string }>(
      executor,
      sql`select * from fare_caps order by cabin_code, min_km`,
    ),
    rows<{ key: string; value: string }>(executor, sql`select key, value from pricing_params`),
    rows<{
      event_key: string
      start_date: string
      end_date: string
      pre_days: number
      post_days: number
      profile_mults: DemandEvent["mults"]
      cheap_cut_n: number
      priority: number
    }>(
      executor,
      // Events whose travel windows can touch the priced dates
      sql`select event_key, start_date::text, end_date::text, pre_days, post_days, profile_mults, cheap_cut_n, priority
          from demand_events
          where end_date + post_days >= ${eventsFrom}::date and start_date - pre_days <= ${eventsTo}::date`,
    ),
  ])

  const group = <T, V>(items: T[], key: (t: T) => string, value: (t: T) => V) => {
    const m = new Map<string, V[]>()
    for (const item of items) m.set(key(item), [...(m.get(key(item)) ?? []), value(item)])
    return m
  }

  const pace = { ...DEFAULT_PACE }
  for (const p of paramRows) if (PARAM_KEYS[p.key]) pace[PARAM_KEYS[p.key]] = Number(p.value)

  return {
    routes: new Map(
      routeRows.map((r) => [
        `${r.origin}-${r.dest}`,
        { routeId: r.route_id, origin: r.origin, dest: r.dest, distanceKm: r.distance_km, profile: r.holiday_profile, isOutbound: r.is_outbound },
      ]),
    ),
    baseFares: new Map(fareRows.map((r) => [`${r.route_id}:${r.cabin_code}`, Number(r.base_fare)])),
    buckets: group(
      bucketRows,
      (r) => r.cabin_code,
      (r) => ({
        code: r.bucket_code,
        rank: r.rank,
        fareRatio: Number(r.fare_ratio),
        thresholdShare: Number(r.threshold_share),
        minDaysOut: r.min_days_out,
      }),
    ),
    families: group(familyRows, (r) => r.cabin_code, (r) => ({ code: r.family_code, uplift: Number(r.price_uplift) })),
    dow: new Map(dowRows.map((r) => [r.dow, Number(r.multiplier)])),
    tod: todRows.map((r) => ({ startHour: r.start_hour, endHour: r.end_hour, multiplier: Number(r.multiplier) })),
    caps: group(capRows, (r) => r.cabin_code, (r) => ({ minKm: r.min_km, maxKm: r.max_km, maxFare: Number(r.max_fare) })),
    events: eventRows.map((r) => ({
      key: r.event_key,
      startDate: r.start_date,
      endDate: r.end_date,
      preDays: r.pre_days,
      postDays: r.post_days,
      mults: r.profile_mults,
      cheapCutN: r.cheap_cut_n,
      priority: r.priority,
    })),
    pace,
  }
}
