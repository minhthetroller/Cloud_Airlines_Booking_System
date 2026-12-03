import "server-only"

import { asc, ne, sql } from "drizzle-orm"
import { db } from "@/lib/db"
import { airports, ticketclasses } from "@/lib/db/schema"
import { currentLadders } from "@/lib/cache/ladder-read"
import { diffDays, todayIct } from "@/lib/pricing/dates"
import { LEGACY_CLASSES } from "@/lib/pricing/legacy"
import { quoteFare } from "@/lib/pricing/sale"
import { saveQuotes } from "@/lib/redis/quotes"
import { heldSeatIdsByFlight } from "@/lib/redis/seat-holds"
import { expireStaleBookingsInBackground } from "./bookings"

/** Which prices the read path serves: legacy flightprices, or worker-built fare ladders. */
export const pricingSource = (): "legacy" | "ladder" => (process.env.PRICING_SOURCE === "ladder" ? "ladder" : "legacy")

const ECONOMY_CLASS_IDS = [1, 2, 3]
const FIRST_CLASS_IDS = [4, 5]

const idList = (ids: number[]) =>
  sql.join(
    ids.map((id) => sql`${id}`),
    sql`, `,
  )

export async function listAirports(exclude?: string | null) {
  const query = db
    .select({
      airportcode: airports.airportcode,
      airportname: airports.airportname,
      city: airports.city,
      country: airports.country,
    })
    .from(airports)
  return exclude ? query.where(ne(airports.airportcode, exclude)).orderBy(asc(airports.city)) : query.orderBy(asc(airports.city))
}

export async function listTicketClasses() {
  return db.select().from(ticketclasses).orderBy(asc(ticketclasses.classid))
}

/**
 * Free seats per class for each flight: seats of the aircraft type, minus seats with a live
 * ticket (one grouped query), minus seats currently held in Redis.
 */
export async function availabilityByClass(flightIds: number[]): Promise<Map<number, Record<number, number>>> {
  const result = new Map<number, Record<number, number>>()
  if (flightIds.length === 0) return result

  const { rows } = await db.execute<{ flightid: number; classid: number; free: number }>(sql`
    select f.flightid, s.classid, (count(*) - count(t.ticketid))::int as free
    from flights f
    join airplanes a on a.airplaneid = f.airplaneid
    join seats s on s.airplanetypeid = a.airplanetypeid and s.seattype <> 'blocked'
    left join tickets t on t.flightid = f.flightid and t.seatid = s.seatid and t.status <> 'Cancelled'
    where f.flightid in (${idList(flightIds)})
    group by f.flightid, s.classid
  `)
  for (const row of rows) {
    const byClass = result.get(row.flightid) ?? {}
    byClass[row.classid] = row.free
    result.set(row.flightid, byClass)
  }

  const held = await heldSeatIdsByFlight(flightIds)
  const heldSeatIds = [...new Set([...held.values()].flat())]
  if (heldSeatIds.length > 0) {
    // Seats that are both held and ticketed were already subtracted above
    const { rows: heldRows } = await db.execute<{ flightid: number; classid: number; held: number }>(sql`
      select h.flightid, s.classid, count(*)::int as held
      from (values ${sql.join(
        [...held.entries()].flatMap(([flightId, ids]) => ids.map((seatId) => sql`(${flightId}::int, ${seatId}::int)`)),
        sql`, `,
      )}) as h(flightid, seatid)
      join seats s on s.seatid = h.seatid and s.seattype <> 'blocked'
      where not exists (
        select 1 from tickets t
        where t.flightid = h.flightid and t.seatid = h.seatid and t.status <> 'Cancelled'
      )
      group by h.flightid, s.classid
    `)
    for (const row of heldRows) {
      const byClass = result.get(row.flightid)
      if (byClass) byClass[row.classid] = Math.max(0, (byClass[row.classid] ?? 0) - row.held)
    }
  }

  return result
}

const sum = (byClass: Record<number, number> | undefined, classIds: number[]) =>
  classIds.reduce((total, id) => total + (byClass?.[id] ?? 0), 0)

