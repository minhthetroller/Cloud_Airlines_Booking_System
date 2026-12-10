import { calendarBuild } from "../jobs/calendar-build"
import { configSync } from "../jobs/config-sync"
import { housekeeping } from "../jobs/housekeeping"
import { timed } from "../log"

export type JobName = "config.sync" | "calendar.build" | "housekeeping"

/** Daily / on-demand jobs behind one entry point. */
export async function jobs(input: { job: JobName }) {
  switch (input.job) {
    case "config.sync":
      return timed(input.job, {}, configSync)
    case "calendar.build":
      return timed(input.job, {}, calendarBuild)
    case "housekeeping":
      return timed(input.job, {}, () => housekeeping())
    default:
      throw new Error(`Unknown job ${(input as { job: string }).job}`)
  }
}
