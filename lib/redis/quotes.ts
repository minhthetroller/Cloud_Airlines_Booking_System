import "server-only"

import { redis } from "./client"

// A quote fixes the price a customer was shown for 20 minutes (doc 4.5). Stored per draft and
// flight, one field per legacy class id.
export const QUOTE_TTL_MS = 20 * 60 * 1000

export interface Quote {
  classid: number
  cabin: string
  family: string
  bucket: string
  ladderId: number
  amount: number
  expiresAt: number
}

const quoteKey = (draftId: string, flightId: number) => `quote:${draftId}:${flightId}`

export async function saveQuotes(draftId: string, flightId: number, quotes: Omit<Quote, "expiresAt">[]): Promise<void> {
  if (quotes.length === 0) return
  const expiresAt = Date.now() + QUOTE_TTL_MS
  const key = quoteKey(draftId, flightId)
  const pipeline = redis.pipeline()
  for (const q of quotes) pipeline.hset(key, String(q.classid), JSON.stringify({ ...q, expiresAt }))
  pipeline.pexpire(key, QUOTE_TTL_MS)
  await pipeline.exec()
}

/** Unexpired quotes of the draft for one flight. */
export async function loadQuotes(draftId: string, flightId: number): Promise<Quote[]> {
  const fields = await redis.hgetall(quoteKey(draftId, flightId))
  const now = Date.now()
  return Object.values(fields)
    .map((raw) => JSON.parse(raw) as Quote)
    .filter((q) => q.expiresAt > now)
}
