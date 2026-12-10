# Part 1: Revenue Worker + Fare Ladder Pricing

> Series: **Part 1 (this)** → [Part 2: Rolling flight window](./revenue-worker-part2-rolling-window.md) → [Part 3: AeroDataBox provider module](./revenue-worker-part3-aerodatabox-provider.md)
> Scope: worker foundation (architecture, job runner, data model) and the pricer that computes each flight's fare ladder. Section references like "5.4" or "5A" point to Parts 2 and 3.

## 0. Context
- Today every flight × class has one static price (`flightprices`), written once by a seed script that also creates a fixed 90-day block of flights. Nothing runs on a schedule.
- Goal:
  - Fares rise as seats sell and react to holidays (Tet especially).
  - Flights always exist ~11 months ahead.
  - Both are owned by a **separate worker**, so the Next.js app never depends on it being up.
- The system is live with real bookings. The DB moves from Docker to AWS RDS.

**Core principle (how airlines split it):** the worker *decides* prices offline and writes them to the DB. The web app *applies* them at sale time. The "price jumps when seats sell" effect happens inside the web app on every request, using data the worker already wrote. So if the worker is down, sales continue at the last prices.

---

## 1. Architecture (AWS)

```
                 ALB
                  │
        ┌─────────▼─────────┐            ┌──────────────────────┐
        │ Next.js  (EC2 ASG)│            │ Revenue Worker       │
        │ stateless, N nodes│            │ (own ASG, desired 2) │
        │ search/quote/sell │            │ jobs + scheduler     │
        └───┬──────────┬────┘            └──────────┬───────────┘
            │          │ seat holds                  │ direct endpoint
            │     ElastiCache Redis                  │ (no RDS Proxy)
            │ read ladders,                          │ write flights,
            │ write tickets                          │ ladders; read sales
            └──────────────►  RDS Postgres  ◄────────┘
                              (job queue lives here too)
```
- **No cron inside the Next.js ASG:** every instance would run it N times, and scale-in would kill jobs mid-run. All scheduled work lives in the worker.
- **Worker runs 2 instances, active-active.**
  - Jobs are claimed with `SELECT … FOR UPDATE SKIP LOCKED`, so each job runs exactly once.
  - Recurring jobs are enqueued by whichever instance holds a Postgres advisory lock (leader election), so there is never a double schedule.
  - On scale-in, SIGTERM lets the current job finish. If a job is cut off, it times out and is retried.
- **Contract between the two systems = SQL tables only.** No HTTP calls between them.

### Worker technology: Rust vs Node (pg-boss / graphile-worker)
| | Rust (tokio + sqlx) | Node/TS + pg-boss or graphile-worker |
|---|---|---|
| Queue | Hand-rolled job table with SKIP LOCKED (~150 LOC), or `apalis` with its Postgres backend | Mature library: cron, retries, dead-letter, singleton jobs out of the box |
| Schema sharing | sqlx checks queries at compile time against the same migrations; Drizzle types not shared | Shares the Drizzle schema and helpers with Next.js, so the two can't drift |
| Performance | Best, but not needed: horizon is ~8k flights and ~200k ladder rows per full reprice, minutes in Node | Ample |
| Ops / team | Second language and toolchain; tiny static binary | Same language as the app; one toolchain |

**Recommendation: Node/TS + pg-boss.**
- It has built-in cron and singleton jobs, so the advisory-lock leader is not needed.
- It shares the Drizzle schema with Next.js.
- Pick Rust only if Rust is an explicit team or learning goal. The design below doesn't change either way, because the contract is the SQL schema and the queue is a Postgres table. A later swap is a worker rewrite, not a redesign.

---

## 2. Worker: responsibilities and flow

