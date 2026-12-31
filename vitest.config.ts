import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
    // Several suites compile generated output with tsc; allow for slower hosts.
    testTimeout: 120_000,
    // The package's original Node test-runner suite is compiled and run by
    // `npm run test:node`; keep it out of the Vitest pass.
    exclude: [
      "node_modules/**",
      "dist/**",
      "dist-node/**",
      "test/validate.test.ts",
      "test/emit.test.ts",
    ],
  },
});
