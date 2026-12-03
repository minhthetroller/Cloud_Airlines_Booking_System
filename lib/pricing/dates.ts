// Calendar-date helpers on YYYY-MM-DD strings. Dates are local (ICT) calendar days, computed in UTC
// so no machine time zone can shift them.

const DAY_MS = 86_400_000

export const parseDate = (d: string): number => Date.UTC(+d.slice(0, 4), +d.slice(5, 7) - 1, +d.slice(8, 10))

export const formatDate = (ms: number): string => new Date(ms).toISOString().slice(0, 10)

export const addDays = (d: string, n: number): string => formatDate(parseDate(d) + n * DAY_MS)

/** b - a in whole days. */
export const diffDays = (a: string, b: string): number => Math.round((parseDate(b) - parseDate(a)) / DAY_MS)

/** ISO weekday, 1 = Monday ... 7 = Sunday. */
export const isoWeekday = (d: string): number => {
  const day = new Date(parseDate(d)).getUTCDay()
  return day === 0 ? 7 : day
}

/** Today's date in Asia/Ho_Chi_Minh (UTC+7, no DST). */
export const todayIct = (now: Date = new Date()): string => formatDate(now.getTime() + 7 * 3_600_000)
