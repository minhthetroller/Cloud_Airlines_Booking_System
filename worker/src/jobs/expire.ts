import { expirePendingBookings } from "@/lib/booking/expire"
import { db } from "../db"

/** Pending bookings past their payment deadline give their seats back. */
export async function expireBookings(): Promise<{ expired: number }> {
  return { expired: await expirePendingBookings(db) }
}
