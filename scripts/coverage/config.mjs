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
  "static/cachePolicy.ts",
  "static/stylesheet.ts",
];

/**
 * Generated data modules that ship in the Worker bundle and are left out of
 * coverage on purpose: each is a string or data constant produced by a script
 * (`sync-js-exports.mjs`, `sync-tailwind-css.mjs`, `build_keys.js`) with no
 * logic of its own. They are listed by name so that leaving a file out is a
 * decision a test holds to account (see the bundle test in
 * tests/coverage/config.test.ts): every other file the bundle takes from this
 * repository must be matched by `COVERAGE_INCLUDE`.
 */
export const COVERAGE_GENERATED_MODULES = [
  "static/js/exports.ts",
  "static/tailwind-css.ts",
  "utils/generatedKeyData.js",
];

export const COVERAGE_TYPE_ONLY_EXCLUDES = [
  "durableObjects/cardReplay/routes.ts",
];

export const COVERAGE_EXCLUDE = [
  "**/*.d.ts",
  ...COVERAGE_TYPE_ONLY_EXCLUDES,
  ...COVERAGE_GENERATED_MODULES,
];

/**
 * Files that `COVERAGE_INCLUDE` lists but that Istanbul reports no entry for,
 * because they consist only of `export ... from` re-exports and have no
 * executable statement. The ratchet accepts these and no others: every other
 * included file missing from a report fails the check.
 */
export const COVERAGE_NO_EXECUTABLE_STATEMENTS = ["cryptoutils.ts", "replayProtection.ts"];

export const COVERAGE_METRICS = ["lines", "statements", "functions", "branches"];

export const COVERAGE_TIERS = ["unit", "do", "integration"];

export const ALL_BASELINE_SCOPES = ["unit", "do", "integration", "merged"];

export const DEFAULT_TOLERANCE = 0.1;

export const DEFAULT_SCOPE_TOLERANCES = {
  unit: DEFAULT_TOLERANCE,
  do: DEFAULT_TOLERANCE,
  integration: 0.5,
  merged: DEFAULT_TOLERANCE,
};

const CRYPTO_FILES = new Set([
  "cryptoutils.ts",
  "boltCardHelper.ts",
  "utils/cmacScan.ts",
]);

const FINANCIAL_HANDLER_FILES = new Set([
  "handlers/topupHandler.ts",
  "handlers/posChargeHandler.ts",
  "handlers/refundHandler.ts",
  "handlers/voidHandler.ts",
  "handlers/lnurlHandler.ts",
  "handlers/lnurlwHandler.ts",
  "handlers/lnurlPayHandler.ts",
  "handlers/withdrawHandler.ts",
]);

export const CRITICAL_AREAS = [
  {
    name: "durableObjects/cardReplay",
    description: "Durable Object SQLite replay, state, balance, claim, and import/export handlers",
    match: (relPath) => relPath.startsWith("durableObjects/cardReplay/"),
  },
  {
    name: "durableObjects/CardReplayStore",
    description: "Durable Object dispatcher shell",
    match: (relPath) => relPath === "durableObjects/CardReplayStore.ts",
  },
  {
    name: "crypto",
    description: "SDM/CMAC verification wrappers (boltCardHelper.ts, utils/cmacScan.ts; cryptoutils.ts is a 0-statement re-export of @ntag424/crypto)",
    match: (relPath) => CRYPTO_FILES.has(relPath),
  },
  {
    name: "keygenerator.ts",
    description: "Deterministic NTAG 424 K0-K4 key derivation",
    match: (relPath) => relPath === "keygenerator.ts",
  },
  {
    name: "getUidConfig.ts",
    description: "Card UID configuration and K1 resolution",
    match: (relPath) => relPath === "getUidConfig.ts",
  },
  {
    name: "middleware",
    description: "Operator session auth, CSRF, host pinning, and key-endpoint gate",
    match: (relPath) => relPath.startsWith("middleware/"),
  },
  {
    name: "financial-handlers",
    description: "Top-up, POS charge, refund, void, and LNURL withdrawal/settlement handlers",
    match: (relPath) => FINANCIAL_HANDLER_FILES.has(relPath),
  },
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