/** Flights on one route and day, each with its lowest fares and remaining seats. */
export async function searchFlights(from: string, to: string, date: string, passengers = 1) {
  // Expiry belongs to the worker; this only covers the worker being down, at most once a minute
  expireStaleBookingsInBackground()
  if (pricingSource() === "ladder") {
    const result = await searchFlightsLadder(from, to, date, passengers)
    if (result) return result
  }

  const { rows } = await db.execute<{
    flightid: number
    flightnumber: string
    departureairportcode: string
    arrivalairportcode: string
    departuredatetime: string
    arrivaldatetime: string
    status: string
    travelmiles: number | null
    airplaneid: number
    airplanetypeid: number
    economyPrice: number | null
    firstClassPrice: number | null
  }>(sql`
    select
      f.flightid, f.flightnumber, f.departureairportcode, f.arrivalairportcode,
      to_char(f.departuredatetime, 'YYYY-MM-DD"T"HH24:MI:SS') as departuredatetime,
      to_char(f.arrivaldatetime, 'YYYY-MM-DD"T"HH24:MI:SS') as arrivaldatetime,
      f.status, f.travelmiles, f.airplaneid, a.airplanetypeid,
      min(p.price) filter (where p.classid in (${idList(ECONOMY_CLASS_IDS)}))::float8 as "economyPrice",
      min(p.price) filter (where p.classid in (${idList(FIRST_CLASS_IDS)}))::float8 as "firstClassPrice"
    from flights f
    join airplanes a on a.airplaneid = f.airplaneid
    left join flightprices p on p.flightid = f.flightid
    where f.departureairportcode = ${from}
      and f.arrivalairportcode = ${to}
      and f.departuredatetime >= ${date}::date
      and f.departuredatetime < ${date}::date + 1
    group by f.flightid, a.airplanetypeid
    order by f.departuredatetime
  `)

  const availability = await availabilityByClass(rows.map((r) => r.flightid))

  return rows.map((flight) => ({
    ...flight,
    economyAvailability: sum(availability.get(flight.flightid), ECONOMY_CLASS_IDS),
    firstClassAvailability: sum(availability.get(flight.flightid), FIRST_CLASS_IDS),
  }))
}

/** Lowest fare and flight count per day for the date strip, in one query. */
export async function datePrices(from: string, to: string, start: string, days: number, classId: number, passengers = 1) {
  if (pricingSource() === "ladder") {
    const result = await datePricesLadder(from, to, start, days, classId, passengers)
    if (result) return result
  }
  const { rows } = await db.execute<{ date: string; price: number | null; flightCount: number }>(sql`
    select
      to_char(f.departuredatetime, 'YYYY-MM-DD') as date,
      min(p.price)::float8 as price,
      count(distinct f.flightid)::int as "flightCount"
    from flights f
    left join flightprices p on p.flightid = f.flightid and p.classid = ${classId}
    where f.departureairportcode = ${from}
      and f.arrivalairportcode = ${to}
      and f.departuredatetime >= ${start}::date
      and f.departuredatetime < ${start}::date + ${days}::int
    group by 1
  `)
  return rows
}

/** Fares of one flight for the fare picker: price and free seats per class, plus mileage. */
export async function fareOptions(flightId: number, classIds: number[], passengers = 1, draftId?: string) {
  if (pricingSource() === "ladder") {
    const result = await fareOptionsLadder(flightId, classIds, passengers, draftId)
    if (result) return result
  }
  const { rows } = await db.execute<{ travelmiles: number | null; classid: number | null; price: number | null; currencycode: string | null }>(sql`
    select f.travelmiles, p.classid, p.price::float8 as price, p.currencycode
    from flights f
    left join flightprices p on p.flightid = f.flightid and p.classid in (${idList(classIds)})
    where f.flightid = ${flightId}
  `)
  if (rows.length === 0) return null

  const availability = (await availabilityByClass([flightId])).get(flightId) ?? {}

  return {
    travelmiles: rows[0].travelmiles,
    fares: rows
      .filter((r) => r.classid !== null)
      .map((r) => ({
        classid: r.classid as number,
        price: r.price as number,
        currencycode: r.currencycode,
        availability: availability[r.classid as number] ?? 0,
      })),
  }
}

// ---------------------------------------------------------------------------
// Ladder read path (PRICING_SOURCE=ladder). Per request: one SQL query for flights and seats
// sold, one Redis round trip for ladders and holds, then the sale-time rule (doc 4.5) in memory.
// Every function returns null when a flight has no ladder yet; callers then use the legacy path.
// ---------------------------------------------------------------------------

