import { readFileSync } from "fs"
import path from "path"
import { parse } from "yaml"
import { z } from "zod"

// Resolved per call so tests (and other deployments) can point REVENUE_CONFIG_DIR elsewhere
const configDir = () => process.env.REVENUE_CONFIG_DIR ?? path.resolve(process.cwd(), "config/revenue")

const ratio = z.number().positive()
const profile = z.enum(["homebound", "leisure", "neutral"])
const mults = z.object({
  homebound: z.object({ peak: ratio, counter: ratio }),
  leisure: z.object({ peak: ratio, counter: ratio }),
  neutral: z.object({ peak: ratio, counter: ratio }),
})
const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/)

export const pricingSchema = z.object({
  cabins: z.array(z.object({ code: z.string().max(3), name: z.string(), rank: z.number().int() })).min(1),
  fare_families: z.array(
    z.object({
      code: z.string().max(8),
      cabin: z.string(),
      name: z.string(),
      uplift: ratio,
      legacy_classid: z.number().int().nullable().optional(),
    }),
  ),
  buckets: z.record(
    z.string(),
    z
      .array(
        z.object({
          code: z.string().max(2),
          fare_ratio: ratio,
          threshold_share: z.number().min(0).max(1),
          min_days_out: z.number().int().min(0),
        }),
      )
      .min(1),
  ),
  dow_multipliers: z.record(z.string(), ratio),
  tod_multipliers: z.array(z.object({ start: z.number().int(), end: z.number().int(), multiplier: ratio })),
  fare_caps: z.record(
    z.string(),
    z.array(z.object({ min_km: z.number().int(), max_km: z.number().int().nullable(), max_fare: z.number().positive() })),
  ),
  pricing_params: z.record(z.string(), z.number()),
  events: z
    .array(
      z.object({
        key: z.string(),
        name: z.string(),
        start_date: isoDate,
        end_date: isoDate,
        pre_days: z.number().int().min(0),
        post_days: z.number().int().min(0),
        cheap_cut_n: z.number().int().min(0).default(0),
        priority: z.number().int().default(10),
        mults,
      }),
    )
    .default([]),
})

export const routesSchema = z.object({
  cabin_factors: z.record(z.string(), ratio),
  routes: z.array(
    z.object({
      origin: z.string().length(3),
      dest: z.string().length(3),
      distance_km: z.number().int().positive(),
      profile,
      is_outbound: z.boolean(),
      eco: z.number().positive(),
      fares: z.record(z.string(), z.number().positive()).optional(), // per-cabin override
    }),
  ),
})

export const calendarSchema = z.object({
  horizon_years: z.number().int().min(1).max(5),
  holidays: z.array(
    z
      .object({
        key: z.string(),
        name: z.string(),
        lunar: z.object({ day: z.number().int(), month: z.number().int() }).optional(),
        solar: z.object({ day: z.number().int(), month: z.number().int() }).optional(),
        start_offset: z.number().int(),
        end_offset: z.number().int(),
        pre_days: z.number().int().min(0),
        post_days: z.number().int().min(0),
        cheap_cut_n: z.number().int().min(0),
        mults,
      })
      .refine((h) => Boolean(h.lunar) !== Boolean(h.solar), "exactly one of lunar / solar"),
  ),
})

const read = <T>(file: string, schema: z.ZodType<T>): T =>
  schema.parse(parse(readFileSync(path.join(configDir(), file), "utf8")))

export const loadPricingConfig = () => read("pricing.yaml", pricingSchema)
export const loadRoutesConfig = () => read("routes.yaml", routesSchema)
export const loadCalendarConfig = () => read("calendar.yaml", calendarSchema)
