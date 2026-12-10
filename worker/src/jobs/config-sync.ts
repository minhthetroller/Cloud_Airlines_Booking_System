import { createHash } from "crypto"
import { sql } from "drizzle-orm"
import { db, type WorkerTx } from "../db"
import { loadPricingConfig, loadRoutesConfig } from "../config/load"

const CONFIG_TABLES = [
  "cabins",
  "fare_families",
  "routes",
  "route_fares",
  "bucket_templates",
  "dow_multipliers",
  "tod_multipliers",
  "fare_caps",
  "pricing_params",
] as const

/** Fingerprint of every config table, to tell whether a sync changed anything. */
async function configFingerprint(tx: WorkerTx): Promise<string> {
  const hash = createHash("sha1")
  for (const table of CONFIG_TABLES) {
    const { rows } = await tx.execute(sql.raw(`select coalesce(json_agg(t order by t), '[]') as j from ${table} t`))
    hash.update(JSON.stringify(rows[0]))
  }
  const { rows } = await tx.execute(
    sql`select coalesce(json_agg(e order by e.event_key), '[]') as j from (select event_key, start_date, end_date, pre_days, post_days, profile_mults, cheap_cut_n, priority from demand_events where source = 'manual') e`,
  )
  hash.update(JSON.stringify(rows[0]))
  return hash.digest("hex")
}

const json = (v: unknown) => JSON.stringify(v)

/**
 * YAML -> Postgres, in one transaction. Rows that left the YAML are deleted.
 * Returns changed = true when any config row differs afterwards (caller then reprices everything).
 */
