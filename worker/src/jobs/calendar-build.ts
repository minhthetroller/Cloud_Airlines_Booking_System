import { sql } from "drizzle-orm"
import { addDays, todayIct } from "@/lib/pricing/dates"
import { lunarToSolar } from "../calendar/lunar"
import { loadCalendarConfig } from "../config/load"
import { db } from "../db"

const pad = (n: number) => String(n).padStart(2, "0")

/**
 * Generates holiday demand events for this year and the next `horizon_years`. Generated rows
 * never overwrite manual ones (same event_key). Returns how many rows were inserted or changed.
 */
export async function calendarBuild(): Promise<{ events: number; changed: number }> {
  const cfg = loadCalendarConfig()
  const thisYear = Number(todayIct().slice(0, 4))
  const events = []
  for (let year = thisYear; year <= thisYear + cfg.horizon_years; year++) {
    for (const h of cfg.holidays) {
      const day = h.lunar ? lunarToSolar(h.lunar.day, h.lunar.month, year) : `${year}-${pad(h.solar!.month)}-${pad(h.solar!.day)}`
      events.push({
        key: `${h.key}-${year}`,
        name: `${h.name} ${year}`,
        start_date: addDays(day, h.start_offset),
        end_date: addDays(day, h.end_offset),
        pre_days: h.pre_days,
        post_days: h.post_days,
        mults: h.mults,
        cheap_cut_n: h.cheap_cut_n,
      })
    }
  }
  const { rows } = await db.execute<{ n: number }>(sql`
    with upserted as (
      insert into demand_events (event_key, name, start_date, end_date, pre_days, post_days, profile_mults, cheap_cut_n, source, priority)
      select key, name, start_date, end_date, pre_days, post_days, mults, cheap_cut_n, 'generated', 0
      from jsonb_to_recordset(${JSON.stringify(events)}::jsonb)
        as x(key text, name text, start_date date, end_date date, pre_days int, post_days int, mults jsonb, cheap_cut_n int)
      on conflict (event_key) do update set name = excluded.name, start_date = excluded.start_date, end_date = excluded.end_date,
        pre_days = excluded.pre_days, post_days = excluded.post_days, profile_mults = excluded.profile_mults,
        cheap_cut_n = excluded.cheap_cut_n
      where demand_events.source = 'generated'
        and (demand_events.start_date, demand_events.end_date, demand_events.pre_days, demand_events.post_days,
             demand_events.profile_mults, demand_events.cheap_cut_n)
          is distinct from
            (excluded.start_date, excluded.end_date, excluded.pre_days, excluded.post_days, excluded.profile_mults, excluded.cheap_cut_n)
      returning 1
    )
    select count(*)::int as n from upserted
  `)
  return { events: events.length, changed: rows[0].n }
}
