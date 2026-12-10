import { config } from "dotenv"
import bcrypt from "bcryptjs"
import { sql } from "drizzle-orm"
import { drizzle } from "drizzle-orm/node-postgres"
import { Pool } from "pg"
import { loadRoutesConfig } from "../../worker/src/config/load"
import { addDays, isoWeekday, parseDate, todayIct } from "../pricing/dates"
import * as schema from "./schema"

config({ path: ".env.local" })

// pnpm db:seed [--sales]
// Flights cover the worker's whole rolling window [today, today + H] (ICT), H = WORKER_HORIZON_DAYS
// (default 330, doc Part 2 §5.1), so pricing and the bench see the same window production does.
// SEED_DAYS overrides H for a smaller dev database. --sales adds synthetic confirmed tickets that
// follow the booking-pace curve, so seats sold and the pace adjustment are realistic.
const HORIZON_DAYS = Number(process.env.SEED_DAYS ?? process.env.WORKER_HORIZON_DAYS ?? 330)
const WITH_SALES = process.argv.includes("--sales")

const AIRPORTS = [
  { airportcode: "HAN", airportname: "Noi Bai International Airport", city: "Hanoi", country: "Vietnam" },
  { airportcode: "SGN", airportname: "Tan Son Nhat International Airport", city: "Ho Chi Minh City", country: "Vietnam" },
  { airportcode: "DAD", airportname: "Da Nang International Airport", city: "Da Nang", country: "Vietnam" },
  { airportcode: "CXR", airportname: "Cam Ranh International Airport", city: "Nha Trang", country: "Vietnam" },
  { airportcode: "PQC", airportname: "Phu Quoc International Airport", city: "Phu Quoc", country: "Vietnam" },
  { airportcode: "HPH", airportname: "Cat Bi International Airport", city: "Hai Phong", country: "Vietnam" },
  { airportcode: "HUI", airportname: "Phu Bai International Airport", city: "Hue", country: "Vietnam" },
  { airportcode: "DLI", airportname: "Lien Khuong Airport", city: "Da Lat", country: "Vietnam" },
]

const TICKET_CLASSES = [
  {
    classid: 1,
    classname: "Economy Saver",
    description: "Lowest fare with basic services",
    cabintype: "Economy",
    bookingcodeinfo: "A, E, P",
    seatselectioninfo: "Standard seat selection",
    checkedbagageinfo: "1 piece, 23kg",
    mileagemultiplier: 0.5,
    upgraderules: "Not permitted",
    reissuefeedefaultamount: 860000,
    refundfeedefaultamount: 860000,
  },
  {
    classid: 2,
    classname: "Economy Flex",
    description: "Flexible economy fare",
    cabintype: "Economy",
    bookingcodeinfo: "M, S, H, K, L",
    seatselectioninfo: "Free seat selection",
    checkedbagageinfo: "1 piece, 23kg",
    mileagemultiplier: 1,
    upgraderules: "Permitted with miles",
    reissuefeedefaultamount: 360000,
    refundfeedefaultamount: 500000,
  },
  {
    classid: 3,
    classname: "Premium Economy",
    description: "Extra legroom and priority services",
    cabintype: "Premium Economy",
    bookingcodeinfo: "W, Z, U",
    seatselectioninfo: "Free seat selection",
    checkedbagageinfo: "2 pieces, 23kg each",
    mileagemultiplier: 1.25,
    upgraderules: "Permitted with miles",
    reissuefeedefaultamount: 360000,
    refundfeedefaultamount: 360000,
  },
  {
    classid: 4,
    classname: "Business",
    description: "Business cabin with lounge access",
    cabintype: "Business",
    bookingcodeinfo: "J, C, D",
    seatselectioninfo: "Free seat selection",
    checkedbagageinfo: "2 pieces, 32kg each",
    mileagemultiplier: 1.5,
    upgraderules: "Permitted with miles",
    reissuefeedefaultamount: 0,
    refundfeedefaultamount: 360000,
  },
  {
    classid: 5,
    classname: "First Class",
    description: "Top cabin with full flexibility",
    cabintype: "First",
    bookingcodeinfo: "F, A",
    seatselectioninfo: "Free seat selection",
    checkedbagageinfo: "3 pieces, 32kg each",
    mileagemultiplier: 2,
    upgraderules: "Not applicable",
    reissuefeedefaultamount: 0,
    refundfeedefaultamount: 0,
  },
]

