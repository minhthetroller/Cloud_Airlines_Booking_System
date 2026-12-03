import { sql } from "drizzle-orm"
import {
  boolean,
  date,
  index,
  integer,
  jsonb,
  numeric,
  pgEnum,
  pgTable,
  primaryKey,
  serial,
  smallint,
  text,
  timestamp,
  uniqueIndex,
  varchar,
} from "drizzle-orm/pg-core"

// Money and mileage values are read as JS numbers, matching what the UI already expects
const money = (name: string) => numeric(name, { precision: 14, scale: 2, mode: "number" })
const timestamptz = (name: string) => timestamp(name, { withTimezone: true, mode: "date" })
// Flight times are airport-local wall clock values, as the UI has always treated them
const localtime = (name: string) => timestamp(name, { withTimezone: false, mode: "string" })

export const bookingStatus = pgEnum("booking_status", ["Pending", "Confirmed", "Cancelled", "Expired"])
export const paymentStatus = pgEnum("payment_status", ["Pending", "Completed", "Cancelled", "Expired"])
export const ticketStatus = pgEnum("ticket_status", ["Pending", "Confirmed", "Cancelled"])
export const passengerType = pgEnum("passenger_type", ["Adult", "Child", "Infant"])

export const airports = pgTable("airports", {
  airportcode: varchar("airportcode", { length: 3 }).primaryKey(),
  airportname: text("airportname").notNull(),
  city: text("city").notNull(),
  country: text("country").notNull(),
})

export const airplanetypes = pgTable("airplanetypes", {
  airplanetypeid: serial("airplanetypeid").primaryKey(),
  modelname: text("modelname").notNull(),
  manufacturer: text("manufacturer").notNull(),
  totalseats: integer("totalseats").notNull(),
})

export const airplanes = pgTable("airplanes", {
  airplaneid: serial("airplaneid").primaryKey(),
  airplanetypeid: integer("airplanetypeid")
    .notNull()
    .references(() => airplanetypes.airplanetypeid),
  registrationnumber: text("registrationnumber"),
})

export const ticketclasses = pgTable("ticketclasses", {
  classid: integer("classid").primaryKey(),
  classname: text("classname").notNull(),
  description: text("description"),
  cabintype: text("cabintype"),
  bookingcodeinfo: text("bookingcodeinfo"),
  seatselectioninfo: text("seatselectioninfo"),
  checkedbagageinfo: text("checkedbagageinfo"),
  mileagemultiplier: numeric("mileagemultiplier", { precision: 5, scale: 2, mode: "number" }).notNull().default(1),
  upgraderules: text("upgraderules"),
  reissuefeedefaultamount: money("reissuefeedefaultamount"),
  reissuefeedefaultcurr: varchar("reissuefeedefaultcurr", { length: 3 }),
  refundfeedefaultamount: money("refundfeedefaultamount"),
  refundfeedefaultcurr: varchar("refundfeedefaultcurr", { length: 3 }),
  // Legacy class -> revenue model mapping (1 ECO/SAVER, 2 ECO/FLEX, 3 PRE/STD, 4 BUS/STD, 5 FIR/STD)
  cabin_code: varchar("cabin_code", { length: 3 }),
  family_code: varchar("family_code", { length: 8 }),
})

// Seat template per aircraft type. Whether a seat is taken on a flight is derived from tickets.
export const seats = pgTable(
  "seats",
  {
    seatid: serial("seatid").primaryKey(),
    airplanetypeid: integer("airplanetypeid")
      .notNull()
      .references(() => airplanetypes.airplanetypeid),
    seatnumber: varchar("seatnumber", { length: 4 }).notNull(),
    classid: integer("classid")
      .notNull()
      .references(() => ticketclasses.classid),
    seattype: text("seattype").notNull().default("standard"),
  },
  (t) => [
    uniqueIndex("seats_type_number_uq").on(t.airplanetypeid, t.seatnumber),
    index("seats_type_class_idx").on(t.airplanetypeid, t.classid),
  ],
)

export const flights = pgTable(
  "flights",
  {
    flightid: serial("flightid").primaryKey(),
    flightnumber: varchar("flightnumber", { length: 10 }).notNull(),
    departureairportcode: varchar("departureairportcode", { length: 3 })
      .notNull()
      .references(() => airports.airportcode),
    arrivalairportcode: varchar("arrivalairportcode", { length: 3 })
      .notNull()
      .references(() => airports.airportcode),
    departuredatetime: localtime("departuredatetime").notNull(),
    arrivaldatetime: localtime("arrivaldatetime").notNull(),
    status: text("status").notNull().default("Scheduled"),
    travelmiles: integer("travelmiles"),
    airplaneid: integer("airplaneid")
      .notNull()
      .references(() => airplanes.airplaneid),
    // Local (ICT) departure date and aircraft type, the keys the revenue worker works with
    dep_date: date("dep_date", { mode: "string" }),
    airplanetypeid: integer("airplanetypeid").references(() => airplanetypes.airplanetypeid),
  },
  (t) => [
    index("flights_route_departure_idx").on(t.departureairportcode, t.arrivalairportcode, t.departuredatetime),
    uniqueIndex("flights_number_date_uq").on(t.flightnumber, t.dep_date),
    index("flights_dep_date_idx").on(t.dep_date),
  ],
)

