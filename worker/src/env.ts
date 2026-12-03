import { config } from "dotenv"

// Local dev reads .env.local like Next.js does; deployed runtimes inject env directly
if (!process.env.DATABASE_URL) config({ path: ".env.local", quiet: true })

export const env = {
  databaseUrl: process.env.DATABASE_URL ?? "postgres://cabs:cabs@localhost:5433/cabs",
  redisUrl: process.env.REDIS_URL ?? "redis://localhost:6379",
  /** Rolling window length in days (doc: H = 330). */
  horizonDays: Number(process.env.WORKER_HORIZON_DAYS ?? 330),
  /** Days per shard of a full reprice. */
  shardDays: Number(process.env.WORKER_SHARD_DAYS ?? 28),
  /** Max shards priced at the same time. */
  shardConcurrency: Number(process.env.WORKER_SHARD_CONCURRENCY ?? 8),
}
