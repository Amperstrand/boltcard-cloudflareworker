# RESEARCH: Cloudflare testing tooling and local Lightning regtest

| Field | Value |
| --- | --- |
| Campaign | boltcard-cloudflareworker engineering campaign |
| Checkout | `/root/src/worktrees/bcw-integ`, branch `campaign/integration`, HEAD `358d51d` |
| Written | 2026-12-11 CET (host clock read 2026-12-10 23:15 UTC) |
| Method | Read-only file inspection, official Cloudflare / Vitest / Stryker / NXP / RFC Editor pages, npm registry and GitHub API metadata. No test, build, install, container, Wrangler or Lightning command was run. |
| Conventions | Loopback addresses are written "host loopback" (owner rule: no IP addresses). No credentials, serial numbers or phone numbers are reproduced. |

Most Cloudflare pages carry no visible version or date in their body. Where the page embeds a schema.org `dateModified`, that date is given; otherwise only the retrieval date (2026-12-11) applies. "Installed" below means the checkout's `node_modules`.

## 0. Headline findings

1. The repo depends on a deprecated package. `@cloudflare/vitest-pool-workers` 0.23.0 (published 2026-10-07) is marked deprecated on npm: "has been renamed to @cloudflare/vitest-plugin. This package will not receive future updates." (npm registry, `@cloudflare/vitest-pool-workers`, `versions[0.23.0].deprecated`). The official docs now describe `@cloudflare/vitest-plugin` (latest 1.11.3, 2026-12-10).
2. `isolatedStorage` and `singleWorker` no longer exist. Per-test-file storage isolation with concurrent test files is the default (pool 0.13.0 removed both options; zero occurrences in the installed 0.23.0 `dist/` and `types/`).
3. There is a newer official integration-test facility: the "test server" (`@cloudflare/test-server`, experimental, 0.1.8) and Wrangler's `createTestHarness()`. The latter is already exported by the installed wrangler 4.160.0. It is the documented replacement for a shared `wrangler dev` in Playwright suites. It was not executed here.
4. Coverage: the official "Known issues" page says V8 coverage is unsupported and Istanbul must be used. The plugin changelog says V8 coverage was added in `@cloudflare/vitest-plugin` 1.4.0 (2026-10-08). The two official sources contradict each other; on the installed pool only Istanbul is the safe documented path.
5. Vitest built-in mutation testing: not found. No such feature appears in the Vitest pages checked. StrykerJS supports Vitest 4 through its vitest runner (peer `vitest >=2.0.0`), but nothing documents it for workerd-run suites.
6. Local regtest infrastructure exists. `lightning-playground` ships regtest compose stacks using the official `elementsproject/lightningd` image with the `clnrest` plugin enabled. The images are already present on the host. No `tbk` or `lnregtest` tooling was found.
7. The Worker's `clnrest` adapter calls exactly one endpoint: `POST {host}/v1/pay` with a `Rune` header. Its existing tests stub `fetch`; the real REST contract is untested.

## Part 1: Cloudflare official testing guidance

### 1.0 Pages used

| Page | Date the page refers to | Retrieved |
| --- | --- | --- |
| https://developers.cloudflare.com/workers/testing/ | no date in body | 2026-12-11 |
| https://developers.cloudflare.com/workers/testing/vitest-integration/ and `/configuration/`, `/isolation-and-concurrency/`, `/write-your-first-test/`, `/test-apis/`, `/mock-outbound-requests/`, `/migration-guides/migrate-to-vitest-plugin/` | `/write-your-first-test/` dateModified 2026-11-27; `/mock-outbound-requests/` dateModified 2026-10-08; others no date | 2026-12-11 |
| https://developers.cloudflare.com/workers/testing/vitest-integration/known-issues/ | dateModified 2026-11-30 | 2026-12-11 |
| https://developers.cloudflare.com/workers/testing/test-server/ and `/get-started/`, `/configure/`, `/prepare-test-state/`, `/interact-with-workers/`, `/integrations/`, `/migrate-from-create-test-harness/` | no date in body | 2026-12-11 |
| https://developers.cloudflare.com/workers/testing/miniflare/ and `/core/`, `/storage/`, `/writing-tests/` | no date; `/writing-tests/` still says "latest version of Miniflare v3" | 2026-12-11 |
| https://developers.cloudflare.com/workers/local-development/ | no date in body | 2026-12-11 |
| https://developers.cloudflare.com/workers/local-development/multi-workers/ | dateModified 2026-11-28 | 2026-12-11 |
| https://developers.cloudflare.com/workers/wrangler/api/ | dateModified 2026-12-02 | 2026-12-11 |
| https://developers.cloudflare.com/durable-objects/api/sqlite-storage-api/ | no date in body | 2026-12-11 |
| https://developers.cloudflare.com/durable-objects/platform/limits/ | dateModified 2026-11-13 | 2026-12-11 |
| https://developers.cloudflare.com/kv/concepts/how-kv-works/ | no date in body | 2026-12-11 |
| Package changelog: https://github.com/cloudflare/workers-sdk/blob/main/packages/vitest-plugin/CHANGELOG.md (the file moved with the rename; the old `packages/vitest-pool-workers/CHANGELOG.md` path returns 404) | covers 0.1.0 to 1.11.3 | 2026-12-11 |

Three URLs did not resolve: `/workers/testing/vitest-integration/coverage/` (HTTP error on three attempts), `/durable-objects/api/transactions/` (404; transactions are documented on the SQLite storage page), and `https://vitest.dev/guide/mutation-testing` (HTTP error).

### 1(a) Core pages

**Testing index.** "For most projects, use the Workers Vitest integration for unit tests and the test server for integration tests." The test server offers "Confidence from exercising production Worker builds" and "Compatibility with any Node.js test runner and tools such as Playwright or MSW."