export const flightprices = pgTable(
  "flightprices",
  {
    flightpriceid: serial("flightpriceid").primaryKey(),
    flightid: integer("flightid")
      .notNull()
      .references(() => flights.flightid, { onDelete: "cascade" }),
    classid: integer("classid")
      .notNull()
      .references(() => ticketclasses.classid),
    price: money("price").notNull(),
    currencycode: varchar("currencycode", { length: 3 }).notNull().default("VND"),
  },
  (t) => [uniqueIndex("flightprices_flight_class_uq").on(t.flightid, t.classid)],
)

export const customers = pgTable(
  "customers",
  {
    customerid: serial("customerid").primaryKey(),
    firstname: text("firstname").notNull(),
    lastname: text("lastname").notNull(),
    email: text("email"),
    phonenumber: text("phonenumber"),
    dateofbirth: date("dateofbirth", { mode: "string" }),
    gender: text("gender"),
    nationality: text("nationality"),
    passportnumber: text("passportnumber"),
    passportexpiry: date("passportexpiry", { mode: "string" }),
    identitycardnumber: text("identitycardnumber"),
    pronoun: text("pronoun"),
    country: text("country"),
    city: text("city"),
    addressline: text("addressline"),
    contactname: text("contactname"),
    contactemail: text("contactemail"),
    contactphone: text("contactphone"),
  },
  (t) => [
    uniqueIndex("customers_identitycard_uq")
      .on(t.identitycardnumber)
      .where(sql`${t.identitycardnumber} is not null and ${t.identitycardnumber} <> ''`),
    index("customers_passport_idx").on(t.passportnumber),
    index("customers_email_idx").on(t.email),
  ],
)

export const users = pgTable(
  "users",
  {
    userid: serial("userid").primaryKey(),
    customerid: integer("customerid")
      .notNull()
      .references(() => customers.customerid),
    username: text("username").notNull(),
    passwordhash: text("passwordhash").notNull().default(""),
    pointsavailable: integer("pointsavailable").notNull().default(0),
    accountstatus: text("accountstatus").notNull().default("unverified"),
    role: text("role").notNull().default("user"),
    dateregistered: timestamptz("dateregistered").notNull().defaultNow(),
    verification_token: text("verification_token"),
    reset_token: text("reset_token"),
    reset_expires: timestamptz("reset_expires"),
  },
  (t) => [uniqueIndex("users_username_uq").on(t.username)],
)

export const sessions = pgTable(
  "sessions",
  {
    sessionid: serial("sessionid").primaryKey(),
    userid: integer("userid")
      .notNull()
      .references(() => users.userid, { onDelete: "cascade" }),
    token: text("token").notNull(),
    expires: timestamptz("expires").notNull(),
  },
  (t) => [uniqueIndex("sessions_token_uq").on(t.token), index("sessions_user_idx").on(t.userid)],
)

export const bookings = pgTable(
  "bookings",
  {
    bookingid: serial("bookingid").primaryKey(),
    bookingdatetime: timestamptz("bookingdatetime").notNull().defaultNow(),
    bookingstatus: bookingStatus("bookingstatus").notNull().default("Pending"),
    totalprice: money("totalprice").notNull(),
    currencycode: varchar("currencycode", { length: 3 }).notNull().default("VND"),
    bookingreference: varchar("bookingreference", { length: 6 }).notNull(),
    userid: integer("userid").references(() => users.userid),
    // A Pending booking keeps its seats only until this moment
    expiresat: timestamptz("expiresat"),
  },
  (t) => [
    uniqueIndex("bookings_reference_uq").on(t.bookingreference),
    index("bookings_user_datetime_idx").on(t.userid, t.bookingdatetime),
    index("bookings_pending_expiry_idx").on(t.expiresat).where(sql`${t.bookingstatus} = 'Pending'`),
  ],
)

export const passengers = pgTable(
  "passengers",
  {
    passengerid: serial("passengerid").primaryKey(),
    customerid: integer("customerid")
      .notNull()
      .references(() => customers.customerid),
    bookingid: integer("bookingid")
      .notNull()
      .references(() => bookings.bookingid, { onDelete: "cascade" }),
    passengertype: passengerType("passengertype").notNull().default("Adult"),
  },
  (t) => [index("passengers_booking_idx").on(t.bookingid), index("passengers_customer_idx").on(t.customerid)],
)

