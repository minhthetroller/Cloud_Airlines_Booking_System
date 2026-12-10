# Part 2: Rolling Flight Window (materializer + dev schedule data)

> Series: [Part 1: Worker + ladder pricing](./revenue-worker-part1-ladder-pricing.md) → **Part 2 (this)** → [Part 3: AeroDataBox provider module](./revenue-worker-part3-aerodatabox-provider.md)
> Scope: the worker feature that keeps flights existing ~330 days ahead, driven by schedule patterns. For dev/test the patterns come from hand-written YAML or from scraped Vietjet timetables (5B). Context, architecture and data model are in Part 1.

## 5. Rolling schedule: how new flights get added

### 5.1 Window rule (state-based, not "add one day")
Every night the materializer computes the **desired set** and diffs it against what exists:
```
H        = 330 days (config)
W        = [today_ICT, today_ICT + H]
Desired  = { (pattern p, date d) : d ∈ W, p.effective_from ≤ d ≤ p.effective_to,
                                   weekday(d) ∈ p.days_of_week }
Existing = flights with pattern_id NOT NULL and dep_date ∈ W

Desired − Existing          → CREATE flight + initial ladder (same transaction)
Desired ∩ Existing, changed → UPDATE if flight has no tickets, else schedule_conflict
Existing − Desired          → CANCEL if no tickets, else schedule_conflict
```
- **Steady state:** each night, exactly one new date enters the window (today + H), so ~25 flights are added (one per daily pattern). That is the "rolling" behaviour airlines use: most sell 330–360 days out, rolling forward daily.
- **Self-healing:** if the worker was down for 4 nights, the next run finds 4 missing dates and creates all of them. Nothing is tracked as "last run".
- **Idempotent:** the unique key (`flightnumber`, `dep_date`) means a crash or retry never creates duplicates. Work is chunked to one transaction per date.

### 5.2 Timeline
```
Dec 1   window Dec 1 → Oct 27 (next year)   flights exist for all of it
Dec 2   02:00 job: window Dec 2 → Oct 28    creates Oct 28 flights + ladders
                                             Dec 1 flights roll out → housekeeping marks departed
Dec 3   ...                                  creates Oct 29
```

### 5.3 What makes new flights appear beyond simple repetition
| Case | Mechanism |
|---|---|
| New route or frequency | Add a pattern in YAML → sync. Next run creates it for every date in the window |
| Extra Tet flights | Pattern with `effective_from/to` around Tet only |
| Seasonal change (IATA summer/winter) | Patterns tagged with season and an effective range. Next season's patterns must be loaded **before** the window reaches them. Alarm if the actual horizon falls below H − 30 days |
| Pattern retired | Set `effective_to`. Future flights without tickets are cancelled; ones with tickets become conflicts |

### 5.4 Fleet feasibility
- Flights are created against an **aircraft type**. For every minute of the day, the number of that type's aircraft that are airborne or turning around (min turn time) must be ≤ `fleet_count`.
- If a flight would break that, it is skipped and recorded as a conflict with an alarm.
- The specific aircraft (tail number) is assigned at T-3 by `tail.assign`. The seat map and capacity come from the type, so the flight is sellable before then.

### 5.5 New-flight ladder
- A flight created at t ≈ 330 has no sales history, so pace is skipped (ρ = 1). Its first ladder uses the base formula plus calendar multipliers.
- Daily `price.full` then keeps it current as t shrinks and events change.

---

---

## 5B. Dev data source: timetable scraper → schedule YAML

**Purpose:** generate realistic dev schedule YAML automatically from Vietnamese airlines' public timetables, so nobody types it by hand. It is just another `ScheduleDataProvider` feeding the same aggregation → proposal → YAML pipeline that the API providers will use later.

