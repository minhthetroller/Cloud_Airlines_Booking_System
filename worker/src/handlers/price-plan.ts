import { randomUUID } from "crypto"
import { addDays, todayIct } from "@/lib/pricing/dates"
import { env } from "../env"

export interface Shard {
  runId: string
  reason: string
  from: string // inclusive, YYYY-MM-DD
  to: string // exclusive
  today: string // pricing date: days-to-departure is measured from it
}

/**
 * Splits the rolling window [today, today + H] into non-overlapping departure-date ranges.
 * Every flight has exactly one dep_date, so shards never price the same flight and leave no gaps.
 */
export function pricePlan(input: { reason?: string; today?: string; horizonDays?: number; shardDays?: number } = {}): Shard[] {
  const today = input.today ?? todayIct()
  const end = addDays(today, (input.horizonDays ?? env.horizonDays) + 1)
  const size = input.shardDays ?? env.shardDays
  const runId = randomUUID()
  const shards: Shard[] = []
  for (let from = today; from < end; from = addDays(from, size)) {
    const to = addDays(from, size)
    shards.push({ runId, reason: input.reason ?? "full", from, to: to < end ? to : end, today })
  }
  return shards
}