export const tickets = pgTable(
  "tickets",
  {
    ticketid: serial("ticketid").primaryKey(),
    bookingid: integer("bookingid")
      .notNull()
      .references(() => bookings.bookingid, { onDelete: "cascade" }),
    flightid: integer("flightid")
      .notNull()
      .references(() => flights.flightid),
    passengerid: integer("passengerid")
      .notNull()
      .references(() => passengers.passengerid, { onDelete: "cascade" }),
    seatid: integer("seatid")
      .notNull()
      .references(() => seats.seatid),
    classid: integer("classid")
      .notNull()
      .references(() => ticketclasses.classid),
    status: ticketStatus("status").notNull().default("Pending"),
    ticketprice: money("ticketprice").notNull(),
    ticketnumber: varchar("ticketnumber", { length: 12 }).notNull(),
    // Revenue model columns; cabin_code is filled from classid by a trigger when not given
    cabin_code: varchar("cabin_code", { length: 3 }),
    family_code: varchar("family_code", { length: 8 }),
    bucket_code: varchar("bucket_code", { length: 2 }),
    ladder_id: integer("ladder_id"),
  },
  (t) => [
    index("tickets_flight_cabin_live_idx").on(t.flightid, t.cabin_code).where(sql`${t.status} <> 'Cancelled'`),
    // A seat on a flight belongs to at most one live ticket. This replaces flightseatoccupancy.
    uniqueIndex("tickets_flight_seat_active_uq").on(t.flightid, t.seatid).where(sql`${t.status} <> 'Cancelled'`),
    uniqueIndex("tickets_number_uq").on(t.ticketnumber),
    index("tickets_booking_idx").on(t.bookingid),
    index("tickets_passenger_idx").on(t.passengerid),
  ],
)

export const payments = pgTable(
  "payments",
  {
    paymentid: serial("paymentid").primaryKey(),
    bookingid: integer("bookingid")
      .notNull()
      .references(() => bookings.bookingid, { onDelete: "cascade" }),
    paymentdatetime: timestamptz("paymentdatetime").notNull().defaultNow(),
    amount: money("amount").notNull(),
    currencycode: varchar("currencycode", { length: 3 }).notNull().default("VND"),
    paymentmethod: text("paymentmethod").notNull().default("Credit Card"),
    paymentstatus: paymentStatus("paymentstatus").notNull().default("Pending"),
    transactionid: text("transactionid"),
    stripesessionid: text("stripesessionid"),
  },
  (t) => [
    index("payments_booking_idx").on(t.bookingid, t.paymentdatetime),
    uniqueIndex("payments_transaction_uq").on(t.transactionid),
    uniqueIndex("payments_stripe_session_uq").on(t.stripesessionid),
  ],
)

// ---------------------------------------------------------------------------
// Revenue model: product config (synced from config/revenue/*.yaml)
// ---------------------------------------------------------------------------

const ratio = (name: string) => numeric(name, { precision: 6, scale: 3, mode: "number" })

export const cabins = pgTable("cabins", {
  cabin_code: varchar("cabin_code", { length: 3 }).primaryKey(),
  name: text("name").notNull(),
  rank: smallint("rank").notNull(),
})

export const fareFamilies = pgTable("fare_families", {
  family_code: varchar("family_code", { length: 8 }).primaryKey(),
  cabin_code: varchar("cabin_code", { length: 3 })
    .notNull()
    .references(() => cabins.cabin_code),
  name: text("name").notNull(),
  price_uplift: ratio("price_uplift").notNull(),
  legacy_classid: integer("legacy_classid"),
})

export const routes = pgTable(
  "routes",
  {
    route_id: serial("route_id").primaryKey(),
    origin: varchar("origin", { length: 3 })
      .notNull()
      .references(() => airports.airportcode),
    dest: varchar("dest", { length: 3 })
      .notNull()
      .references(() => airports.airportcode),
    distance_km: integer("distance_km").notNull(),
    holiday_profile: text("holiday_profile").notNull(),
    is_outbound: boolean("is_outbound").notNull(),
  },
  (t) => [uniqueIndex("routes_origin_dest_uq").on(t.origin, t.dest)],
)

export const routeFares = pgTable(
  "route_fares",
  {
    route_id: integer("route_id")
      .notNull()
      .references(() => routes.route_id, { onDelete: "cascade" }),
    cabin_code: varchar("cabin_code", { length: 3 })
      .notNull()
      .references(() => cabins.cabin_code),
    base_fare: money("base_fare").notNull(),
  },
  (t) => [primaryKey({ columns: [t.route_id, t.cabin_code] })],
)