interface FlightRow extends Record<string, unknown> {
  flightid: number
  dep_date: string
  sold: Record<string, number> | null
}

/** Seat -> cabin of every seat template. Seat templates are static, so this is cached in-process. */
let seatCabinCache: { at: number; map: Map<number, string> } | null = null
async function seatCabins(): Promise<Map<number, string>> {
  if (seatCabinCache && Date.now() - seatCabinCache.at < 10 * 60_000) return seatCabinCache.map
  const { rows } = await db.execute<{ seatid: number; cabin: string }>(sql`
    select s.seatid, coalesce(tc.cabin_code, legacy_class_cabin(s.classid)) as cabin
    from seats s left join ticketclasses tc on tc.classid = s.classid
  `)
  seatCabinCache = { at: Date.now(), map: new Map(rows.map((r) => [r.seatid, r.cabin])) }
  return seatCabinCache.map
}

const soldJson = sql`(
  select json_object_agg(x.cabin_code, x.n) from (
    select t.cabin_code, count(*)::int as n from tickets t
    where t.flightid = f.flightid and t.status <> 'Cancelled' group by t.cabin_code
  ) x
) as sold`

/** Ladders plus seats taken (sold + held) per cabin for each flight, or null if a ladder is missing. */
async function inventory(rows: FlightRow[], classIds: number[]) {
  const ids = rows.map((r) => r.flightid)
  const wanted = [...new Set(classIds.map((id) => LEGACY_CLASSES[id]?.cabin).filter(Boolean))]
  const [ladders, held, cabins] = await Promise.all([currentLadders(ids, wanted), heldSeatIdsByFlight(ids), seatCabins()])
  if (ids.some((id) => !ladders.has(id))) return null

  const taken = new Map<number, Record<string, number>>()
  for (const r of rows) {
    const byCabin: Record<string, number> = { ...(r.sold ?? {}) }
    for (const seatId of held.get(r.flightid) ?? []) {
      const cabin = cabins.get(seatId)
      if (cabin) byCabin[cabin] = (byCabin[cabin] ?? 0) + 1
    }
    taken.set(r.flightid, byCabin)
  }
  return { ladders, taken }
}

type Inventory = NonNullable<Awaited<ReturnType<typeof inventory>>>

function quoteClass(inv: Inventory, flightId: number, depDate: string, classId: number, passengers: number) {
  const cls = LEGACY_CLASSES[classId]
  const ladder = cls && inv.ladders.get(flightId)?.get(cls.cabin)
  if (!ladder) return null
  const taken = inv.taken.get(flightId)?.[cls.cabin] ?? 0
  const quote = quoteFare(ladder.snapshot, cls.family, taken, passengers, diffDays(todayIct(), depDate))
  return quote && { ...quote, ladderId: ladder.ladderId, cabin: cls.cabin, family: cls.family }
}

function cheapest(inv: Inventory, flightId: number, depDate: string, classIds: number[], passengers: number) {
  let best: number | null = null
  for (const id of classIds) {
    const q = quoteClass(inv, flightId, depDate, id, passengers)
    if (q && (best === null || q.amount < best)) best = q.amount
  }
  return best
}

function freeSeats(inv: Inventory, flightId: number, cabins: string[]) {
  const ladders = inv.ladders.get(flightId)
  const taken = inv.taken.get(flightId) ?? {}
  return cabins.reduce((n, c) => n + Math.max(0, (ladders?.get(c)?.snapshot.capacity ?? 0) - (taken[c] ?? 0)), 0)
}

