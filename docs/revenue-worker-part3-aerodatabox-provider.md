# Part 3: AeroDataBox Provider Module (schedule intelligence)

> Series: [Part 1: Worker + ladder pricing](./revenue-worker-part1-ladder-pricing.md) → [Part 2: Rolling window](./revenue-worker-part2-rolling-window.md) → **Part 3 (this)**
> Scope: the provider adapter and AeroDataBox implementation that feed market data into the proposal generator, which drafts new-season schedule patterns for the Part 2 window. Dev default stays the Part 2 timetable source; this module is built and fixture-tested now, run live later.

## 5A. Schedule intelligence (realistic schedules from market data)

**Real-airline equivalent:** network planners buy competitor and market schedule data (OAG, Cirium) and use it to decide routes, frequencies, times and aircraft. The airline then publishes its own schedule. We follow the same pattern: the data *informs* a draft schedule, and a person approves it.

### Flow
```
source (one ScheduleDataProvider interface)
   ├ NOW (dev):  TimetableProvider: Vietnamese airline public timetables (section 5B)
   └ LATER:      API providers: AeroDataBox → (optional) AeroAPI / OAG / Cirium
   │  intel.collect: sampled, rate-limited, budget-capped
   ▼
market_stats (derived numbers only)  ──► pricer: capacity index → suggested demand events
   │  intel.propose
   ▼
schedules/proposals/<season>.yaml + report  →  person reviews (PR)  →  config.sync  →  materializer
```
- **Not on any runtime path.** Provider down, out of budget, or contract lapsed → the job fails and an alarm fires. Booking and the rolling window are unaffected.
- **Timing:** run about 12–13 months before a season starts, using the same season last year as the baseline. The rolling window reaches a season roughly 11 months ahead. Example: winter 2027 starts Oct 31, 2027, and the window reaches it around Dec 5, 2026.

### Provider adapter (vendor-neutral)
- One interface, `ScheduleDataProvider`, with an implementation per vendor:
  - `routeFlights(origin, dest, dateRange)`
  - `airportDepartures(airport, dateRange)`
- Every implementation returns the same normalized `MarketFlight` record: `{carrier, flightNo, origin, dest, schedDep, schedArr, actualOut?, actualIn?, aircraftType?, registration?, seats?}`.
- Implementations, in order:
  1. **`TimetableProvider`, dev, now.** Public timetables, scraped and parsed (5B).
  2. **`AeroDataBoxProvider`, built now, run later.**
     - Fixture-tested from day one, with no live calls in CI.
     - Free Basic key for manual trials (~125 units a month: 2 hubs × `direction=Both` × 12h windows).
     - Paid Starter ($19/mo) once the schedule data feeds production.
     - Its Vietnam data has schedules only, with no actual times.
  3. **`AeroApiProvider` / `OagProvider` / `CiriumProvider`, later.** For actual block times or richer data, after a contract is in place.
- Swapping provider = config change (`INTEL_PROVIDER=timetable|aerodatabox|…`). The generator is untouched.
- **Test fixtures are synthetic:** same response shape, fake values. Real API responses are never committed, because AeroDataBox bans permanent raw copies and caps caching at 7 days.
- **Sampling keeps the volume small:** per route and season, take 2 representative normal weeks plus the holiday periods. Roughly 20–30 routes means a few hundred to a thousand queries per season.
- `max_queries` and `max_spend` caps apply per run.

### `market_stats` table
| column | meaning |
|---|---|
| `route_id`, `season`, `hour_band` | scope |
| `metric` | `block_p50` / `block_p75` / `block_p80`, `daily_departures`, `dep_hour_hist`, `avg_seats_per_dep`, `market_seats` (per date) |
| `value`, `sample_size` | result + confidence |
| `provider`, `license_ref`, `computed_at` | provenance |

