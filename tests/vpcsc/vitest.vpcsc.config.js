import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    globals: true,
    environment: "node",
    include: ["tests/vpcsc/**/*.vpcsc.mjs"],
    testTimeout: 180000,
  },
});