**Vitest integration index.** "Cloudflare provides the `@cloudflare/vitest-plugin` Vite plugin, which runs your Vitest tests inside the Workers runtime." Features listed: unit and integration tests, "Implements isolated per-test-file storage", runs on Miniflare, "Supports projects with multiple Workers". The page directs users of `@cloudflare/vitest-pool-workers` to the migration guide. Its binding table marks KV, D1, R2, Durable Objects, Queues and Workflows as "Simulated locally". `remoteBindings: false` in `cloudflareTest()` stops the remote proxy session for offline CI.

**Migration guide.** "`@cloudflare/vitest-plugin` replaces `@cloudflare/vitest-pool-workers`. Configuration helpers move from the `/config` subpath to the package root; other APIs and Vitest options are unchanged." It gives a codemod (`npx @cloudflare/codemods vitest:pool-workers-to-vitest-plugin`) and moves the types entry to `@cloudflare/vitest-plugin/types`. Outbound mocking moves to `@msw/cloudflare`.

**Configuration (plugin).** `cloudflareTest(options)` accepts `config`, `main`, `miniflare` (`SourcelessWorkerOptions & { workers?: WorkerOptions[] }`) and `wrangler: { configPath?, environment? }`. `miniflare` values are merged over the config file and take precedence. Auxiliary Workers in `miniflare.workers` "run in the same `workerd` process as your tests and can be bound to"; they cannot have TypeScript entrypoints and cannot import `cloudflare:test`.

**Miniflare.** "Miniflare is a simulator for developing and testing Cloudflare Workers." It is written in TypeScript and uses a local `workerd` process to implement Workers runtime APIs. The writing-tests page states the limitation: "all access to your Worker must be through the `dispatchFetch()` Miniflare API, and you cannot unit test individual functions from your Worker", and "only your Worker itself is running in `workerd`: your test files run in Node.js."

**Local development.** `wrangler dev` and the Cloudflare Vite plugin both use Miniflare. Defaults: local simulated bindings, and local `workerd` runs with `TZ=UTC`. Durable Object bindings "currently will always run locally" (remote connections unsupported). `vars` and secrets are expected to differ between local and deployed environments.

**Durable Objects SQLite storage API.** Storage is "transactional and strongly consistent" and each method is implicitly wrapped in a transaction. Points that matter for tests:

- `exec(query, ...bindings)`: "Multiple SQL statements, separated with a semicolon, can be executed in the `query`. With multiple SQL statements, any parameter bindings are applied to the last SQL statement in the `query`, and the returned cursor is only for the last SQL statement."
- Cursors: `next()`, `toArray()`, `one()`, `raw()`. `one()` throws on zero or more than one row. Cursors should be consumed synchronously before the next `await`; a cursor resumed later has no snapshot isolation.
- `sql.exec()` cannot run `BEGIN TRANSACTION` or `SAVEPOINT`; use `transactionSync()`.
- `transactionSync(callback)`: the callback "must complete synchronously, that is, it should not be declared `async`"; an exception rolls back.
- `transaction()`: "Explicit transactions are no longer necessary. Any series of write operations with no intervening `await` will automatically be submitted atomically".
- "Any numeric value in a column is affected by JavaScript's 52-bit precision for numbers."
- Point-in-time recovery "is not supported in local development".

**Limits (SQL storage limits table).** Maximum 100 columns per table; maximum string, BLOB or row size 8 MB; maximum SQL statement length 100 KB; maximum 100 bound parameters per query; maximum 32 arguments per SQL function; LIKE/GLOB patterns at most 50 bytes; 10 GB storage per object (Paid plan), 1 GB on Free, with `SQLITE_FULL` on exceeding it.

**KV consistency.** "KV achieves high performance by being eventually-consistent." Changes are "usually immediately visible" where made, "However, this is not guaranteed and therefore it is not advised to rely on this behaviour. In other global network locations changes may take up to 60 seconds or more to be visible". Negative lookups are cached too. `cacheTtl` defaults to 60 seconds. The page suggests routing writes to a key through a Durable Object when write-after-write consistency is needed.

**How this applies to the repo.**

- `vitest.do.config.js` and `vitest.integration.config.js` already use `cloudflareTest({ wrangler: { configPath: "./wrangler.toml" }, miniflare: { bindings: {...} } })`, the option names the plugin documents. `vitest.config.js` is a plain Node-environment config with a `cloudflare:workers` shim alias.
- `durableObjects/cardReplay/schema.ts` contains 11 template-literal `sql.exec(` calls: six `CREATE TABLE` blocks and five `ALTER TABLE ... ADD COLUMN` migrations wrapped in `try/catch`. None uses a bound parameter. No file under `durableObjects/` uses `transactionSync` or `.one()`, and none uses SQL-side time functions (`CURRENT_TIMESTAMP`, `strftime`).
- The Worker reads the `UID_CONFIG` KV namespace in `getUidConfig.ts`, `handlers/menuHandler.ts`, `handlers/nostrPairingHandler.ts`, `handlers/healthHandler.ts` and `handlers/statusHandler.ts`.

**Adopt / do not adopt.**

- ADOPT: write SQL-side time as a bound JavaScript parameter (the DO code already does this, for example `k1ChallengeHandlers.ts:37`). Reason: official recommendation, and it is the only form fake timers can control.
- ADOPT as a review rule: never pass bindings to a multi-statement `sql.exec`. Reason: the documented "bindings apply to the last statement only" behaviour fails silently.
- DO NOT rely on local tests for KV freshness. Reason: no official statement was found that the local KV simulator reproduces the up-to-60-second propagation, so a write-then-read test proves nothing about production.
- DO NOT add `transactionSync` on the strength of this research alone. Reason: the DO's atomicity relies on the documented implicit-transaction rule (writes with no intervening `await`), and whether every multi-write path satisfies that rule was not audited here. That audit is a separate task.

### 1(b) Running several isolated local Worker instances in parallel

**What the official sources say.**