### Owns
1. **Config sync:** routes, base fares, bucket templates, schedule patterns and holiday overrides are kept in version-controlled YAML. They are synced into DB tables on deploy and from a CLI.
2. **Holiday calendar:** generates Vietnam holidays 2 years ahead (lunar ones such as Tet and Hùng Kings, plus fixed solar ones). Manual rows override generated ones.
3. **Schedule materializer:** turns patterns into actual flights across the rolling window (Part 2).
4. **Pricer:** builds each flight's fare ladder: bucket prices, seat thresholds and advance-purchase fences (section 4).
5. **Housekeeping:**
   - expire unpaid Pending bookings (today this only happens when someone hits the app)
   - assign the specific aircraft at T-3 days
   - mark flights as departed
   - prune old ladder versions
6. **Health:** writes a heartbeat and job metrics, and raises CloudWatch alarms.
7. **Schedule intelligence (seasonal, offline):** pulls market schedule data through a provider adapter and turns it into market statistics. From those it writes a **draft next-season schedule** for a person to review (Part 3). It never feeds the materializer directly.

### Does NOT own
- Seat holds, ticket creation, payments, and deciding which bucket is open at sale time. Those stay in Next.js.

### Schedule (all times ICT, Asia/Ho_Chi_Minh)
| When | Job | Scope |
|---|---|---|
| on deploy / CLI | `config.sync` | YAML → DB; enqueue reprice for anything affected |
| Sunday 01:00 | `calendar.build` | Next 2 years of holidays; on change, reprice affected dates |
| daily 02:00 | `schedule.materialize` | Whole window [today, today+330] |
| daily 02:30 | `price.full` | Every flight in the window |
| every 5 min | `price.incremental` | Flights with tickets created since their last ladder |
| every 1 min | `bookings.expire` | Pending bookings past their expiry |
| daily 03:00 | `tail.assign` | Flights departing in 3 days |
| daily 03:30 | `housekeeping` | Mark departed flights; prune ladder versions older than 30 days |
| CLI / per season | `intel.collect` → `intel.propose` | Market data → `market_stats` → draft season YAML + report |

### Job flow (generic)
```
leader tick → enqueue job (singleton key = job+scope+date)
worker picks job (SKIP LOCKED) → run in DB transaction(s), chunked per flight-day
  success → mark done, metrics
  failure → retry with backoff (max 5) → dead-letter + alarm
```
- Every job is **idempotent**: running it twice gives the same DB state. That property is what makes retries and the catch-up behaviour after downtime safe.

### Pricer flow (per flight × cabin)
```
read inputs: route base fare, bucket template, calendar multipliers,
             seats sold (tickets not Cancelled), cabin capacity, days to departure
→ compute bucket prices (4.2) → apply cap + rounding (4.3)
→ compute seat thresholds with pace + holiday cut (4.4)
→ if result differs from current ladder: insert new version, swap pointer (one txn)
```

---

## 3. Data model

New and changed tables. Money is VND `numeric(14,2)`; dates are local ICT.

**Product / config (synced from YAML)**
| Table | Key columns |
|---|---|
| `cabins` | `cabin_code` PK (ECO, PRE, BUS, FIR), `rank` |
| `fare_families` | `family_code` PK, `cabin_code`, `price_uplift` (e.g. Saver 1.00, Flex 1.30), rules (refund/reissue fees, baggage, mileage — moved from `ticketclasses`) |
| `routes` | `route_id`, `origin`, `dest`, `distance_km`, `holiday_profile` (homebound / leisure / neutral), `is_outbound` (true = flies from a big city toward home or a resort) |
| `route_fares` | (`route_id`, `cabin_code`) PK, `base_fare` |
| `bucket_templates` | (`cabin_code`, `bucket_code`) PK, `rank` (1 = cheapest), `fare_ratio`, `threshold_share` θ, `min_days_out` (advance-purchase fence) |
| `dow_multipliers`, `tod_multipliers` | day of week → m; departure-hour band → m |
| `fare_caps` | `cabin_code`, distance band → `max_fare` (Vietnam domestic economy ceiling) |
| `schedule_patterns` | `pattern_id`, `flight_number`, `route_id`, `dep_time_local`, `block_minutes`, `days_of_week` (bitmask), `effective_from`, `effective_to` (nullable = open-ended), `aircraft_type_id`, `season` |
| `aircraft_types` (existing) | + `fleet_count`, `min_turn_minutes` |
| `demand_events` | `event_id`, `name`, `start_date`, `end_date`, `pre_days`, `post_days`, per-profile `{peak_mult, counter_mult}`, `cheap_cut_n`, `source` (generated / manual), `priority` |

