import type { LadderBucket, LadderSnapshot } from "./types"

/**
 * Sale-time rule (doc 4.5), evaluated by Next.js on every request with live counts:
 *   bucket k is OPEN  <=>  daysOut >= minDaysOut_k  AND  taken + N <= threshold_k
 * Returns the cheapest open bucket, or null when the cabin cannot take N more passengers.
 */
export function openBucket(snapshot: LadderSnapshot, taken: number, n: number, daysOut: number): LadderBucket | null {
  for (const bucket of snapshot.buckets) {
    if (daysOut >= bucket.minDaysOut && taken + n <= bucket.threshold) return bucket
  }
  return null
}

/** Per-passenger price of the cheapest open bucket for one fare family. */
export function quoteFare(
  snapshot: LadderSnapshot,
  family: string,
  taken: number,
  n: number,
  daysOut: number,
): { bucket: string; amount: number } | null {
  const bucket = openBucket(snapshot, taken, n, daysOut)
  if (!bucket) return null
  const amount = bucket.prices[family]
  return amount === undefined ? null : { bucket: bucket.code, amount }
}
