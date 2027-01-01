import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

/** Integration tests against the Firestore emulator; run via `npm run test:emulator` (needs Java). */
export default defineConfig({
  resolve: {
    tsconfigPaths: true,
    alias: {
      "server-only": fileURLToPath(new URL("./tests/stubs/server-only.ts", import.meta.url)),
    },
  },
  test: {
    environment: "node",
    include: ["tests/emulator/**/*.test.ts"],
    fileParallelism: false,
    testTimeout: 30_000,
  },
});