**Inventory / pricing output (written by worker, read by Next.js)**
| Table | Key columns |
|---|---|
| `flights` (existing) | + `pattern_id`, `dep_date` (local), `airplanetypeid`; `airplaneid` becomes nullable until T-3; **unique (`flightnumber`, `dep_date`)** |
| `fare_ladders` | `ladder_id`, `flight_id`, `cabin_code`, `version`, `created_at`, `reason`, `inputs` jsonb (every multiplier used, for audit) |
| `ladder_buckets` | (`ladder_id`, `bucket_code`) PK, `rank`, `threshold_seats` T, `min_days_out` |
| `ladder_prices` | (`ladder_id`, `bucket_code`, `family_code`) PK, `amount` |
| `current_ladders` | (`flight_id`, `cabin_code`) PK → `ladder_id`. Pointer swap = atomic price change |
| `tickets` (existing) | + `cabin_code`, `family_code`, `bucket_code`, `ladder_id` (price audit trail) |
| `schedule_conflicts` | `flight_id`/`pattern_id`, `kind`, `detail`, `resolved_at` |
| queue tables | owned by pg-boss / the job table |

The existing `classid` maps one-to-one during migration: 1→ECO/Saver, 2→ECO/Flex, 3→PRE, 4→BUS, 5→FIR.

---

## 4. Fare buckets and formulas

### 4.1 Bucket ladder (example template, economy)
| bucket | rank | fare_ratio r | threshold_share θ | min_days_out |
|---|---|---|---|---|
| L | 1 | 0.70 | 0.20 | 21 |
| K | 2 | 0.85 | 0.40 | 14 |
| M | 3 | 1.00 | 0.60 | 7 |
| H | 4 | 1.20 | 0.75 | 3 |
| B | 5 | 1.45 | 0.90 | 0 |
| Y | 6 | 1.80 | 1.00 | 0 |

Premium, Business and First use the same model with fewer buckets.

### 4.2 Bucket price
```
date_mult(d, route) = m_dow(d) × m_tod(dep_hour) × m_event(d, route)
raw(k, family)      = base_fare(route, cabin) × r_k × date_mult × uplift(family)
```

**Holiday multiplier `m_event`.** Take the max over all events covering date d, or 1.0 if none. For one event e, on a route with profile p:
```
outbound peak day = start_date − 1          return peak day = end_date + 1
peak_day = (route.is_outbound ? outbound peak : return peak)
w(d)     = max(0, 1 − |d − peak_day| / ramp_days)        (linear ramp to the peak, 0..1)
         ramp_days = pre_days for outbound, post_days for return
m_event  = 1 + (P_p − 1) × w(d)          if d is in the route's own peak window
         = C_p                           if d is in the opposite window (counter-direction)
```
Example parameters for Tet:

| profile | P (peak) | C (counter) |
|---|---|---|
| homebound | 1.60 | 0.85 (planes flying back empty, so discount) |
| leisure | 1.40 | 1.20 (busy both ways) |
| neutral | 1.15 | 1.00 |

### 4.3 Cap, rounding, monotonicity
```
amount = round_half_up(raw, 10_000)
if cabin = ECO: amount = min(amount, fare_caps[distance_band])
```
- Prices must strictly increase with rank. If the cap flattens the top buckets to the same price, merge them and keep the higher threshold.

