import { defineConfig } from "vitest/config";
import { cloudflareTest } from "@cloudflare/vitest-pool-workers";

const faultStrict = process.env.FAULT_STRICT === "1";

export default defineConfig({
  define: {
    __FAULT_STRICT__: JSON.stringify(faultStrict),
  },
  test: {
    globals: true,
    testTimeout: 30000,
    projects: [
      {
        define: {
          __FAULT_STRICT__: JSON.stringify(faultStrict),
        },
        test: {
          name: "fault-workerd",
          globals: true,
          include: ["tests/fault/**/*.fault.{js,ts}"],
          exclude: ["tests/fault/restart.fault.{js,ts}"],
          testTimeout: 30000,
        },
        plugins: [
          cloudflareTest({
            wrangler: { configPath: "./wrangler.toml" },
            miniflare: {
              bindings: {
                OPERATOR_PIN: "1234",
                OPERATOR_SESSION_SECRET: "test-fault-session-secret",
                ISSUER_KEY: "00000000000000000000000000000001",
              },
            },
          }),
        ],
      },
      {
        test: {
          name: "fault-restart",
          globals: true,
          environment: "node",
          include: ["tests/fault/restart.fault.{js,ts}"],
          testTimeout: 60000,
        },
      },
    ],
  },
});
