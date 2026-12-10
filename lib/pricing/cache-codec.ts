import type { LadderSnapshot } from "./types"

// Redis layout of the ladder cache, shared by the worker (sole writer) and Next.js (reader).
//   ladder:{flightId}  hash, one field per cabin code, value = encoded CachedLadder
//   ladder:epoch       present while the cache is complete; missing => worker rebuilds it
// Postgres (current_ladders -> fare_ladders) is the source of truth; this is only a copy.

export const ladderKey = (flightId: number) => `ladder:${flightId}`
export const LADDER_EPOCH_KEY = "ladder:epoch"

export interface CachedLadder {
  ladderId: number
  computedAtMs: number
  snapshot: LadderSnapshot
}

type Row = [code: string, rank: number, threshold: number, minDaysOut: number, prices: Record<string, number>]

/** "at" is written first: the compare-and-set script reads it with a pattern match. */
export function encodeLadder(l: CachedLadder): string {
  const rows: Row[] = l.snapshot.buckets.map((b) => [b.code, b.rank, b.threshold, b.minDaysOut, b.prices])
  return JSON.stringify({ at: l.computedAtMs, id: l.ladderId, cap: l.snapshot.capacity, b: rows })
}

export function decodeLadder(raw: string): CachedLadder {
  const v = JSON.parse(raw) as { at: number; id: number; cap: number; b: Row[] }
  return {
    ladderId: v.id,
    computedAtMs: v.at,
    snapshot: {
      capacity: v.cap,
      buckets: v.b.map(([code, rank, threshold, minDaysOut, prices]) => ({ code, rank, threshold, minDaysOut, prices })),
    },
  }
}
