import "./env"

import { drizzle } from "drizzle-orm/node-postgres"
import { Pool } from "pg"
import * as schema from "@/lib/db/schema"
import { env } from "./env"

// The worker's own clients. It must not import lib/db/index.ts: that module imports
// "server-only", which throws outside Next.js.
//
// Created once at module scope and reused by every run (and, when deployed to a platform that
// freezes the process between runs, across invocations). Short idle timeout + keepalive so
// sockets that went stale while idle are replaced instead of failing a query.
export const pool = new Pool({
  connectionString: env.databaseUrl,
  max: env.shardConcurrency + 2,
  idleTimeoutMillis: 10_000,
  keepAlive: true,
  application_name: "revenue-worker",
  statement_timeout: 60_000,
})

export const db = drizzle(pool, { schema })
export type WorkerDb = typeof db
export type WorkerTx = Parameters<Parameters<WorkerDb["transaction"]>[0]>[0]