1. Vitest integration isolation (isolation-and-concurrency page; known-issues "Storage isolation"). "By default, the Workers Vitest integration isolates local storage per test file, not per individual test." Test files "run concurrently" by default. Storage is not reset between `test()` blocks in one file. To share storage across files: `vitest --max-workers=1 --no-isolate`. `reset()` from `cloudflare:test` (pool 0.15.0 and later) "clears stored data, including D1 tables and migration history". `abortAllDurableObjects()` and `evictAllDurableObjects()` reset instances without deleting data. "Do not use `reset()` or whole-table deletes between concurrent tests in the same file."
2. Removed options. "The integration ignores the removed `isolatedStorage` and `singleWorker` options at runtime." Changelog 0.13.0: "These have been removed in favour of a simpler isolation model that more closely matches Vitest." Installed check: `grep -rn 'isolatedStorage\|singleWorker' node_modules/@cloudflare/vitest-pool-workers/dist node_modules/@cloudflare/vitest-pool-workers/types` returns nothing. The installed Miniflare 4.20260730.0 type definitions contain no `isolatedStorage` either (zero matches for "isolat" in `miniflare/dist/src/index.d.ts`).
3. Multiple Workers in one runtime. Miniflare exposes `workers: WorkerOptions[]` (installed `miniflare/dist/src/index.d.ts:4111`). Isolation page: "A copy of all auxiliary `workers` exists in each `workerd` process." This is for different Workers bound to each other, not for isolated copies of one Worker.
4. Test server. "`@cloudflare/test-server` is experimental, and its API may change in minor versions." It "runs each project's Build Output, which `cf build` writes". One server can run several Workers. `server.reset()` "Recreates storage and restores the original Worker options after each test". npm: first published 2026-11-26, latest 0.1.8 on 2026-12-10, ten versions.
5. Wrangler `createTestHarness()`. "Start one or more Workers for integration tests in any Node.js test runner. It runs production build output from Wrangler configuration files, Vite-generated configuration files, or inline Wrangler configuration objects." The page states that the API wraps Miniflare. `listen()` returns `{ url }`. `reset()`: "Storage is recreated, and the server URL may change after reset." `getWorker()` gives `fetch`, `scheduled`, `getEnv`, `getDurableObjectStorage`, `listDurableObjectIds`, `evictDurableObject`, `getLogs`. Installed check: `node_modules/wrangler/wrangler-dist/cli.d.ts:1125` declares `createTestHarness(options?: TestHarnessOptions): TestHarness` and line 4104 exports it.
6. Playwright. The official Integrations page shows a Playwright fixture with `scope: "worker"` that creates one test server per Playwright worker, sets `baseURL` from `server.listen()` and calls `server.reset()` after each test.
7. Deprecated APIs. `unstable_dev()` and `unstable_startWorker()` are "deprecated. Cloudflare recommends `createTestHarness()` for integration testing."
8. `wrangler dev` with several Workers. "You can run multiple Workers in a single dev command by passing multiple configuration files to your dev server": `npx wrangler dev -c ./app/wrangler.jsonc -c ./api/wrangler.jsonc`. The first config is the primary Worker; the others are auxiliary. That is one dev server and one runtime, not several isolated instances.

**How this applies to the repo.**

- By the documented default, each file under `tests/do/**` and `tests/integration/**` gets its own isolated storage, and test files run concurrently. `tests/integration/helpers.ts` additionally uses per-process nonces for UIDs, which is the documented "unique IDs per test" pattern.
- The browser suite is the case that is not solved. `playwright.config.ts` sets `workers: 1` for local runs and a single `webServer` (`npx wrangler dev ... --port 8787`, `reuseExistingServer: true`). Its own comment records the reason: "workerd deadlocks under parallel DO load against a single local dev server".
- Version skew inside the installed tree: `node_modules/.pnpm` holds three workerd builds (1.20260730.1, 1.20260815.1, 1.20261110.1), three Miniflare builds (4.20260730.0, 5.20260815.0-alpha, 5.20261110.0-beta) and two Wrangler builds (4.124.0, 4.160.0). The pool package declares wrangler 4.124.0 and miniflare 5.20260815.0-alpha.

**Adopt / do not adopt.**

- DO NOT re-introduce `isolatedStorage` or `singleWorker`. They do not exist in the installed version. Reason: verified in the installed package and the changelog.
- ADOPT for evaluation (highest-value tooling change): a pilot that replaces the shared `wrangler dev` with one `createTestHarness()` per Playwright worker, using a worker-scoped fixture as in the official Integrations page. Reasons: it is documented for exactly this use, each harness wraps its own Miniflare instance and gets its own URL from `listen()`, and the API is already present in the installed Wrangler. It is not a drop-in change: it was not run here.
- KEEP `workers: 1` as the default until the pilot measures memory on this host. Reason: one harness per worker means one workerd per worker, and the host is memory-starved.
- DO NOT adopt `@cloudflare/test-server` and `cf build` now. Reason: version 0.1.8, first published 2026-11-26, self-described as experimental, and it requires a second CLI (`cf`). Re-evaluate after it reaches a stable major.
- DO NOT wait for `--x-mt`. No such flag was found in the official `wrangler dev` command page or in the installed Wrangler type definitions.

### 1(c) Coverage

**What the sources say.**