### 4.4 Seat thresholds (nested booking limits)
```
C   = cabin capacity of the aircraft type (non-blocked seats)
θ'_k = θ_k                                          (base)
```
1. **Holiday cut:** if `m_event ≥ 1.3`, the lowest `cheap_cut_n` buckets get θ = 0 (closed).
2. **Booking pace** (only when 0 < t ≤ 120 days to departure):
   ```
   LF_exp(t) = LF_target × e^(−t/τ)          LF_target = 0.85, τ = 30 days
   LF_act    = seats_sold / C                (tickets not Cancelled, incl. Pending)
   ρ         = clamp(LF_act / max(LF_exp, 0.02), 0.5, 2.0)
   θ'_k      = clamp(θ'_k − β × (ρ − 1), 0, 1)   for all k except top, β = 0.15
   ```
   Selling faster than the curve (ρ > 1) lowers the thresholds, so cheap buckets close earlier. Selling slower keeps them open longer.
3. Enforce that θ never decreases as rank rises; the top bucket's θ = 1.
4. `T_k = round(C × θ'_k)`, stored as `threshold_seats`.

### 4.5 Sale-time rule (runs in Next.js, no worker involved)
```
t = days to departure,  N = passengers in booking,  taken = sold + held seats (Redis)
bucket k OPEN  ⇔  t ≥ min_days_out_k  AND  taken + N ≤ T_k
displayed price (per pax) = ladder_prices[cheapest open k, family]
sales close at departure − 1h
```
- On fare pick, Next.js stores a **quote** (bucket, amount, ladder_id) that is valid for a **fixed 20 minutes**.
- At booking: if the quote is still valid, charge the quoted amount. If it has expired, recompute the price. If the new price differs, ask the customer to re-confirm.

### 4.6 Worked example (normal day)
- Flight: SGN→HAN, Tuesday 14:00, t = 20 days out, economy C = 108, sold 56, N = 2.
- Inputs: base = 1,600,000; m_dow(Tue) = 0.95; m_tod = 1.00; m_event = 1.0.

| bucket | Saver price | base T | pace-adjusted T* | open? |
|---|---|---|---|---|
| L | 1,060,000 | 22 | – | ✗ fence: t 20 < 21 days |
| K | 1,290,000 | 43 | 40 | ✗ 56+2 > 40 |
| **M** | **1,520,000** | 65 | 62 | **✓ 58 ≤ 62 → shown** |
| H | 1,820,000 | 81 | 78 | ✓ |
| B | 2,200,000 | 97 | 94 | ✓ |
| Y | 2,740,000 | 108 | 108 | ✓ |

*Pace adjustment: LF_exp = 0.85·e^(−20/30) = 0.436 and LF_act = 56/108 = 0.519, so ρ = 1.19 and the shift is −0.028 (e.g. θ_M = 0.572, so T = round(61.8) = 62).

- Five more seats sell (taken = 61): 61 + 2 > 62, so M closes and the price shown becomes **1,820,000** instantly, with no worker run.
- The same flight in the Tet outbound peak (m_event = 1.6): L and K are cut. The top buckets reach the ~4,000,000 cap and are merged.

---

---

## 6. Next.js changes (summary)
- Search, date strip and fare picker read `current_ladders` → `ladder_buckets` / `ladder_prices`, apply rule 4.5, and take the passenger count N.
- Quote stored in the booking draft (Redis), with a 20-minute fixed expiry.
- `createBooking` validates the quote and the seat's cabin, and writes the new ticket columns.
- The seat-map cabin switch re-quotes.
- `lib/db/seed.ts` gets a hard guard: it refuses to run if any bookings exist (it TRUNCATEs every table). It becomes dev-only.

Key files: `lib/db/schema.ts`, `lib/server/flights.ts`, `lib/server/bookings.ts`, `lib/redis/booking-draft.ts`, `app/results/page.tsx`, `app/seat-selection/page.tsx`, `lib/db/seed.ts`.

