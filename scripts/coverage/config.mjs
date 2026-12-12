export const COVERAGE_INCLUDE = [
  "index.ts",
  "boltCardHelper.ts",
  "cryptoutils.ts",
  "getUidConfig.ts",
  "keygenerator.ts",
  "rateLimiter.ts",
  "replayProtection.ts",
  "handlers/**/*.ts",
  "routes/**/*.ts",
  "middleware/**/*.ts",
  "utils/**/*.ts",
  "card/**/*.ts",
  "durableObjects/**/*.ts",
  "templates/**/*.ts",
  "static/js/registry.ts",
  "static/pwa-assets.ts",
];

export const COVERAGE_EXCLUDE = [
  "**/*.d.ts",
  "durableObjects/cardReplay/routes.ts",
];

export function createCoverageConfig(reportsDirectory) {
  return {
    provider: "istanbul",
    include: COVERAGE_INCLUDE,
    exclude: COVERAGE_EXCLUDE,
    reportsDirectory,
    reporter: ["text", "json", "json-summary", "html"],
    clean: true,
    excludeAfterRemap: true,
  };
}
