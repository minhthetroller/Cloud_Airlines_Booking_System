import { ensureDraftId } from "@/lib/redis/booking-draft"
import { fareOptions, pricingSource } from "@/lib/server/flights"
import { HttpError, route } from "@/lib/server/http"

export const dynamic = "force-dynamic"

export const GET = route<{ params: Promise<{ id: string }> }>(async (request, { params }) => {
  const flightId = Number((await params).id)
  const classIds = (new URL(request.url).searchParams.get("classIds") || "1,2,3,4,5")
    .split(",")
    .map(Number)
    .filter((id) => Number.isInteger(id) && id >= 1 && id <= 5)
  if (!Number.isInteger(flightId) || classIds.length === 0) throw new HttpError(400, "Invalid request")

  const passengers = Math.min(9, Math.max(1, Number(new URL(request.url).searchParams.get("passengers")) || 1))
  // Ladder pricing quotes the shown fares to the booking draft for 20 minutes
  const draftId = pricingSource() === "ladder" ? await ensureDraftId() : undefined
  const result = await fareOptions(flightId, classIds, passengers, draftId)
  if (!result) throw new HttpError(404, "Flight not found")
  return result
})
