import { defineConfig } from "vitest/config";
import path from "node:path";

export default defineConfig({
  test: {
    globals: true,
    environment: "node",
    include: ["tests/regtest/**/*.regtest.ts"],
    testTimeout: 30000,
    fileParallelism: false,
  },
  resolve: {
    alias: {
      "cloudflare:workers": path.resolve(import.meta.dirname, "../cloudflare-workers-shim.ts"),
    },
  },
});