## 7. Migration (live bookings, zero downtime)
1. **Expand:** seed guard; new tables; nullable new columns beside `classid`.
2. **Backfill:**
   - map existing seats and tickets with classid → cabin/family
   - express the seed's routes as YAML patterns
   - build ladder v1 so the cheapest open price equals today's `flightprices` (customers see no jump)
3. **Worker live:**
   - the materializer *adopts* existing flights by (`flightnumber`, `dep_date`) and extends the window to 330 days
   - while the cutover flag is off, the worker also mirrors the lowest open price into `flightprices`
4. **Cutover:** the flag `PRICING_SOURCE=legacy|ladder` switches the Next.js read path. Flipping it back is the rollback.
5. **Contract after soak:** drop `flightprices` and `classid` usage, and make the new columns NOT NULL.

## 8. Verification (Part 1)
**Pricer**
- Example 4.6 reproduces exactly as a unit test.
- The cap is never exceeded.
- Tet: outbound fares > counter-direction before Tet, and the reverse after.
- Prices increase strictly with rank.

**Pricer over the whole window** (`tests/worker.test.ts` → "full window")
- 2 flights/day across [today, today+H] plus one day either side. One `priceFull` prices every flight in the window exactly once (shard boundaries included) and nothing outside it.
- Holidays reach the ladders (`inputs.mEvent > 1`); a flight sold ahead of the curve at t = 10 gets ρ > 1; t > 120 keeps ρ = 1.
- A re-run skips everything. A run with `today + 1` rewrites no existing ladder with t > 121.
- This checks correctness at full range. Performance is measured by the bench below, not by vitest.

**Sale-time**
- Booking seats crosses T and the shown price steps up immediately.
- The 20-minute quote is honoured, and the expired-quote re-confirm path works.

**Resilience**
- Stop the worker ASG → search, booking and Stripe checkout all work. Ladder-age alarm fires.
- Kill a worker mid-job → retry, no duplicates.
- 2 worker instances → each scheduled job runs once.

**Migration (on a restored RDS snapshot)**
- Booking totals unchanged.
- Cheapest open price = old price.
- Flag flips both ways under load.


## 9. Benchmark (`pnpm bench:reprice`)
Measures the pricer over the full window. It refuses to run if the flights don't cover at least H − 7 days.
```
createdb cabs_bench; DATABASE_URL=…/cabs_bench pnpm db:migrate
DATABASE_URL=… SEED_FORCE=1 pnpm db:seed --sales      # H = WORKER_HORIZON_DAYS (330), pace-curve sales
DATABASE_URL=… pnpm worker:cli config.sync && pnpm worker:cli calendar.build
DATABASE_URL=… pnpm bench:reprice --fresh --roll --dirty 500 --concurrency 1,4,8
```
| scenario | meaning |
|---|---|
| fresh | every ladder deleted first, all written (worst case) |
| steady | nothing changed: read + hash skip |
| roll | pricing date today+1, the realistic nightly `price.full` |
| dirty | N flights marked dirty, drained like the 5-minute tick |

**Baseline** (2026-12-03, local Docker Postgres 15 on an Apple-silicon Mac; 6,620 flights × 4 cabins = 26.4k ladders, 83k sold tickets, 12 shards of 28 days):

| scenario | conc. 1 | conc. 4 | conc. 8 |
|---|---|---|---|
| fresh (26.4k written) | 2.27 s | 0.68 s | 0.52 s |
| steady (0 written) | 0.58 s | 0.22 s | 0.20 s |
| roll (3.0k written) | 0.81 s | 0.28 s | 0.23 s |
| dirty 500 flights, no new sales (0 written) | 26 ms (1 tick) | | |

- The real window is ~26k ladders (one jsonb snapshot per flight × cabin), not the ~200k rows estimated in section 1. A full nightly reprice takes seconds, not minutes.
- RDS adds network latency per query (one query batch per departure date). Re-run the bench against RDS before sizing the worker.
