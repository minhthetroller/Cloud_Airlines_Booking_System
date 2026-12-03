import { type SQL, sql } from "drizzle-orm"

// Shared by Next.js and the revenue worker, so it must not import server-only modules.
export interface SqlExecutor {
  execute: (query: SQL) => Promise<{ rows: unknown[] }>
}

/**
 * Pending bookings past their payment deadline lose their seats: the booking becomes Expired,
 * its tickets Cancelled (frees the partial unique index on flight+seat, and the tickets trigger
 * marks the flight for repricing) and its pending payment Expired.
 * With flightIds, only bookings holding tickets on those flights are expired (the conflict fallback).
 * Returns how many bookings were expired.
 */
export async function expirePendingBookings(executor: SqlExecutor, flightIds?: number[]): Promise<number> {
  const scope =
    flightIds && flightIds.length > 0
      ? sql`and bookingid in (select bookingid from tickets where flightid in (${sql.join(
          flightIds.map((id) => sql`${id}`),
          sql`, `,
        )}))`
      : sql``
  const { rows } = await executor.execute(sql`
    with expired as (
      update bookings set bookingstatus = 'Expired'
      where bookingstatus = 'Pending' and expiresat is not null and expiresat < now() ${scope}
      returning bookingid
    ), cancelled_tickets as (
      update tickets set status = 'Cancelled'
      where bookingid in (select bookingid from expired) and status <> 'Cancelled'
      returning ticketid
    ), expired_payments as (
      update payments set paymentstatus = 'Expired'
      where bookingid in (select bookingid from expired) and paymentstatus = 'Pending'
      returning paymentid
    )
    select count(*)::int as n from expired
  `)
  return (rows[0] as { n: number } | undefined)?.n ?? 0
}