export const bucketTemplates = pgTable(
  "bucket_templates",
  {
    cabin_code: varchar("cabin_code", { length: 3 })
      .notNull()
      .references(() => cabins.cabin_code),
    bucket_code: varchar("bucket_code", { length: 2 }).notNull(),
    rank: smallint("rank").notNull(),
    fare_ratio: ratio("fare_ratio").notNull(),
    threshold_share: ratio("threshold_share").notNull(),
    min_days_out: smallint("min_days_out").notNull(),
  },
  (t) => [primaryKey({ columns: [t.cabin_code, t.bucket_code] })],
)

// ISO day of week, 1 = Monday ... 7 = Sunday
export const dowMultipliers = pgTable("dow_multipliers", {
  dow: smallint("dow").primaryKey(),
  multiplier: ratio("multiplier").notNull(),
})

// Departure hour band [start_hour, end_hour)
export const todMultipliers = pgTable("tod_multipliers", {
  start_hour: smallint("start_hour").primaryKey(),
  end_hour: smallint("end_hour").notNull(),
  multiplier: ratio("multiplier").notNull(),
})

export const fareCaps = pgTable(
  "fare_caps",
  {
    cabin_code: varchar("cabin_code", { length: 3 })
      .notNull()
      .references(() => cabins.cabin_code),
    min_km: integer("min_km").notNull(),
    max_km: integer("max_km"),
    max_fare: money("max_fare").notNull(),
  },
  (t) => [primaryKey({ columns: [t.cabin_code, t.min_km] })],
)

export const pricingParams = pgTable("pricing_params", {
  key: text("key").primaryKey(),
  value: numeric("value", { precision: 12, scale: 4, mode: "number" }).notNull(),
})

// Holidays and other demand events. Generated rows come from calendar.build; manual rows
// (config/revenue) override a generated row with the same event_key.
export const demandEvents = pgTable(
  "demand_events",
  {
    event_id: serial("event_id").primaryKey(),
    event_key: text("event_key").notNull(),
    name: text("name").notNull(),
    start_date: date("start_date", { mode: "string" }).notNull(),
    end_date: date("end_date", { mode: "string" }).notNull(),
    pre_days: smallint("pre_days").notNull(),
    post_days: smallint("post_days").notNull(),
    // { homebound: { peak, counter }, leisure: {...}, neutral: {...} }
    profile_mults: jsonb("profile_mults").notNull(),
    cheap_cut_n: smallint("cheap_cut_n").notNull().default(0),
    source: text("source").notNull(),
    priority: smallint("priority").notNull().default(0),
  },
  (t) => [uniqueIndex("demand_events_key_uq").on(t.event_key), index("demand_events_dates_idx").on(t.start_date, t.end_date)],
)

// ---------------------------------------------------------------------------
// Revenue model: pricing output (written by the worker, read by Next.js)
// ---------------------------------------------------------------------------

// Append-only and immutable: the source of truth for every price ever offered
export const fareLadders = pgTable(
  "fare_ladders",
  {
    ladder_id: serial("ladder_id").primaryKey(),
    flight_id: integer("flight_id")
      .notNull()
      .references(() => flights.flightid, { onDelete: "cascade" }),
    cabin_code: varchar("cabin_code", { length: 3 }).notNull(),
    version: integer("version").notNull(),
    created_at: timestamptz("created_at").notNull().defaultNow(),
    reason: text("reason").notNull(),
    content_hash: text("content_hash").notNull(),
    snapshot: jsonb("snapshot").notNull(),
    inputs: jsonb("inputs").notNull(),
  },
  (t) => [
    uniqueIndex("fare_ladders_flight_cabin_version_uq").on(t.flight_id, t.cabin_code, t.version),
    index("fare_ladders_created_idx").on(t.created_at),
  ],
)

// Pointer to the live ladder of each flight x cabin. Swapping it is the price change.
export const currentLadders = pgTable(
  "current_ladders",
  {
    flight_id: integer("flight_id")
      .notNull()
      .references(() => flights.flightid, { onDelete: "cascade" }),
    cabin_code: varchar("cabin_code", { length: 3 }).notNull(),
    ladder_id: integer("ladder_id")
      .notNull()
      .references(() => fareLadders.ladder_id),
    version: integer("version").notNull(),
    content_hash: text("content_hash").notNull(),
    computed_at: timestamptz("computed_at").notNull(),
    // False until the worker has pushed this ladder to the Redis cache
    cache_synced: boolean("cache_synced").notNull().default(false),
  },
  (t) => [
    primaryKey({ columns: [t.flight_id, t.cabin_code] }),
    index("current_ladders_unsynced_idx").on(t.flight_id).where(sql`not ${t.cache_synced}`),
  ],
)

// Flights whose sales changed since they were last priced (filled by a trigger on tickets)
export const pricingDirty = pgTable("pricing_dirty", {
  flight_id: integer("flight_id").primaryKey(),
  marked_at: timestamptz("marked_at").notNull().defaultNow(),
})