**License hygiene:**
- Raw `MarketFlight` records live only in memory or a temp file during the run, then are discarded. Only aggregates are kept.
- Raw data is stored only if a `license_allows_raw` flag is set for that provider.
- Get **derived-data rights** confirmed in writing before production use.
- Never copy competitor flight numbers or exact timings one-for-one.

### Proposal formulas
```
block(route, season, hour)  = ceil_to_5min( P50 of market SCHEDULED block = schedArr − schedDep )
                              (airlines already pad published block; timetables + AeroDataBox give scheduled only)
                              optional later: P75 of actual gate-to-gate when an actual-times provider exists
                              fallback: current YAML value
freq(route)                 = clamp( round(target_share × market_daily_departures), 1, fleet limit )
dep times                   = top-`freq` hour bands of market departure histogram,
                              ≥ min_spacing hours apart on same route
aircraft type               = fleet type with seats closest to avg_seats_per_dep
capacity_index(route, d)    = market_seats(route, d) / median market_seats(route, normal days same season)
                              ≥ 1.2 → suggested demand_events row (source = market; manual rows still win)
```
- The proposal then goes through the same fleet feasibility check as the materializer (5.4). Any infeasible flight appears in the report.
- The report lists each proposed pattern, its diff against the current schedule, and the reason for it (e.g. "P75 block 135 min, n=84").
- For holiday capacity: if the provider has forward schedules, use them. Otherwise use last year's capacity for the same holiday.

---

---

## AeroDataBox specifics (research summary, 2026-12)

**Plans (USD):** Free Basic (400 units/mo, 1 req/s, non-commercial) · Starter $19 (40k units, 5 req/s, 180-day history/future) · Growth $99 (400k units, 10 req/s, 365 days) · Scale $499. Overage only on Mega; otherwise calls are rejected until renewal.

**Unit cost:** airport departures/arrivals board (FIDS) = 2 units; flight by number/date range = 6 units (tier 3); route stats `/airports/iata/{code}/stats/routes/daily` = 6 units; aircraft seats `/aircrafts/{reg}` = 1 unit.

**Main call:** `GET /flights/airports/iata/{CODE}/{fromLocal}/{toLocal}?direction=Both&withLeg=true&withCodeshared=false&withCargo=false&withPrivate=false`. Local times `YYYY-MM-DDTHH:mm`. Window max 12h (Basic/Starter), 24h (Growth), 48h (Scale). Response `departures[]`/`arrivals[]`: `number`, `airline{name,iata}`, `codeshareStatus` (drop `IsCodeshared`), `aircraft{model,reg?}`, `departure|arrival{airport, scheduledTime{local,utc}, terminal}`, `status`.

**Vietnam coverage:** schedules 96%, live status 0% → scheduled times only, no actual times; `status` = Unknown. Block time therefore = market scheduled block.

**Terms:** no permanent copies of raw data; default cache ≤ 7 days; own computed output allowed; commercial use not allowed on Basic; attribution required on free plan; no resale of raw data. Clarify in writing that "flight planning" in its prohibited safety-critical list does not cover passenger schedule planning.

## Module design

```
worker/intel/
  provider.ts        ScheduleDataProvider interface + MarketFlight type
  providers/
    aerodatabox.ts   HTTP client, rate limit, budget meter, normalizer
    timetable.ts     (Part 2) dev source
    fixture.ts       synthetic responses for tests
  collect.ts         fan-out jobs, partial aggregates, resume
  aggregate.ts       merge partials -> market_stats
  propose.ts         market_stats -> draft season YAML + report
```

### Provider interface
```
interface ScheduleDataProvider {
  name: string
  airportFlights(airport, fromLocal, toLocal, opts): AsyncIterable<MarketFlight>   // 12h/24h windows handled by caller
  routeStats?(airport): RouteStat[]
  aircraftSeats?(modelOrReg): number | null
  limits(): { windowHours, reqPerSec, unitsPerMonth, unitCost(endpoint) }
}
```
Provider chosen by `INTEL_PROVIDER=aerodatabox|timetable|fixture`.

