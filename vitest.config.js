import { defineConfig } from "vitest/config";
import path from "node:path";
import { createCoverageConfig } from "./scripts/coverage/config.mjs";

export default defineConfig({
  test: {
    globals: true,
    environment: "node",
    include: ["tests/**/*.test.{js,ts}"],
    exclude: ["tests/do/**", "tests/integration/**"],
    coverage: createCoverageConfig("./coverage/unit"),
  },
  resolve: {
    alias: {
      "cloudflare:workers": path.resolve(import.meta.dirname, "tests/cloudflare-workers-shim.ts"),
    },
  },
});
