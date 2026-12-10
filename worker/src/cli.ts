import { todayIct } from "@/lib/pricing/dates"
import { pool } from "./db"
import { priceFull } from "./fanout"
import { jobs, type JobName } from "./handlers/jobs"
import { pricePlan } from "./handlers/price-plan"
import { priceShard } from "./handlers/price-shard"
import { tick } from "./handlers/tick"
import { redis } from "./redis"

// pnpm worker:cli <command> [--json '{...}']
//   tick | price.full | price.plan | price.shard --json '{"from":"2026-12-02","to":"2026-12-30"}'
//   config.sync | calendar.build | housekeeping
const [command, flag, raw] = process.argv.slice(2)
const input = flag === "--json" && raw ? JSON.parse(raw) : {}

async function run(): Promise<unknown> {
  switch (command) {
    case "tick":
      return tick()
    case "price.full":
      return priceFull(input.reason ?? "cli", undefined, { today: input.today })
    case "price.plan":
      return pricePlan(input)
    case "price.shard":
      return priceShard({ runId: "cli", reason: "cli", today: todayIct(), ...input })
    case "config.sync":
    case "calendar.build":
    case "housekeeping":
      return jobs({ job: command as JobName })
    default:
      throw new Error(`Unknown command "${command}"`)
  }
}

run()
  .then((r) => console.log(JSON.stringify(r, null, 2)))
  .catch((err) => {
    console.error(err)
    process.exitCode = 1
  })
  .finally(() => Promise.allSettled([pool.end(), redis.quit()]))
