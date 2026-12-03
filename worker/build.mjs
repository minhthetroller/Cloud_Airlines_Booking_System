// Bundles the worker into self-contained files under worker/dist (Node 26, ESM).
// Handlers are separate entry points so any deploy target can load just the one it runs.
import { build } from "esbuild"

await build({
  entryPoints: {
    local: "worker/src/local.ts",
    cli: "worker/src/cli.ts",
    "handlers/tick": "worker/src/handlers/tick.ts",
    "handlers/price-plan": "worker/src/handlers/price-plan.ts",
    "handlers/price-shard": "worker/src/handlers/price-shard.ts",
    "handlers/jobs": "worker/src/handlers/jobs.ts",
  },
  outdir: "worker/dist",
  outExtension: { ".js": ".mjs" },
  bundle: true,
  platform: "node",
  target: "node26",
  format: "esm",
  sourcemap: true,
  external: ["pg-native"],
  // CommonJS dependencies bundled into ESM still call require()
  banner: { js: "import { createRequire } from 'module'; const require = createRequire(import.meta.url);" },
  logLevel: "info",
})