export async function configSync(): Promise<{ changed: boolean; routes: number }> {
  const pricing = loadPricingConfig()
  const routeCfg = loadRoutesConfig()

  return db.transaction(async (tx) => {
    const before = await configFingerprint(tx)

    await tx.execute(sql`
      insert into cabins (cabin_code, name, rank)
      select code, name, rank from jsonb_to_recordset(${json(pricing.cabins)}::jsonb) as x(code text, name text, rank int)
      on conflict (cabin_code) do update set name = excluded.name, rank = excluded.rank
    `)

    await tx.execute(sql`
      insert into fare_families (family_code, cabin_code, name, price_uplift, legacy_classid)
      select code, cabin, name, uplift, legacy_classid
      from jsonb_to_recordset(${json(pricing.fare_families)}::jsonb) as x(code text, cabin text, name text, uplift numeric, legacy_classid int)
      on conflict (family_code) do update set cabin_code = excluded.cabin_code, name = excluded.name,
        price_uplift = excluded.price_uplift, legacy_classid = excluded.legacy_classid
    `)
    await tx.execute(sql`
      delete from fare_families where family_code not in
        (select code from jsonb_to_recordset(${json(pricing.fare_families)}::jsonb) as x(code text))
    `)
    // Keep the legacy class mapping in step with the families
    await tx.execute(sql`
      update ticketclasses tc set cabin_code = ff.cabin_code, family_code = ff.family_code
      from fare_families ff where ff.legacy_classid = tc.classid
    `)

    const buckets = Object.entries(pricing.buckets).flatMap(([cabin, list]) =>
      list.map((b, i) => ({ cabin, code: b.code, rank: i + 1, r: b.fare_ratio, t: b.threshold_share, m: b.min_days_out })),
    )
    await tx.execute(sql`delete from bucket_templates`)
    await tx.execute(sql`
      insert into bucket_templates (cabin_code, bucket_code, rank, fare_ratio, threshold_share, min_days_out)
      select cabin, code, rank, r, t, m from jsonb_to_recordset(${json(buckets)}::jsonb) as x(cabin text, code text, rank int, r numeric, t numeric, m int)
    `)

    const dow = Object.entries(pricing.dow_multipliers).map(([d, m]) => ({ d: Number(d), m }))
    await tx.execute(sql`delete from dow_multipliers`)
    await tx.execute(sql`
      insert into dow_multipliers (dow, multiplier)
      select d, m from jsonb_to_recordset(${json(dow)}::jsonb) as x(d int, m numeric)
    `)

    await tx.execute(sql`delete from tod_multipliers`)
    await tx.execute(sql`
      insert into tod_multipliers (start_hour, end_hour, multiplier)
      select start, "end", multiplier from jsonb_to_recordset(${json(pricing.tod_multipliers)}::jsonb) as x(start int, "end" int, multiplier numeric)
    `)

    const caps = Object.entries(pricing.fare_caps).flatMap(([cabin, list]) => list.map((c) => ({ cabin, ...c })))
    await tx.execute(sql`delete from fare_caps`)
    await tx.execute(sql`
      insert into fare_caps (cabin_code, min_km, max_km, max_fare)
      select cabin, min_km, max_km, max_fare from jsonb_to_recordset(${json(caps)}::jsonb) as x(cabin text, min_km int, max_km int, max_fare numeric)
    `)

    const params = Object.entries(pricing.pricing_params).map(([k, v]) => ({ k, v }))
    await tx.execute(sql`delete from pricing_params`)
    await tx.execute(sql`
      insert into pricing_params (key, value) select k, v from jsonb_to_recordset(${json(params)}::jsonb) as x(k text, v numeric)
    `)

    const routes = routeCfg.routes
    await tx.execute(sql`
      insert into routes (origin, dest, distance_km, holiday_profile, is_outbound)
      select origin, dest, distance_km, profile, is_outbound
      from jsonb_to_recordset(${json(routes)}::jsonb) as x(origin text, dest text, distance_km int, profile text, is_outbound boolean)
      on conflict (origin, dest) do update set distance_km = excluded.distance_km,
        holiday_profile = excluded.holiday_profile, is_outbound = excluded.is_outbound
    `)
    await tx.execute(sql`
      delete from routes where (origin, dest) not in
        (select origin, dest from jsonb_to_recordset(${json(routes)}::jsonb) as x(origin text, dest text))
    `)
    const fares = routes.flatMap((r) =>
      Object.entries(routeCfg.cabin_factors).map(([cabin, factor]) => ({
        origin: r.origin,
        dest: r.dest,
        cabin,
        fare: r.fares?.[cabin] ?? Math.round(r.eco * factor),
      })),
    )
    await tx.execute(sql`delete from route_fares`)
    await tx.execute(sql`
      insert into route_fares (route_id, cabin_code, base_fare)
      select r.route_id, x.cabin, x.fare
      from jsonb_to_recordset(${json(fares)}::jsonb) as x(origin text, dest text, cabin text, fare numeric)
      join routes r on r.origin = x.origin and r.dest = x.dest
    `)

    // Manual events override generated ones with the same key
    await tx.execute(sql`
      insert into demand_events (event_key, name, start_date, end_date, pre_days, post_days, profile_mults, cheap_cut_n, source, priority)
      select key, name, start_date, end_date, pre_days, post_days, mults, cheap_cut_n, 'manual', priority
      from jsonb_to_recordset(${json(pricing.events)}::jsonb)
        as x(key text, name text, start_date date, end_date date, pre_days int, post_days int, mults jsonb, cheap_cut_n int, priority int)
      on conflict (event_key) do update set name = excluded.name, start_date = excluded.start_date, end_date = excluded.end_date,
        pre_days = excluded.pre_days, post_days = excluded.post_days, profile_mults = excluded.profile_mults,
        cheap_cut_n = excluded.cheap_cut_n, source = 'manual', priority = excluded.priority
    `)
    await tx.execute(sql`
      delete from demand_events where source = 'manual' and event_key not in
        (select key from jsonb_to_recordset(${json(pricing.events)}::jsonb) as x(key text))
    `)

    const after = await configFingerprint(tx)
    return { changed: before !== after, routes: routes.length }
  })
}
