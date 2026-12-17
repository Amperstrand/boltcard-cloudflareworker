import { defineConfig } from "vitest/config";
import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { createCoverageConfig } from "./scripts/coverage/config.mjs";

export default defineConfig({
  test: {
    globals: true,
    include: ["tests/do/**/*.test.{js,ts}"],
    testTimeout: 30000,
    coverage: createCoverageConfig("./coverage/do"),
  },
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./wrangler.toml" },
      miniflare: {
        bindings: {
          OPERATOR_PIN: "1234",
          ISSUER_KEY: "00000000000000000000000000000000",
        },
      },
    }),
  ],
});
