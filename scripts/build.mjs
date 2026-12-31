import { build } from "esbuild";
const opts = { bundle: true, platform: "node", target: "node22" };
await build({
  ...opts,
  entryPoints: ["apps/api/server.ts"],
  format: "esm",
  packages: "external",
  outfile: "dist/api.mjs",
});
await build({
  ...opts,
  entryPoints: ["apps/worker/index.ts"],
  format: "cjs",
  outfile: "dist/worker.cjs",
});
