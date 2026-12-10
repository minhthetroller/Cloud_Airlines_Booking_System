// Vietnamese lunar calendar -> solar dates, after Ho Ngoc Duc's algorithm
// (https://www.informatik.uni-leipzig.de/~duc/amlich/), computed for UTC+7 as Vietnam does.
// Only the conversion lunar -> solar is needed (Tet = 1/1 lunar, Hung Kings = 10/3 lunar).

const TZ = 7
const PI = Math.PI
const { floor, sin } = Math

function jdFromDate(dd: number, mm: number, yy: number): number {
  const a = floor((14 - mm) / 12)
  const y = yy + 4800 - a
  const m = mm + 12 * a - 3
  let jd = dd + floor((153 * m + 2) / 5) + 365 * y + floor(y / 4) - floor(y / 100) + floor(y / 400) - 32045
  if (jd < 2299161) jd = dd + floor((153 * m + 2) / 5) + 365 * y + floor(y / 4) - 32083
  return jd
}

function jdToDate(jd: number): [number, number, number] {
  let b: number
  let c: number
  if (jd > 2299160) {
    const a = jd + 32044
    b = floor((4 * a + 3) / 146097)
    c = a - floor((b * 146097) / 4)
  } else {
    b = 0
    c = jd + 32082
  }
  const d = floor((4 * c + 3) / 1461)
  const e = c - floor((1461 * d) / 4)
  const m = floor((5 * e + 2) / 153)
  const day = e - floor((153 * m + 2) / 5) + 1
  const month = m + 3 - 12 * floor(m / 10)
  const year = b * 100 + d - 4800 + floor(m / 10)
  return [day, month, year]
}

/** Julian day number of the k-th new moon after 1900-01-01, in local time. */
function newMoonDay(k: number): number {
  const T = k / 1236.85
  const T2 = T * T
  const T3 = T2 * T
  const dr = PI / 180
  let jd1 = 2415020.75933 + 29.53058868 * k + 0.0001178 * T2 - 0.000000155 * T3
  jd1 += 0.00033 * sin((166.56 + 132.87 * T - 0.009173 * T2) * dr)
  const M = 359.2242 + 29.10535608 * k - 0.0000333 * T2 - 0.00000347 * T3
  const Mpr = 306.0253 + 385.81691806 * k + 0.0107306 * T2 + 0.00001236 * T3
  const F = 21.2964 + 390.67050646 * k - 0.0016528 * T2 - 0.00000239 * T3
  let C1 = (0.1734 - 0.000393 * T) * sin(M * dr) + 0.0021 * sin(2 * dr * M)
  C1 = C1 - 0.4068 * sin(Mpr * dr) + 0.0161 * sin(dr * 2 * Mpr)
  C1 = C1 - 0.0004 * sin(dr * 3 * Mpr)
  C1 = C1 + 0.0104 * sin(dr * 2 * F) - 0.0051 * sin(dr * (M + Mpr))
  C1 = C1 - 0.0074 * sin(dr * (M - Mpr)) + 0.0004 * sin(dr * (2 * F + M))
  C1 = C1 - 0.0004 * sin(dr * (2 * F - M)) - 0.0006 * sin(dr * (2 * F + Mpr))
  C1 = C1 + 0.001 * sin(dr * (2 * F - Mpr)) + 0.0005 * sin(dr * (2 * Mpr + M))
  const deltat =
    T < -11
      ? 0.001 + 0.000839 * T + 0.0002261 * T2 - 0.00000845 * T3 - 0.000000081 * T * T3
      : -0.000278 + 0.000265 * T + 0.000262 * T2
  return floor(jd1 + C1 - deltat + 0.5 + TZ / 24)
}

/** Sun longitude sector (0..11) at the start of the given local day. */
function sunLongitude(jdn: number): number {
  const T = (jdn - 2451545.5 - TZ / 24) / 36525
  const T2 = T * T
  const dr = PI / 180
  const M = 357.5291 + 35999.0503 * T - 0.0001559 * T2 - 0.00000048 * T * T2
  const L0 = 280.46645 + 36000.76983 * T + 0.0003032 * T2
  let DL = (1.9146 - 0.004817 * T - 0.000014 * T2) * sin(dr * M)
  DL += (0.019993 - 0.000101 * T) * sin(dr * 2 * M) + 0.00029 * sin(dr * 3 * M)
  let L = (L0 + DL) * dr
  L -= PI * 2 * floor(L / (PI * 2))
  return floor((L / PI) * 6)
}

/** Start of lunar month 11 (the one containing the winter solstice) of the given year. */
function lunarMonth11(yy: number): number {
  const off = jdFromDate(31, 12, yy) - 2415021
  const k = floor(off / 29.530588853)
  const nm = newMoonDay(k)
  return sunLongitude(nm) >= 9 ? newMoonDay(k - 1) : nm
}

function leapMonthOffset(a11: number): number {
  const k = floor((a11 - 2415021.076998695) / 29.530588853 + 0.5)
  let last: number
  let i = 1
  let arc = sunLongitude(newMoonDay(k + i))
  do {
    last = arc
    i++
    arc = sunLongitude(newMoonDay(k + i))
  } while (arc !== last && i < 14)
  return i - 1
}

const pad = (n: number) => String(n).padStart(2, "0")

/** Solar date (YYYY-MM-DD) of a non-leap lunar day. */
export function lunarToSolar(lunarDay: number, lunarMonth: number, lunarYear: number): string {
  let a11: number
  let b11: number
  if (lunarMonth < 11) {
    a11 = lunarMonth11(lunarYear - 1)
    b11 = lunarMonth11(lunarYear)
  } else {
    a11 = lunarMonth11(lunarYear)
    b11 = lunarMonth11(lunarYear + 1)
  }
  const k = floor(0.5 + (a11 - 2415021.076998695) / 29.530588853)
  let off = lunarMonth - 11
  if (off < 0) off += 12
  if (b11 - a11 > 365) {
    const leapOff = leapMonthOffset(a11)
    if (off >= leapOff) off += 1
  }
  const [d, m, y] = jdToDate(newMoonDay(k + off) + lunarDay - 1)
  return `${y}-${pad(m)}-${pad(d)}`
}
