import "./env"

import Redis from "ioredis"
import { env } from "./env"

export const redis = new Redis(env.redisUrl, {
  maxRetriesPerRequest: 2,
  keepAlive: 10_000,
  // Pushes to the cache must not hang a pricing run; failures are repaired by the tick sweep
  commandTimeout: 5_000,
})