// Rows 1-29, seats A-F. The seat map greys out rows 3 and 13, so they are stored as blocked.
function classForRow(row: number): number {
  if (row <= 2) return 5
  if (row <= 6) return 4
  if (row <= 10) return 3
  if (row <= 18) return 2
  return 1
}

// Schedule only: [from, to, departure times, block minutes]. Flight numbers come from the order.
// Base fares and distances come from config/revenue/routes.yaml (the worker's source of truth).
// Part 2's schedule patterns + materializer will replace this table.
const SCHEDULE: Array<[string, string, string[], number]> = [
  ["HAN", "SGN", ["06:00", "12:30", "19:15"], 130],
  ["SGN", "HAN", ["08:45", "15:00", "21:30"], 130],
  ["HAN", "DAD", ["07:10", "16:40"], 80],
  ["DAD", "HAN", ["09:20", "18:50"], 80],
  ["SGN", "DAD", ["06:30", "14:20"], 85],
  ["DAD", "SGN", ["08:40", "16:30"], 85],
  ["SGN", "PQC", ["10:15"], 60],
  ["PQC", "SGN", ["12:20"], 60],
  ["HAN", "CXR", ["11:05"], 110],
  ["CXR", "HAN", ["13:55"], 110],
  ["HAN", "PQC", ["09:30"], 130],
  ["PQC", "HAN", ["12:40"], 130],
]

const KM_PER_MILE = 1.609344

/** Joins the schedule with routes.yaml; a scheduled route missing from the YAML is an error. */
function loadRoutes() {
  const yaml = loadRoutesConfig().routes
  return SCHEDULE.map(([from, to, times, minutes]) => {
    const r = yaml.find((x) => x.origin === from && x.dest === to)
    if (!r) throw new Error(`Route ${from}-${to} is scheduled but missing from config/revenue/routes.yaml`)
    return { from, to, times, minutes, miles: Math.round(r.distance_km / KM_PER_MILE), base: r.eco }
  })
}

// Legacy class -> revenue model cabin and fare family
const LEGACY_CLASS_MAP: Record<number, { cabin: string; family: string }> = {
  1: { cabin: "ECO", family: "SAVER" },
  2: { cabin: "ECO", family: "FLEX" },
  3: { cabin: "PRE", family: "PRE" },
  4: { cabin: "BUS", family: "BUS" },
  5: { cabin: "FIR", family: "FIR" },
}

const CLASS_PRICE_FACTOR: Record<number, number> = { 1: 1, 2: 1.3, 3: 1.8, 4: 3, 5: 4.5 }

/** Local (ICT) timestamp `YYYY-MM-DD HH:MM:00` for a date + time + offset, independent of the host time zone. */
function localTimestamp(day: string, time: string, addMinutes = 0): string {
  const [h, m] = time.split(":").map(Number)
  return new Date(parseDate(day) + (h * 60 + m + addMinutes) * 60_000).toISOString().slice(0, 16).replace("T", " ") + ":00"
}

