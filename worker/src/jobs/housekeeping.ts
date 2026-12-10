import { sql } from "drizzle-orm"
import { db } from "../db"

/**
 * Daily cleanup: marks departed flights and prunes ladder versions older than 30 days that are
 * neither live nor referenced by a ticket (fare_ladders stays the audit trail of sold prices).
 */
export async function housekeeping(batch = 5000): Promise<{ departed: number; pruned: number }> {
  const { rows: dep } = await db.execute<{ n: number }>(sql`
    with d as (
      update flights set status = 'Departed'
      where status = 'Scheduled' and departuredatetime < (now() at time zone 'Asia/Ho_Chi_Minh')
      returning 1
    ) select count(*)::int as n from d
  `)

  let pruned = 0
  for (;;) {
    const { rows } = await db.execute<{ n: number }>(sql`
      with victims as (
        select fl.ladder_id from fare_ladders fl
        where fl.created_at < now() - interval '30 days'
          and not exists (select 1 from current_ladders cl where cl.ladder_id = fl.ladder_id)
          and not exists (select 1 from tickets t where t.ladder_id = fl.ladder_id)
        limit ${batch}
      ), d as (delete from fare_ladders where ladder_id in (select ladder_id from victims) returning 1)
      select count(*)::int as n from d
    `)
    pruned += rows[0].n
    if (rows[0].n < batch) break
  }
  return { departed: dep[0].n, pruned }
}
