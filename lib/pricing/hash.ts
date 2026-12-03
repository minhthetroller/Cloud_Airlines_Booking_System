import { createHash } from "crypto"
import type { LadderSnapshot } from "./types"

/** Content hash of a ladder. Snapshots are built with a fixed key order, so JSON is canonical. */
export const hashLadder = (snapshot: LadderSnapshot): string =>
  createHash("sha1").update(JSON.stringify(snapshot)).digest("hex")