async function main() {
  const pool = new Pool({ connectionString: process.env.DATABASE_URL })
  const db = drizzle(pool, { schema })

  // The seed wipes every table. Never let it run against a database with real bookings.
  const { rows: existing } = await db.execute<{ n: number }>(sql`select count(*)::int as n from bookings`)
  if (existing[0].n > 0 && process.env.SEED_FORCE !== "1") {
    console.error(`Refusing to seed: ${existing[0].n} bookings exist. This seed TRUNCATEs every table (dev only).`)
    console.error("Set SEED_FORCE=1 to wipe a local dev database anyway.")
    process.exit(1)
  }

  await db.execute(sql`
    truncate table payments, tickets, passengers, bookings, sessions, users, customers,
      pricing_dirty, current_ladders, fare_ladders,
      flightprices, flights, seats, airplanes, airplanetypes, ticketclasses, airports
    restart identity cascade
  `)

  await db.insert(schema.airports).values(AIRPORTS)
  await db
    .insert(schema.ticketclasses)
    .values(
      TICKET_CLASSES.map((c) => ({
        ...c,
        reissuefeedefaultcurr: "VND",
        refundfeedefaultcurr: "VND",
        cabin_code: LEGACY_CLASS_MAP[c.classid].cabin,
        family_code: LEGACY_CLASS_MAP[c.classid].family,
      })),
    )

  const seatRows: Array<{ seatnumber: string; classid: number; seattype: string }> = []
  for (let row = 1; row <= 29; row++) {
    for (const letter of ["A", "B", "C", "D", "E", "F"]) {
      const blocked = row === 3 || row === 13
      const seattype = blocked ? "blocked" : letter === "A" || letter === "F" ? "window" : letter === "C" || letter === "D" ? "aisle" : "middle"
      seatRows.push({ seatnumber: `${row}${letter}`, classid: classForRow(row), seattype })
    }
  }

  const [type] = await db
    .insert(schema.airplanetypes)
    .values({ modelname: "A321", manufacturer: "Airbus", totalseats: seatRows.length })
    .returning()

  await db.insert(schema.seats).values(seatRows.map((s) => ({ ...s, airplanetypeid: type.airplanetypeid })))

  const planes = await db
    .insert(schema.airplanes)
    .values(
      ["VN-A601", "VN-A602", "VN-A603", "VN-A604"].map((registrationnumber) => ({
        airplanetypeid: type.airplanetypeid,
        registrationnumber,
      })),
    )
    .returning()

  const routes = loadRoutes()
  const today = todayIct()
  const flightRows: Array<typeof schema.flights.$inferInsert> = []
  const basePrices: number[] = []
  // Yesterday (departed history) through today + H inclusive: the same dates pricePlan covers
  for (let offset = -1; offset <= HORIZON_DAYS; offset++) {
    const day = addDays(today, offset)
    const weekend = isoWeekday(day) >= 6
    routes.forEach(({ from, to, times, minutes, miles, base }, routeIndex) => {
      times.forEach((time, timeIndex) => {
        flightRows.push({
          flightnumber: `CA${100 + routeIndex * 10 + timeIndex}`,
          departureairportcode: from,
          arrivalairportcode: to,
          departuredatetime: localTimestamp(day, time),
          arrivaldatetime: localTimestamp(day, time, minutes),
          status: "Scheduled",
          travelmiles: miles,
          airplaneid: planes[(routeIndex + timeIndex) % planes.length].airplaneid,
        })
        basePrices.push(Math.round((base * (weekend ? 1.15 : 1) * (1 + timeIndex * 0.05)) / 10000) * 10000)
      })
    })
  }

  const priceRows: Array<typeof schema.flightprices.$inferInsert> = []
  for (let i = 0; i < flightRows.length; i += 500) {
    const inserted = await db
      .insert(schema.flights)
      .values(flightRows.slice(i, i + 500))
      .returning({ flightid: schema.flights.flightid })
    inserted.forEach((f, j) => {
      for (const classid of [1, 2, 3, 4, 5]) {
        priceRows.push({
          flightid: f.flightid,
          classid,
          price: Math.round((basePrices[i + j] * CLASS_PRICE_FACTOR[classid]) / 10000) * 10000,
          currencycode: "VND",
        })
      }
    })
  }
  for (let i = 0; i < priceRows.length; i += 1000) {
    await db.insert(schema.flightprices).values(priceRows.slice(i, i + 1000))
  }

  const passwordhash = await bcrypt.hash("Password123!", 10)
  const people = [
    { firstname: "Test", lastname: "User", email: "test@example.com", role: "user", identitycardnumber: "001099000001" },
    { firstname: "Admin", lastname: "User", email: "admin@example.com", role: "admin", identitycardnumber: "001099000002" },
  ]
  for (const p of people) {
    const [customer] = await db
      .insert(schema.customers)
      .values({
        firstname: p.firstname,
        lastname: p.lastname,
        email: p.email,
        phonenumber: "0900000000",
        dateofbirth: "1990-01-01",
        gender: "Not specified",
        nationality: "Vietnam",
        identitycardnumber: p.identitycardnumber,
        pronoun: "Mr",
        country: "Vietnam",
        city: "Hanoi",
        addressline: "1 Example Street",
        contactname: `${p.firstname} ${p.lastname}`,
        contactemail: p.email,
        contactphone: "0900000000",
      })
      .returning()
    await db.insert(schema.users).values({
      customerid: customer.customerid,
      username: p.email,
      passwordhash,
      accountstatus: "verified",
      role: p.role,
    })
  }

  const sales = WITH_SALES ? await seedSales(db) : 0

  console.log(
    `Seeded ${AIRPORTS.length} airports, ${seatRows.length} seats, ${flightRows.length} flights ` +
      `(${addDays(today, -1)}..${addDays(today, HORIZON_DAYS)}), ${priceRows.length} prices, ${people.length} users, ${sales} sold tickets`,
  )
  await pool.end()
}

