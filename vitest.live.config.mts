import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

/**
 * Manual, read-only scans of real GitHub repositories (never part of `npm test`).
 * Usage: LIVE_REPOS=owner/name[,owner/name] npm run scan:live
 * See scripts/live-scan/README.md.
 * Real AI provider check: AI_LIVE_ALLOW_CALLS=yes npm run verify:ai-live (docs/ai.md).
 * Real cleanup PR on a disposable repository: npm run verify:github-pr-live (docs/pull-requests.md).
 */
export default defineConfig({
  resolve: {
    tsconfigPaths: true,
    alias: {
      "server-only": fileURLToPath(new URL("./tests/stubs/server-only.ts", import.meta.url)),
    },
  },
  test: {
    environment: "node",
    include: ["scripts/live-scan/**/*.live.ts", "scripts/live-ai/**/*.live.ts", "scripts/live-pr/**/*.live.ts"],
    testTimeout: 900_000,
    hookTimeout: 900_000,
  },
});
