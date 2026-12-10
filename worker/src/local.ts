import { Cron } from "croner"
import { db, pool } from "./db"
import { priceFull } from "./fanout"
import { jobs } from "./handlers/jobs"
import { configSync } from "./jobs/config-sync"
import { log, timed } from "./log"
import { tick } from "./handlers/tick"
import { redis } from "./redis"

// Local runner: drives the same handlers a deployed setup would. Schedules are ICT.
// protect: true skips a run while the previous run of the same job is still going.
const TZ = "Asia/Ho_Chi_Minh"
const running = new Set<Promise<unknown>>()

function schedule(name: string, pattern: string, fn: () => Promise<unknown>) {
  return new Cron(pattern, { name, timezone: TZ, protect: true, catch: true }, async () => {
    const p = fn().catch(() => {}) // failures are logged by the job; the next run retries
    running.add(p)
    await p
    running.delete(p)
  })
}

async function syncAndMaybeReprice() {
  const { changed } = await timed("config.sync", {}, configSync)
  await jobs({ job: "calendar.build" })
  if (changed) await priceFull("config")
}

async function main() {
  log("worker.start", { pid: process.pid })
  // On start: sync config (reprices when it changed), then one tick so the cache is warm
  await syncAndMaybeReprice()
  await tick()

  const crons = [
    schedule("tick", "* * * * *", tick),
    schedule("calendar.build", "0 1 * * 0", () => jobs({ job: "calendar.build" })),
    schedule("price.full", "30 2 * * *", () => priceFull("daily")),
    schedule("housekeeping", "30 3 * * *", () => jobs({ job: "housekeeping" })),
  ]

  const shutdown = async (signal: string) => {
    log("worker.stopping", { signal, in_flight: running.size })
    crons.forEach((c) => c.stop())
    await Promise.allSettled(running) // let current jobs finish their transactions
    await Promise.allSettled([pool.end(), redis.quit()])
    log("worker.stopped")
    process.exit(0)
  }
  process.on("SIGTERM", () => void shutdown("SIGTERM"))
  process.on("SIGINT", () => void shutdown("SIGINT"))
}

void db
main().catch((err) => {
  log("worker.crashed", { error: err instanceof Error ? err.stack : String(err) })
  process.exit(1)
})
