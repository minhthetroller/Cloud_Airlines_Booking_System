/** One JSON line per event, so logs can be turned into metrics without parsing prose. */
export function log(event: string, fields: Record<string, unknown> = {}): void {
  console.log(JSON.stringify({ ts: new Date().toISOString(), event, ...fields }))
}

export async function timed<T extends Record<string, unknown>>(
  job: string,
  fields: Record<string, unknown>,
  fn: () => Promise<T>,
): Promise<T> {
  const started = performance.now()
  try {
    const result = await fn()
    log("job.done", { job, ...fields, duration_ms: Math.round(performance.now() - started), ...result })
    return result
  } catch (err) {
    log("job.failed", {
      job,
      ...fields,
      duration_ms: Math.round(performance.now() - started),
      error: err instanceof Error ? err.message : String(err),
    })
    throw err
  }
}
