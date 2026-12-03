// Shared types of the revenue model. Pure data, no I/O: imported by the worker, Next.js and tests.

export type HolidayProfile = "homebound" | "leisure" | "neutral"

export interface RouteInfo {
  routeId: number
  origin: string
  dest: string
  distanceKm: number
  profile: HolidayProfile
  isOutbound: boolean
}

export interface BucketTemplate {
  code: string
  rank: number
  fareRatio: number
  thresholdShare: number
  minDaysOut: number
}

export interface FareFamily {
  code: string
  uplift: number
}

export interface FareCap {
  minKm: number
  maxKm: number | null
  maxFare: number
}

export interface DemandEvent {
  key: string
  startDate: string // YYYY-MM-DD, local ICT
  endDate: string
  preDays: number
  postDays: number
  mults: Record<HolidayProfile, { peak: number; counter: number }>
  cheapCutN: number
  priority: number
}

export interface PaceParams {
  lfTarget: number // 0.85
  tauDays: number // 30
  beta: number // 0.15
  horizonDays: number // 120
  rhoMin: number // 0.5
  rhoMax: number // 2.0
  lfExpFloor: number // 0.02
  holidayCutMult: number // 1.3
}

export interface PricingContext {
  routes: Map<string, RouteInfo> // key "ORIGIN-DEST"
  baseFares: Map<string, number> // key "routeId:CABIN"
  buckets: Map<string, BucketTemplate[]> // cabin -> sorted by rank
  families: Map<string, FareFamily[]> // cabin -> families, first one is the primary (uplift 1.0)
  dow: Map<number, number> // ISO 1 = Monday ... 7 = Sunday
  tod: Array<{ startHour: number; endHour: number; multiplier: number }>
  caps: Map<string, FareCap[]> // cabin -> distance bands
  events: DemandEvent[]
  pace: PaceParams
}

/** One flight x cabin to price. */
export interface LadderTarget {
  flightId: number
  origin: string
  dest: string
  cabin: string
  depDate: string // YYYY-MM-DD local
  depHour: number
  capacity: number // non-blocked seats of the cabin
  sold: number // tickets not Cancelled (incl. Pending)
}

export interface LadderBucket {
  code: string
  rank: number
  threshold: number // seats: open while taken + N <= threshold
  minDaysOut: number
  prices: Record<string, number> // family -> amount (VND)
}

/** Immutable once written (fare_ladders.snapshot). Buckets sorted by rank, strictly increasing price. */
export interface LadderSnapshot {
  capacity: number
  buckets: LadderBucket[]
}

/** Every multiplier that went into a ladder, kept for audit (fare_ladders.inputs). */
export interface LadderInputs {
  today: string
  daysOut: number
  baseFare: number
  mDow: number
  mTod: number
  mEvent: number
  eventKey: string | null
  dateMult: number
  cap: number | null
  sold: number
  capacity: number
  rho: number
  holidayCut: number
}