### AeroDataBox client responsibilities
1. **Auth:** key from AWS Secrets Manager (env var in dev); sent as `x-api-key`/RapidAPI headers per listing used.
2. **Rate limiter:** token bucket from `limits().reqPerSec`; free plan also respects 1,000 req/hour.
3. **Budget meter:** unit cost counted **before** each call, persisted per month in `intel_budget(month, provider, units_used)`; run stops at `INTEL_MAX_UNITS` (dev default 300). Never relies on the provider rejecting.
4. **Retry:** 429/5xx → exponential backoff with jitter, max 5; 4xx other → fail window, no retry; honour `Retry-After`.
5. **Normalizer:** local↔UTC (Asia/Ho_Chi_Minh), IATA codes, drop codeshares/cargo/private, map `aircraft.model` → our fleet type and seat count (cached lookup table, not raw responses), compute `schedBlock = schedArr − schedDep`; overnight arrivals handled via UTC.
6. **Schema-drift guard:** zod-validate every response; unknown required-field changes fail the window loudly (alarm), never silently produce zeros.

### Collection flow (low-priority queue, concurrency 2)
```
intel.collect(run) ─ plan: hubs × days × windows, skip windows already in intel_partials
   └ fan out intel.fetch(run, airport, window)  [own queue, never blocks pricing/materializer]
        fetch → normalize → compute PARTIAL aggregate:
             flight count, dep-hour histogram, 5-min block-time histogram, avg seats, per-day market seats
        upsert intel_partials(run, airport, window)   ← raw flights discarded here
   └ intel.aggregate(run): merge partials → market_stats (percentiles from histograms)
   └ intel.propose(run): market_stats → config/schedules/<season>.yaml + report
```
- Crash/resume: only missing windows are re-fetched. Raw data never reaches Postgres.
- Hub sampling: SGN + HAN with `direction=Both` cover most of the network; `DAD`, `CXR`, `PQC` etc. added as needed. Sample = 2 normal weeks + holiday weeks (Tet) per season.
- Free-plan budget ≈ 125 units/mo: 28 calls (normal week) + 28 (Tet week) + 6 route-stat calls × 2 hubs ≈ 125 units.

### New tables
| Table | Columns |
|---|---|
| `intel_runs` | run_id, provider, season, status, started_at, finished_at, units_used |
| `intel_partials` | (run_id, airport, window_start) PK, aggregate jsonb, fetched_at |
| `intel_budget` | (month, provider) PK, units_used |
| `market_stats` | see Part 3 section above |

### Infra
- Worker ASG needs outbound internet (NAT gateway). Key in Secrets Manager, IAM role scoped to that secret.
- Longer job timeout for `intel.fetch` (e.g. 5 min); alarm on failed runs and on budget ≥ 80%.

### Going live (checklist)
1. Move to a paid plan (Starter+) before output drives the production schedule (free = non-commercial).
2. Obtain written confirmation of derived-data rights and the "flight planning" clause.
3. Backfill once on Growth (365 days history + future), then drop to Starter for monthly runs.
4. Human reviews each generated YAML via PR; materializer only ever reads reviewed config.

## Verification (Part 3)
- Adapter contract tests use synthetic fixtures with the real response **shape**; no live calls in CI. Real responses are never committed.
- Normalizer: codeshares/cargo/private dropped; UTC conversion across midnight correct; unknown aircraft model → flagged, not guessed.
- Zod guard: a response missing a required field fails the window and raises the alarm.
- Rate limiter never exceeds `reqPerSec`; budget meter stops a run at `INTEL_MAX_UNITS` before the next call.
- Kill `intel.fetch` mid-run → resume fetches only missing windows; `intel_partials` has no duplicates.
- Generator deterministic on fixtures; output YAML contains only CA numbers, our airports and fleet types.
- No raw records persist after a run when `license_allows_raw` = false.
- Provider outage fails only the intel jobs; materializer and pricer unaffected.
- Optional manual smoke test with a free key: one `SGN` 12h window, check unit usage matches the meter.