async function searchFlightsLadder(from: string, to: string, date: string, passengers: number) {
  const { rows } = await db.execute<
    FlightRow & {
      flightnumber: string
      departureairportcode: string
      arrivalairportcode: string
      departuredatetime: string
      arrivaldatetime: string
      status: string
      travelmiles: number | null
      airplaneid: number
      airplanetypeid: number
    }
  >(sql`
    select
      f.flightid, f.flightnumber, f.departureairportcode, f.arrivalairportcode,
      to_char(f.departuredatetime, 'YYYY-MM-DD"T"HH24:MI:SS') as departuredatetime,
      to_char(f.arrivaldatetime, 'YYYY-MM-DD"T"HH24:MI:SS') as arrivaldatetime,
      f.status, f.travelmiles, f.airplaneid, f.airplanetypeid, f.dep_date::text as dep_date, ${soldJson}
    from flights f
    where f.departureairportcode = ${from}
      and f.arrivalairportcode = ${to}
      and f.dep_date = ${date}::date
    order by f.departuredatetime
  `)
  if (rows.length === 0) return []
  const inv = await inventory(rows, [...ECONOMY_CLASS_IDS, ...FIRST_CLASS_IDS])
  if (!inv) return null

  return rows.map(({ sold: _sold, dep_date, ...flight }) => ({
    ...flight,
    economyPrice: cheapest(inv, flight.flightid, dep_date, ECONOMY_CLASS_IDS, passengers),
    firstClassPrice: cheapest(inv, flight.flightid, dep_date, FIRST_CLASS_IDS, passengers),
    economyAvailability: freeSeats(inv, flight.flightid, ["ECO", "PRE"]),
    firstClassAvailability: freeSeats(inv, flight.flightid, ["BUS", "FIR"]),
  }))
}

async function datePricesLadder(from: string, to: string, start: string, days: number, classId: number, passengers: number) {
  const { rows } = await db.execute<FlightRow>(sql`
    select f.flightid, f.dep_date::text as dep_date, ${soldJson}
    from flights f
    where f.departureairportcode = ${from}
      and f.arrivalairportcode = ${to}
      and f.dep_date >= ${start}::date
      and f.dep_date < ${start}::date + ${days}::int
  `)
  if (rows.length === 0) return []
  const inv = await inventory(rows, [classId])
  if (!inv) return null

  const byDate = new Map<string, { date: string; price: number | null; flightCount: number }>()
  for (const r of rows) {
    const day = byDate.get(r.dep_date) ?? { date: r.dep_date, price: null, flightCount: 0 }
    day.flightCount++
    const price = quoteClass(inv, r.flightid, r.dep_date, classId, passengers)?.amount ?? null
    if (price !== null && (day.price === null || price < day.price)) day.price = price
    byDate.set(r.dep_date, day)
  }
  return [...byDate.values()].sort((a, b) => a.date.localeCompare(b.date))
}

async function fareOptionsLadder(flightId: number, classIds: number[], passengers: number, draftId?: string) {
  const { rows } = await db.execute<FlightRow & { travelmiles: number | null }>(sql`
    select f.flightid, f.dep_date::text as dep_date, f.travelmiles, ${soldJson}
    from flights f where f.flightid = ${flightId}
  `)
  if (rows.length === 0) return undefined
  const [inv, availability] = await Promise.all([inventory(rows, classIds), availabilityByClass([flightId])])
  if (!inv) return null

  const quotes = classIds
    .map((classid) => {
      const q = quoteClass(inv, flightId, rows[0].dep_date, classid, passengers)
      return q && { classid, ...q }
    })
    .filter((q): q is NonNullable<typeof q> => q !== null)

  // The price shown is held for 20 minutes for this booking draft
  if (draftId) await saveQuotes(draftId, flightId, quotes)

  return {
    travelmiles: rows[0].travelmiles,
    fares: quotes.map((q) => ({
      classid: q.classid,
      price: q.amount,
      currencycode: "VND",
      bucket: q.bucket,
      availability: availability.get(flightId)?.[q.classid] ?? 0,
    })),
  }
}

/** Current per-passenger price of each class of a flight (used to re-validate an expired quote). */
export async function currentClassPrices(flightId: number, passengers: number) {
  const { rows } = await db.execute<FlightRow>(sql`
    select f.flightid, f.dep_date::text as dep_date, ${soldJson} from flights f where f.flightid = ${flightId}
  `)
  if (rows.length === 0) return []
  const inv = await inventory(rows, Object.keys(LEGACY_CLASSES).map(Number))
  if (!inv) return []
  return Object.keys(LEGACY_CLASSES)
    .map(Number)
    .map((classid) => {
      const q = quoteClass(inv, flightId, rows[0].dep_date, classid, passengers)
      return q && { classid, ...q }
    })
    .filter((q): q is NonNullable<typeof q> => q !== null)
}