/**
 * Synthetic sales: each future flight gets one confirmed booking whose tickets fill the cabin to
 * the pace curve of doc 4.4 (LF = 0.85·e^(−t/30)) times ±40% noise, on randomly chosen seats.
 * Bookings, passengers and tickets go in one statement (FK checks run at statement end).
 */
async function seedSales(db: ReturnType<typeof drizzle<typeof schema>>): Promise<number> {
  const { rows } = await db.execute<{ n: number }>(sql`
    with target as materialized (
      select f.flightid, f.airplanetypeid,
        least(1.0, 0.85 * exp(-(f.dep_date - (now() at time zone 'Asia/Ho_Chi_Minh')::date) / 30.0) * (0.6 + random() * 0.8)) as lf,
        nextval(pg_get_serial_sequence('bookings', 'bookingid')) as bookingid,
        nextval(pg_get_serial_sequence('passengers', 'passengerid')) as passengerid
      from flights f
      where f.dep_date >= (now() at time zone 'Asia/Ho_Chi_Minh')::date and f.status = 'Scheduled'
    ), picked as (
      select t.flightid, t.bookingid, t.passengerid, s.seatid, s.classid, fp.price,
        row_number() over (partition by t.flightid order by random()) as n,
        count(*) over (partition by t.flightid) as cap, t.lf
      from target t
      join seats s on s.airplanetypeid = t.airplanetypeid and s.seattype <> 'blocked'
      left join flightprices fp on fp.flightid = t.flightid and fp.classid = s.classid
    ), sold as (
      select * from picked where n <= round(lf * cap)
    ), b as (
      insert into bookings (bookingid, bookingstatus, totalprice, bookingreference, userid)
      select bookingid, 'Confirmed', sum(coalesce(price, 0)), upper(lpad(to_hex(bookingid), 6, '0')), (select min(userid) from users)
      from sold group by bookingid
    ), p as (
      insert into passengers (passengerid, customerid, bookingid)
      select distinct passengerid, (select min(customerid) from customers), bookingid from sold
    ), t as (
      insert into tickets (bookingid, flightid, passengerid, seatid, classid, status, ticketprice, ticketnumber)
      select bookingid, flightid, passengerid, seatid, classid, 'Confirmed', coalesce(price, 0),
        'SD' || lpad((row_number() over ())::text, 10, '0')
      from sold
      returning 1
    )
    select count(*)::int as n from t
  `)
  // The tickets trigger marked every sold flight dirty; the first full reprice covers them anyway
  await db.execute(sql`truncate pricing_dirty`)
  return rows[0].n
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
