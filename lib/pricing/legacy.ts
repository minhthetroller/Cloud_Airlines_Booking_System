// Legacy ticket classes -> revenue model (cabin, fare family). The UI still speaks classid.
export const LEGACY_CLASSES: Record<number, { cabin: string; family: string }> = {
  1: { cabin: "ECO", family: "SAVER" },
  2: { cabin: "ECO", family: "FLEX" },
  3: { cabin: "PRE", family: "PRE" },
  4: { cabin: "BUS", family: "BUS" },
  5: { cabin: "FIR", family: "FIR" },
}
