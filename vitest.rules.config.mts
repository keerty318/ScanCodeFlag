import { defineConfig } from "vitest/config";

/** Security-rules tests; run via `npm run test:rules` (needs Java for the emulators). */
export default defineConfig({
  test: {
    environment: "node",
    include: ["tests/security/**/*.test.ts"],
    fileParallelism: false,
    testTimeout: 20_000,
  },
});