### Sources (plugins)
| Plugin | Source | Access | Data |
|---|---|---|---|
| `vietjet-daily-pdf` | Vietjet daily domestic schedule PDFs: `vietjetair.com/cdn/0-document/lbcc/{MMYYYY}/lbcc-dom-{DD}{mon}.pdf` | **Automatic download.** robots.txt allows all crawling. | Flight number, origin/destination, scheduled times, **aircraft registration** |
| `local-file` | Any timetable PDF, CSV or saved HTML dropped by hand into `data/timetables/inbox/` | **Manual only.** Used for Vietnam Airlines, whose terms (section 4) forbid automated extraction for commercial purposes, and for Bamboo. | Per-source column map |

- Vietnam Airlines' timetable page loads its data with JavaScript. A headless-browser fetcher would break its terms, so none is built.

### Flow (CLI only, never scheduled in production)
```
pnpm intel:scrape  --source vietjet-daily-pdf --from 2026-11-01 --days 7
   fetch (polite) → data/timetables/cache/  (gitignored, auto-deleted after 7 days)
   parse PDF → rows by y-position, columns by header x-position (column map per source)
   normalize → MarketFlight[] (VN local time → UTC, IATA codes, drop codeshare and charter rows)
pnpm intel:propose --season W26 --share 0.3
   aggregate → market_stats (dev DB)
   generate  → config/schedules/W26.yaml (CA flight numbers, our airports and fleet only)
             + config/schedules/W26.report.md (why each pattern was chosen)
pnpm worker:cli config.sync → materializer as normal
```

### Rules
- **Polite fetching:**
  - 1 request per 3–5 s, at most 31 files per run.
  - Generic user-agent (`cabs-dev-timetable-bot`), with no personal data in it.
  - Conditional GET, so unchanged files aren't downloaded again.
  - Stop the run on 403/429.
  - Respect robots.txt, checked at each run start.
- **Raw data stays out of git:** raw PDFs and parsed rows live in gitignored cache only. Committed outputs are the generated YAML (our own schedule, CA numbers) and the report, which holds aggregates only.
- **No copying:** never reuse competitor flight numbers, branding or exact one-for-one timings. The generator outputs our own patterns derived from market statistics.
- **Dev only:** controlled by the `INTEL_SOURCES` env var. Production config disables timetable sources. Before generated YAML drives the **live** production schedule, either review and own it by hand, or regenerate it from a licensed API provider (paid AeroDataBox).

### Extra output: aircraft rotations
- The Vietjet PDFs include aircraft registrations, so the parser can rebuild each aircraft's daily chain (e.g. SGN→HAN→DAD→SGN) and real turnaround times.
- The generator uses these to propose `rotation_id` groups and a realistic `min_turn_minutes` (P10 of observed turns). That closes the "count-only fleet check" gap noted in 5.4, as a planned follow-up.

### Parser robustness
- Each source carries a versioned column map.
- A run fails loudly (it never writes YAML) when:
  - an expected header is missing
  - the share of rows that fail to parse exceeds 2%
  - the row count drops more than 50% compared with the previous run
- The column map is written after inspecting one real sample file. Tests use **synthetic** PDFs generated in the test suite, never committed airline documents.

---

---

## Verification (Part 2)
**Materializer**
- Two runs leave identical rows.
- Simulated date +1 → exactly one new date is created.
- Simulated 4-day outage → 4 dates backfilled.
- A flight with tickets is never mutated.
- Every new flight has a ladder (initial ladder comes from the Part 1 pricer).

**Timetable scraper (dev)**
- The parser reads a synthetic PDF and returns the expected `MarketFlight` rows. A missing header, or more than 2% failed rows, aborts the run.
- The fetcher sends at most 1 request every 3 s, stops on 429, and skips files that haven't changed.
- `intel:propose` is deterministic: the same cache gives byte-identical YAML. The YAML contains only CA flight numbers, our airports and our fleet types.
- After `config.sync` + `materialize`, the dev DB holds a realistic 330-day schedule, and the fleet check passes.