- Cloudflare "Known issues" (dateModified 2026-11-30): "Native code coverage via V8 is not supported. You must use instrumented code coverage via Istanbul instead."
- Package changelog 0.14.2 (#13095): "Reject V8 coverage provider with a clear error message".
- Package changelog 1.4.0 (#15591), `@cloudflare/vitest-plugin`, published 2026-10-08: "Support V8 code coverage in the Workers Vitest integration ... Vitest's default V8 coverage provider now collects and reports coverage for tests running locally in the Workers runtime." 1.4.3 (2026-10-15) fixes a V8 coverage failure with Vitest 5.0.4.
- Vitest coverage guide: the `v8` provider "Does not work on environments ... that don't expose V8 coverage via profiler, such as Cloudflare Workers"; `istanbul` "Works on any Javascript runtime" but is slower and uses more memory.
- Vitest coverage config: `coverage.thresholds.lines`, `.functions`, `.branches`, `.statements` are "Available for providers: 'v8' | 'istanbul'", with `perFile`, glob-pattern thresholds and `autoUpdate`. Thresholds are therefore supported for Istanbul.
- Installed pool 0.23.0: no coverage-collection code in `dist/` (no `takePreciseCoverage`, `Profiler` or `startCoverage` strings). No `@vitest/coverage-*` package is installed.
- npm: `@vitest/coverage-istanbul` 4.1.12 exists (published 2026-10-15, peer `vitest: 4.1.12` exactly, which matches the repo's Vitest). `@vitest/coverage-v8` 4.1.12 exists as well.
- Reported risk, workers-sdk issue #16349: with `@cloudflare/vitest-plugin` 1.4.3 and Istanbul coverage, warm-module inlining produced a 33.5 MB message against workerd's 32 MiB WebSocket limit on a project of about 2,200 modules.

**How this applies to the repo.** Coverage is unmeasurable today for a plain reason: no coverage provider package is installed and neither `vitest.config.js` nor the two Workers configs set `coverage`. The three configs also need separate runs, because the Node unit suite and the two workerd suites cannot share one provider decision.

**Adopt / do not adopt.**

- ADOPT: `@vitest/coverage-istanbul@4.1.12` with `coverage.provider: 'istanbul'`, explicit `coverage.include` for the source directories, and thresholds under a dedicated script (not in the default `test` command). Reason: it is the path both official sources agree on for the installed pool, and thresholds are documented for Istanbul.
- DO NOT install `@vitest/coverage-v8` while on the installed pool. Reason: the pool rejects it (changelog 0.14.2) and the Known issues page says it is unsupported.
- DEFER the V8 decision until after a migration to `@cloudflare/vitest-plugin` 1.4.3 or later, then run one Istanbul and one V8 report on the same commit and compare. Reason: the two official sources contradict each other and neither was verified by execution here.
- Measure before enabling Istanbul in CI. Reason: Istanbul raises memory use, and issue #16349 shows the instrumentation can exceed a workerd message limit on large projects.

### 1(d) Mutation testing

**Vitest built-in mutation testing: not found.**

- `https://vitest.dev/guide/mutation-testing` returned an HTTP error.
- The string "mutation" occurs zero times in `https://vitest.dev/guide/coverage`, `https://vitest.dev/config/coverage`, `https://vitest.dev/guide/cli.html`, `https://vitest.dev/guide/`, and the release posts for Vitest 4.0, 4.1 and 5.0.
- The Vitest experimental config page lists `openTelemetry`, `importDurations`, `viteModuleRunner`, `preParse` and `diagnostics`, with no mutation option.

Conclusion: there is no flag to name. The premise of a "Vitest 4 built-in mutation testing" feature is not supported by any official page checked.

**StrykerJS with Vitest 4: supported in general.**

- npm: `@stryker-mutator/vitest-runner` latest 10.1.1 (2026-10-23), peer `vitest: >=2.0.0`, `engines.node >=22.0.0`.
- Release notes index: "Adds support for Vitest 4" in runner 9.4.0 and a fix for Vitest 4.1 in 9.6.1. Upstream commit `3ba417d` "feat(vitest): support vitest v4 (#5360)" is dated 2025-11-21.
- Stryker vitest-runner page: `vitest.pool` accepts `threads | forks | vmThreads | vmForks` only; under Limitations, "Browser Mode is not supported". The runner also "Will disable code coverage reporting" and always uses per-test coverage analysis.
- Open risk: stryker-js issue #6210 reports that on Vitest 5.0.0 the per-test name filter matches nothing and every covered mutant survives. The repo is on Vitest 4.1.12, where the reporter measured correct results.

**Compatibility with `@cloudflare/vitest-pool-workers`: not documented and not tested.** The runner's pool list does not include the custom pool that `cloudflareTest()` provides, and its only stated exclusion is Browser Mode.

**Adopt / do not adopt.**

- DO NOT plan around a Vitest-native mutation flag. Reason: no evidence it exists.
- OPTIONAL, low priority: trial StrykerJS only against the Node unit suite (`vitest.config.js`), with a narrow `mutate` list. Reason: that suite runs in ordinary Vitest, which Stryker documents; the workerd suites do not.
- DO NOT run Stryker on `tests/do/**` or `tests/integration/**`, and not on this host in its current state. Reason: workerd compatibility is undocumented, and mutation runs repeat the whole suite many times.

### 1(e) Documented pitfalls for SQLite-backed Durable Objects in the Vitest integration

| Pitfall | Source | Applies to this repo |
| --- | --- | --- |
| Storage is isolated per file, shared within a file; cleanup can remove data a concurrent test still uses | isolation-and-concurrency page; known-issues | Yes. `tests/do/cardReplayDO.real.test.ts` and `tests/do/mockConformance.test.ts` already use distinct `idFromName` values per test. |
| `reset()` deletes D1 tables and migration history; must not run between concurrent tests | isolation-and-concurrency page | Yes. Not used today. Use it only in serial tests that re-create their schema. |
| A cursor resumed after an `await` may observe later writes, including uncommitted ones | SQLite storage API page | Yes. `sql.exec(...).toArray()` is used synchronously throughout `durableObjects/cardReplay/`. Keep it that way. |
| Bindings in a multi-statement `exec` apply to the last statement only; `BEGIN TRANSACTION` is rejected | SQLite storage API page | Yes. `schema.ts` has six multi-statement DDL blocks, all without bindings. A future `INSERT ...; INSERT ...` with bindings would bind only the last. |
| Fake timers do not change SQLite time functions such as `CURRENT_TIMESTAMP`, and do not trigger alarms | known-issues (dateModified 2026-11-30) | Low. No SQL-side time functions in the DO code. |
| Dynamic `import()` does not work inside `export default { ... }` handlers under `exports.default.fetch()` or inside DO event handlers | known-issues | Unchecked. Worth a grep before adding code-splitting. |
| Await all storage operations; consume response bodies; use `using` for RPC results | known-issues | Yes. Fire-and-forget writes (`recordTapRead(...).catch(...)`, `lnurlwHandler.ts:98-106`) are intentional, so tests must await their effect by polling, not by assuming completion. |
| `ctx.exports` inference fails for virtual modules and wildcard re-exports; fix with `additionalExports` | known-issues | Unchecked. `wrangler.toml` plus `scripts/sync-js-exports.mjs` suggest a non-trivial entrypoint. |
| Do each test file's Durable Object tests fail on repeated watch runs? Fixed in 0.12.12 (`SQLITE_CANTOPEN`) and 0.5.7 ("SQLite Durable Objects cannot be tested") | package changelog | Historical. The installed 0.23.0 contains the fixes. |
| `runInDurableObject` threw on 3xx responses; fixed in 0.13.5 | package changelog | Historical. |
| Error classes escaping the runtime: no official statement found. Issue #14736 reports one unhandled rejection per rejecting Durable Object RPC call; issue #9913 reports a watch-mode failure with `runInDurableObject` | GitHub issue titles only | Unverified on current versions. Assert on response bodies and statuses rather than on error classes. |
| Wrangler custom builds do not run under the pool (issue #9832); large `provide()` payloads fail silently (issue #9957) | GitHub issue titles only | Relevant if coverage or a harness change adds `provide/inject`. |
| Persist options: Miniflare documents `durableObjectsPersist` and `defaultPersistRoot` (`miniflare/README.md`, `miniflare/dist/src/index.d.ts:3316-3320`). The pool's `dist/` contains no reference to them | installed package | Unverified that the pool honours them. Do not depend on persisted DO state between test runs. |

## Part 2: Local Lightning regtest infrastructure on this host

Discovery was bounded: `/root/src` to depth 4 for compose files (318 compose files matching Lightning keywords), depth 5 for text files (53,014 files grepped for `clnrest`, `tbk`, `lnregtest`, `testing-bitcoin`). Paths deeper than that, or in other file types, may be missed.

### 2.1 Inventory

| Repo / path | Components | Normal start | Docker required | Maintenance | Suitable for a clnrest contract test? |
| --- | --- | --- | --- | --- | --- |
| `lightning-playground` (Amperstrand/lightning-playground, main `e16d0b01`, 2026-12-09): `scripts/cln-agent-lab/docker-compose.rebalance.yml` | `lncm/bitcoind:v28.0` (`-regtest`); `l1`, `l2`, `l3` = `elementsproject/lightningd:${XRB_CLN_IMAGE:-v26.06}` on regtest; `l1` runs with `--clnrest-port=3019` and a host-loopback `--clnrest-host` | `docker compose -f docker-compose.rebalance.yml up -d`, then fund by mining, `connect`, `fundchannel`, poll for `CHANNELD_NORMAL` (`scripts/cln-agent-lab/xrebalance-eval.sh:45-73`). `rigs/README.md:22` names it the "3-node regtest ring bring-up". Scripts take a rig gate first (`rig_gate`). | Yes | File last committed 2026-11-13; `rigs/lib/ring.py` 2026-11-12; artifacts dated 2026-11-08 to 2026-11-10 | YES. Best match: regtest and clnrest enabled. |
| `lightning-playground`: `docker/docker-compose.regtest.yml` | `lncm/bitcoind:v25.1`, `lukechilds/electrumx`, `cln` = `elementsproject/lightningd:v26.06` on regtest (no clnrest flags in this file), electrum swapserver, relay | Header: `docker compose -f docker/docker-compose.regtest.yml up -d bitcoind`, then mine with `bitcoin-cli -regtest`. The file calls itself "scaffold ... DRAFT". Makefile target `pytest-regtest` runs `tests_pyln/`. | Yes | File 2026-09-05; `tests_regtest/test_jit_channel.py` 2026-08-21. Its three containers (`regtest-bitcoind`, `regtest-electrumx`, `regtest-cln`) are running on the host now. | NO as is. No REST port is configured, and the running containers belong to another lane. |
| `lightning-playground`: `docker/docker-compose.regtest.eddy.yml` | `lncm/bitcoind:v25.1` and a three-node ring on image `eddy-cln:v26.06` (locally built), `--plugin-dir=/plugins` | Header: `docker compose -f docker/docker-compose.regtest.eddy.yml up -d bitcoind`, then `up -d` | Yes | File 2026-08-23 | NO. Depends on a locally built image. |
| `lightning-playground`: `docker/inr2-swapnet/*.yml`, `docker/eddy-cln/docker-compose.inr2.yml` | Signet and mutinynet stacks with clnrest on host loopback; built for the inr2 VPS | Not for this host | Yes | 2026-11 | NO. Signet and mutinynet, not regtest. |
| `lp2609-rig/compose.yml` + `driver.sh` | `lncm/bitcoind:v28.0`, two nodes on `elementsproject/lightningd:v26.06.9`, regtest, no clnrest | `driver.sh` (a one-off reproduction driver for issue LP-257) | Yes | Not a git repository | NO. Single purpose, no REST. |
| `/root/src/cln-rig` | Native rig: release tarball `clightning-v26.12rc1-...tar.xz`, `bin`, `venv`, run logs. 631 files mention regtest. | Covered by the `lightning-rig-probes` skill, whose reference is titled "CLN (native builds, no clnrest on the rig)" | No | Not a git repository | NO. The skill states the native rig has no clnrest. |
| `cln-stack` (Amperstrand/lightning, `8987f83`, 2026-10-13), `cln-pin-26.06.8`, `cln-master-*` | Core Lightning source trees with `plugins/rest-plugin`, `contrib/startup_regtest.sh`, `tests/test_clnrest.py` | Build from source | No | 2026-10-13 | NO for running. YES as the authoritative source for REST behaviour. |
| `cashu-cf` (Amperstrand/cashu-cf, `8f4ad9b2`, 2026-11-28) | Workers mint with a clnrest backend. `docs/CLNREST_SETUP.md` explains enabling the plugin and creating a rune. `test/e2e/harness/config.ts:26` declares `lightningMode: 'fakewallet' | 'regtest' | ...'`. | No compose file or Makefile target that starts a local CLN was found. Its e2e and live suites target deployed mints. | Unknown | Harness file 2026-08-16 | NO. Documentation to reuse, not infrastructure. |
| `cashu-audit` (Amperstrand/cashu-audit, `e765e5a`, 2026-12-10) | `conformance/run_matrix.py` creates invoices with `docker exec cln-swap-signet lightning-cli --network=signet invoice ...` | Against the signet stack | Yes | 2026-12-10 | NO. Signet. |
| `nostr-subswap-provider-cln/cln-testing-env/docker-compose.yml` (`e60de8b`, 2026-12-02) | Signet / mutinynet bitcoind and CLN | compose | Yes | 2026-12-02 | NO. Signet and mutinynet. |
| `plebank` (`ac86fc9`, 2026-11-30) | `src/lib/legacy/providers/CoreLightningProvider.js` (a clnrest client). No regtest files. | n/a | No | 2026-11-30 | NO. |
| `boltz-backend-3.12.1/regtest/docker-compose.yml` | Upstream Boltz regtest stack (LND, CLN, postgres, redis) | Its own scripts | Yes | 2025-12-20 | NO. Built for swap testing. |
| `eddy-lab/ring5/docker-compose.yml` | `polarlightning/bitcoind`, five `polarlightning/lnd` nodes | compose | Yes | Not in git | NO. LND only. |
| `tollgate`, `conwrt-bench`, `ops`, `amperstrand-ops`, `lnforward` | Only prose mentions of regtest (one to three files each) | n/a | n/a | 2026-11/12 | NO. |

Not found: any `tbk` (testing-bitcoin toolkit) or `lnregtest` usage; any `mintinfra` checkout; any regtest or clnrest content in `boltcard-rig` (a hardware rig). Two further directories, `lightning-playground-oc-lab` and `lp-boardwt`, contain the same compose file sets as `lightning-playground`; their relationship to it was not determined.

**Host state (read-only Docker queries, 2026-12-11).** Images already present: `elementsproject/lightningd:v26.06`, `elementsproject/lightningd:v26.12rc1`, `lncm/bitcoind:v25.1`. Idle snapshot of the running regtest lab: `regtest-bitcoind` about 3.9 MiB, `regtest-electrumx` about 10.6 MiB, `regtest-cln` about 16.4 MiB of memory, each under 0.2% CPU. No resource weight is stated in any compose file; the three-node rebalance stack was not measured. Other sessions' rigs are running on the same host (`nsc-*`, `frc-*`, `pecan-*`); none was touched.

### 2.2 What the `clnrest` adapter actually calls

- Route: the LNURL-withdraw callback `/boltcards/api/v1/lnurl/cb*` dispatches to `handleLnurlpPayment` (`routes/public.ts:27`). The callback URL is built in `handlers/withdrawHandler.ts:45`.
- Step 1 (`handlers/lnurlwHandler.ts:215`): a card configured with `payment_method: "clnrest"` is answered like `fakewallet`; no node call is made.
- Step 2 (`handlers/lnurlHandler.ts:181-224`), the only node call in the codebase (`utils/constants.ts:19` defines `CLN_REST_PAY_PATH = "/v1/pay"`):
  - Request: `POST {config.clnrest.host}/v1/pay`, headers `Content-Type: application/json` and `Rune: {config.clnrest.rune}`, body `{"bolt11": <pr>}`. No timeout is set. Only `host` and `rune` are read; the `protocol` and `port` fields in the type (`types/core.ts:10`) are not used.
  - HTTP 201 with `status === "complete"`: 200, `{"status":"OK","message":"Payment processed successfully"}`.
  - HTTP 201 with any other `status`: 202, `{"status":"ERROR","reason":"Payment not completed"}`.
  - Any other HTTP status: the same status is returned with `{"status":"ERROR","reason":"Payment failed with status <N>"}`.
  - Exception (network failure, or a body that is not JSON, since `response.json()` is unguarded): 500, `{"status":"ERROR","reason":"Payment request failed"}`.
- Existing tests: `tests/lnurlHandler.test.ts:126-205` covers success, an error response, a network error and missing config, all with a stubbed `fetch`. No test talks to a REST endpoint.

**What Core Lightning REST is documented to return** (pinned source tree `/root/src/cln-pin-26.06.8`):

- `plugins/rest-plugin/src/handlers.rs:491-531`: successful commands answer `201 CREATED`; lines 216-217 document 401 and 403.
- `plugins/rest-plugin/src/structs.rs:39-48`: errors map to 400 (bad request), 401 (unauthorized), 403 (forbidden), 404 (not found), 405 (method not allowed), 406, 413, 500.
- `doc/developers-guide/app-development/rest.md`: "If `clnrest-port` is not specified, the plugin will disable itself." "The POST method requires `rune` header for authorization." `--clnrest-host` defaults to loopback.
- `plugins/Makefile:156,296`: `clnrest` is in `RUST_PLUGIN_NAMES` and in `DEFAULT_TARGETS`, so it is built by default. CLN's own `doc/contribute-to-core-lightning/docker-images.md` runs the official image with `--clnrest-port` on regtest.

### 2.3 Minimal reuse path for a local contract test (recommended, not executed)

1. Copy `lightning-playground/scripts/cln-agent-lab/docker-compose.rebalance.yml` into the Worker repo as an opt-in test asset, with a unique compose project name, container names, volume names and ports. Reason: `clnlab-*` names and the REST port are in use by another repo's scripts, and shared-host rules require unique ports per rig.
2. Keep two nodes: `l1` (payer, with `--clnrest-port` and a host-loopback `--clnrest-host`) and `l2` (payee). Whether a single node can pay its own invoice was not verified; two nodes avoid the question.
3. Reuse the bring-up sequence proven in `xrebalance-eval.sh`: compose up, mine to fund, `connect`, `fundchannel`, poll for `CHANNELD_NORMAL`.
4. Create the rune with `lightning-cli createrune` restricted to `pay` (plus `invoice` on the payee if the test mints its own invoice). Set `clnrest.host` to the full base URL including the port.
5. Guard the run: read `getinfo` first and abort unless the network is `regtest`. Run only as an explicit script, never from `npm test`, `test:all` or `deploy`.
6. Contract matrix derived from the adapter branches and CLN's documented statuses: valid invoice (201, complete, expect 200); replay of the same invoice (non-201, expect the passthrough status and message); rune that lacks `pay` (expect 403 passthrough); invalid rune (expect 401 passthrough); stopped REST port (expect 500); malformed body (expect 500).
7. Do not reuse the running `regtest-*` containers, the signet/mutinynet compose files, `cashu-audit`'s signet matrix, or the native `cln-rig`.

## Part 3: Reference implementations for the cryptographic oracle

Methods: `git ls-remote` against the public repositories, GitHub REST API for commit dates and directory listings, npm not involved. Local clones were read with `rev-parse`, `log -1` and `hash-object` only.

| Artifact | Location | Pinned commit / version | Date | What it is an oracle for |
| --- | --- | --- | --- | --- |
| boltcard/boltcard (Go reference) | https://github.com/boltcard/boltcard. `docs/` listing verified: `DETERMINISTIC.md`, `SPEC.md`, `TEST_VECTORS.md`, `AN12196.pdf`, `NT4H2421Gx.pdf` | `main` HEAD `b8f11ecd63ce884eeaf0185d8ce1846960b64b5f`; latest tag `v0.4.0` -> `056a52e1ba95ddd44f575d6f40d21691aae33561` | 2026-08-19 ("Add maintenance notice and alternative link to README") | Protocol specification, deterministic key derivation, test vectors. Primary spec oracle. |
| boltcard/bolt-card-programmer (upstream) | https://github.com/boltcard/bolt-card-programmer | `master` HEAD `3efe2bdb75f2f4d1140e5e0ec28cd5d41aefeaef`; tag `v0.5.1` -> `7cd2deaa689681c192b5df8bbc6f895b2a2f12e6`; tags up to `0.7.0` and `v0.7.0-preview` | 2026-10-03 | Card programming and key provisioning reference. |
| Amperstrand/bolt-card-programmer (fork) | https://github.com/Amperstrand/bolt-card-programmer; local clone `/root/src/bolt-card-programmer` | `561e3e9ceb1db2cb46be16101e1f6b3d2e1073fd` (local HEAD = remote HEAD), describe `v0.5.1-17-g561e3e9` | 2026-10-19 | Same, plus a vendored conformance copy at `tests/conformance/ntag424-vectors/vectors.json`. |
| lnbits/boltcards | https://github.com/lnbits/boltcards | `main` HEAD `49b5bab642f357ba534778526ba710ac89130c8d`, which is tag `v1.2.1` | 2026-11-10 | Second independent server implementation of the boltcards protocol. No local clone; contents not inspected. |
| Amperstrand/ntag424-vectors | https://github.com/Amperstrand/ntag424-vectors; local clone `/root/src/ntag424-vectors` | tag `vectors-v1` -> `78410f8765ef9cebfce8c7c86b5eeec87007354a` (local HEAD). Remote `main` HEAD `f8403f0e07c201e06375e676f3aa56adf8a4760a` | tag commit 2026-10-19; `main` HEAD 2026-11-20 | Canonical cross-language vectors (`vectors.json`): AES-CMAC, SDM, key derivation. |
| Amperstrand/ntag424-crypto | https://github.com/Amperstrand/ntag424-crypto; local clone `/root/src/ntag424-crypto` | Worker pins `github:Amperstrand/ntag424-crypto#v1.4.0` (`package.json:24`); tag `v1.4.0` -> `436d9074be9cf02bbb1f44370bc0a76dbe8119cb`, equal to the tarball commit in `pnpm-lock.yaml`. Local HEAD `aee249371ff328eda927e14daf1c86f44bb1bda6` (`v1.4.0-8`). Remote `main` HEAD `eb88d8c8294bbdaf404a4ca4c6de246844a3e0e3` | tag: date not captured, on or before 2026-10-19; `main` HEAD 2026-11-20 | The TypeScript implementation the Worker runs. It is code under test, not an independent oracle. |
| Amperstrand/bolty-rs | https://github.com/Amperstrand/bolty-rs; local clone `/root/src/bolty-rs` | `476ac34693958e31563c0445ccc08970df99e176` (local HEAD = remote HEAD). No release tags; describe `archive/2026-10-28/test_hce-card-registry-170-g476ac34` | 2026-11-27 | Independent Rust implementation. Ships `spec/docs/DETERMINISTIC.md`, `spec/docs/TEST_VECTORS.md`, `tests/fixtures/ntag424-vectors/vectors.json`. |
| NXP AN12196 | https://www.nxp.com/docs/en/application-note/AN12196.pdf | Rev. 2.0 (revision history: v.2.0 supersedes v.1.9 of 19 August 2024) | 4 March 2025 | Vendor oracle for SDM, SUN messaging, PICC data and key derivation. |
| RFC 4493, The AES-CMAC Algorithm | https://www.rfc-editor.org/info/rfc4493 | Informational; `obsoleted_by`, `updated_by` and `updates` all empty in the RFC Editor metadata | 2006-06-30 | AES-CMAC algorithm and its section 4 test vectors. |

**Pin integrity in this checkout.**

- `tests/conformance/ntag424-vectors/vectors.json` has SHA-256 `522cab963c3f7db1ab9249c0d4e207b43abc0b4061323fd5c55755959a4ff65f` and git blob `e4fb38d70f74050bf117df3a43813a2cd98b0c97`.
- That blob equals the file at local tag `vectors-v1` and equals the file on remote `main` (GitHub API, 35,572 bytes). The vendored vectors are current.
- `tests/conformance/ntag424-vectors/LOCK` records "upstream commit: 3c35b1ead9cd560bd7f526c943706c2b2e8d8ebd". That commit exists in the local clone (2026-08-31, "Add 30 cross-impl audit vectors") and predates the `vectors-v1` tag commit. Content is identical; the recorded commit is older than the tag.
- The local `ntag424-vectors` and `ntag424-crypto` clones do not contain the current remote `main` commits.

## Recommendations for the campaign (ordered by value)

1. **Migrate to `@cloudflare/vitest-plugin`.** The installed `@cloudflare/vitest-pool-workers` 0.23.0 is deprecated on npm and "will not receive future updates". The docs say the rename keeps "other APIs and Vitest options" unchanged, the plugin peers `vitest ^4.1.0 || ^5.0.0`, and the repo's three configs already use `cloudflareTest()` with the documented option names. Do it as an isolated change with a full `test:all` run, which could not be done here.
2. **Make coverage measurable with Istanbul.** Add `@vitest/coverage-istanbul@4.1.12`, set `provider: 'istanbul'` and `coverage.include` per config, and put thresholds in a separate script. On the installed pool this is the only documented working provider.
3. **Pilot `createTestHarness()` for the Playwright suite.** It is the documented replacement for a shared `wrangler dev`, it is already in the installed Wrangler, and the official Playwright fixture gives one server per worker. Keep `workers: 1` until memory is measured on this host.
4. **Add an opt-in regtest contract test for the `clnrest` adapter.** Reuse the rebalance compose as a template with unique names and ports, two nodes, a `pay`-only rune, a `regtest` guard, and the six-case matrix in section 2.3. It closes the only untested external boundary in the payment path.
5. **Fix the vector LOCK provenance.** Record tag `vectors-v1` at `78410f8765ef9cebfce8c7c86b5eeec87007354a` (or remote `main` at `f8403f0e...`) instead of the older `3c35b1e...`. Content is unchanged, so this is a provenance correction only.
6. **Adopt the SQLite review rules from 1(e).** No bindings in multi-statement `exec`, synchronous cursor consumption, JavaScript time passed as a parameter, no dynamic `import()` in DO or default-export handlers, no reliance on KV freshness in local tests.
7. **Record the oracle pins in one place.** Go reference `b8f11ec` (tag `v0.4.0` at `056a52e`), vectors `vectors-v1` at `78410f8`, crypto `v1.4.0` at `436d907`, bolty-rs `476ac34`, AN12196 Rev. 2.0, RFC 4493.
8. **Treat mutation testing as optional.** If wanted, trial StrykerJS on the Node unit suite only. There is no Vitest-native feature to wait for.
9. **Do not adopt now:** `@cloudflare/test-server` / `cf build` (0.1.x, experimental), `isolatedStorage` or `singleWorker` (removed), `unstable_dev` (deprecated), `--x-mt` (not found), `@vitest/coverage-v8` on the installed pool (rejected).

## Could not verify

- Any statement by execution. No tests, builds, installs or containers were run, by task constraint.
- Whether V8 coverage works with Workers tests. The Known issues page (2026-11-30) says no; the plugin changelog (1.4.0, 2026-10-08) says yes. The `/vitest-integration/coverage/` page could not be retrieved.
- That `createTestHarness()` works with this repo's `wrangler.toml`, `scripts/sync-js-exports.mjs` and `tests/e2e/auth.setup.ts`. The installed Wrangler only proves the API exists.
- That concurrently running `createTestHarness()` instances have fully independent storage. The docs say each harness "wraps Miniflare" and that `reset()` recreates storage; per-instance isolation is inferred, not stated.
- Anything about `@cloudflare/test-server` beyond its docs and npm metadata. It is not installed.
- That Vitest has no built-in mutation testing anywhere. Absence was shown only for the pages listed in 1(d).
- StrykerJS against workerd-run suites.
- The `--x-mt` flag: not in the official `wrangler dev` page or the installed Wrangler types.
- That the pool honours `miniflare.durableObjectsPersist` or `defaultPersistRoot`.
- Current behaviour of GitHub issues #14736, #9913, #5825, #9832, #9957 and #16349. Only titles, snippets and old changelog entries were read.
- Which HTTP status `clnrest` returns for each failed `/v1/pay` command (insufficient funds, expired invoice, unknown invoice). Only the generic error-to-status mapping was located in the pinned source.
- That the official `elementsproject/lightningd:v26.06` image loads `clnrest` by default. Inferred from CLN's own Docker documentation and from the compose files that pass `--clnrest-port`; not run.
- Whether a single CLN node can pay its own invoice through `/v1/pay`.
- The resource weight of the three-node rebalance stack. Only idle figures for the three running lab containers were read.
- Whether the running `regtest-*` containers belong to another session. Assumed so; not touched.
- The relationship of `lightning-playground-oc-lab` and `lp-boardwt` to `lightning-playground`.
- The revision of `docs/AN12196.pdf` vendored in boltcard/boltcard, and whether bolty-rs's `spec/docs/*.md` match the Go repository's copies. Not diffed.
- The contents of lnbits/boltcards (no local clone).
- RFC 4493 errata. The metadata shows no errata URL; the errata database was not cross-checked.
- Dates of local `ntag424-crypto` tag `v1.4.0` and of remote `main` commits beyond what the GitHub API reported.
- Which version undated Cloudflare pages describe.
- Regtest infrastructure outside the search bounds (deeper than depth 4-5, other file types, other directories than `/root/src`).
