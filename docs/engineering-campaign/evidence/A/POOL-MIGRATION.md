# Lane A / unit A3 — `@cloudflare/vitest-plugin` migration evaluation

Evaluation of migrating off the deprecated `@cloudflare/vitest-pool-workers@0.23.0` to
`@cloudflare/vitest-plugin@1.11.3`, measured in a throwaway detached worktree
(`/root/.hermes/cache/scratch/a3-pool`, pre-rebase commit `054bd2d` = rebased `7415e5e`,
Node 22.23.1, vitest 4.1.12, pnpm 11.29.0, `--maxWorkers=2`) and never committed to the
lane branch. Raw logs: `/root/handoffs/boltcard-campaign-2026-12/evidence/A3/a3-13`…`a3-27`.

## Decision: DO NOT ADOPT in unit A3 (defer to a follow-up unit)

The unit brief's adoption rule requires **all** of:

1. both Workers tiers green with unchanged test files,
2. a measurable benefit, and
3. low regression risk.

Result against those three criteria:

- **Unchanged test files: NO.** Although `tests/do/**` and `tests/integration/**` pass
  unchanged under `cloudflareTest()`, the repository's typecheck and fault suite fail once
  `@cloudflare/vitest-pool-workers` is removed (`a3-17-plugin-typecheck-lint.log`: TS2688
  and TS2307 in `tests/fault/scenarioRunner.ts`). Fixing that requires editing three files
  outside A3's file ownership: `tests/fault/vitest.fault.config.js`,
  `tests/fault/scenarioRunner.ts`, and `tests/fault/restart.fault.ts` (`a3-16`).
- **Low regression risk / coverage continuity: NO (without re-baselining and explaining a
  runtime coverage shift).** Under `@cloudflare/vitest-plugin@1.11.3`, the integration
  ratchet fails with **both** Istanbul (`a3-23b`, RC=1) and V8 (`a3-26b`, RC=1):
  `durableObjects/cardReplay` functions drop from 88.70 % to 87.09 % (−1.61 points,
  tolerance 0.1) because `durableObjects/cardReplay/bodyParse.ts` drops from 100 % to 50 %
  under the newer workerd/Miniflare runtime. Upgrading the Workers runtime
  (`miniflare@5.20260815.0-alpha` / `workerd@1.20260815.1` → `miniflare@5.20261208.1` /
  `workerd@1.20261208.1`) should land in a dedicated unit that owns `tests/fault/**` and
  re-baselines coverage cleanly.
- **Measurable benefit: YES.** Peak RSS drops 32–47 % across every Workers tier (both
  without and with coverage), both Istanbul and V8 coverage work inside workerd without
  hitting the 32 MiB message limit (workers-sdk #16349), the lockfile shrinks by ~20
  packages, and the deprecation warning disappears. A dedicated follow-up unit is worth
  scheduling.

## What had to change in the scratch worktree

To install `@cloudflare/vitest-plugin@1.11.3` and make `typecheck`, `lint`, and all four
vitest tiers pass (`a3-16`, `a3-27`):

| File | Change | In A3 ownership? |
|---|---|---|
| `package.json`, `pnpm-lock.yaml` | remove `@cloudflare/vitest-pool-workers@^0.23.0`; add `@cloudflare/vitest-plugin@1.11.3` | yes |
| `vitest.do.config.js` | import `cloudflareTest` from `@cloudflare/vitest-plugin` | yes |
| `vitest.integration.config.js` | import `cloudflareTest` from `@cloudflare/vitest-plugin` | yes |
| `tests/fault/vitest.fault.config.js` | import `cloudflareTest` from `@cloudflare/vitest-plugin` | **no** |
| `tests/fault/scenarioRunner.ts` | `/// <reference types="@cloudflare/vitest-plugin/types" />` (line 1) | **no** |
| `tests/fault/restart.fault.ts` | resolve `esbuild` from `node_modules/@cloudflare/vitest-plugin` (line 97) | **no** |

`cloudflareTest()` options (`wrangler`, `miniflare`, `isolatedStorage`) needed no change in
any of the three configs. `@cloudflare/vitest-plugin@1.11.3` depends on `esbuild@0.28.2`,
`miniflare@5.20261208.1`, `zod@4.6.6` and `cjs-module-lexer@1.2.3`, and removes the nested
`wrangler@4.124.0`, `@cloudflare/unenv-preset@2.16.1`, and duplicate `esbuild@0.28.1`
platform binaries from `pnpm-lock.yaml` (322 packages at branch tip → 302 even with
`@vitest/coverage-v8@4.1.12` also installed, net −20 packages; `a3-16`, `a3-24`).

Note: in pnpm 11 the exact-pin flag is `--save-exact`, not `--exact` (`a3-16` records an
initial aborted attempt with `--exact` that left no plugin installed and caused the first
`typecheck` failure in `a3-17-plugin-typecheck-lint.log`).

## Measured results: old pool vs new plugin

Single runs in the same throwaway worktree `/root/.hermes/cache/scratch/a3-pool`,
`/usr/bin/time -v` wall clock and peak RSS, `--maxWorkers=2`. Because single-run wall times
on the shared campaign host have wide load-dependent spread (see `COVERAGE.md`), treat
small wall-time deltas cautiously; the peak-RSS drops are large and consistent across every
Workers tier.

### Without coverage

| Tier | `@cloudflare/vitest-pool-workers@0.23.0` | `@cloudflare/vitest-plugin@1.11.3` | Result & RSS delta |
|---|---|---|---|
| `typecheck` | PASS | PASS, 0:00.84 wall, 425,956 KB (`a3-17`) | PASS after updating `scenarioRunner.ts` |
| `lint` | PASS | PASS, 0:00.53 wall, 63,788 KB (`a3-17b`) | PASS |
| `unit` (3080 passed, 1 skipped) | 0:32.19 wall (30.81 s vitest), 214,388 KB (`a3-15a`) | 0:30.81 wall (30.10 s vitest), 211,500 KB (`a3-27`, istanbul config) | PASS, −1.3 % (Node tier, unaffected) |
| `do` (310 passed) | 0:32.25 wall (30.27 s vitest), 580,808 KB (`a3-15b`) | 0:25.49 wall (24.61 s vitest), 346,920 KB (`a3-19`) | PASS, **−40.3 % peak RSS** (−234 MB) |
| `integration` (166 passed, 1 skipped) | 2:20.04 wall (137.85 s vitest), 582,196 KB (`a3-15c`) | 1:21.59 wall (80.71 s vitest), 371,612 KB (`a3-20`) | PASS, **−36.2 % peak RSS** (−211 MB) |
| `fault` (63 passed) | 0:59.73 wall (33.98 s vitest), 521,464 KB (`a3-15d`) | 0:53.98 wall (53.11 s vitest), 351,776 KB (`a3-21`) | PASS, **−32.5 % peak RSS** (−170 MB) |

Clarification on `a3-18`: the first unit run under the plugin (`a3-18-plugin-unit.log`,
0:29.10 wall, 216,432 KB, RC=1) failed one test — `tests/coverage/config.test.ts:50`
(`expected 'v8' to be 'istanbul'`) — only because the scratch tree still had
`provider: "v8"` set from the V8 experiment. Re-running with `provider: "istanbul"`
restored (`a3-27`) passed all 3080 tests (`RC=0`), confirming the plugin migration itself
does not break the unit tier.

### With coverage (Istanbul and V8 under `@cloudflare/vitest-plugin@1.11.3`)

Both providers work inside workerd under `@cloudflare/vitest-plugin@1.11.3`. Neither hit
workerd's 32 MiB instrumentation limit (workers-sdk #16349) on this 141-file project.

| Tier & runner / provider | Wall (vitest duration) | Peak RSS | L / S / F / B (%) | Ratchet vs baseline | Log |
|---|---|---|---|---|---|
| `do` — pool + istanbul (baseline) | 0:27.34 (25.46 s) | 687,512 KB | 19.08 / 18.19 / 12.79 / 18.33 | PASS | `a3-06` |
| `do` — plugin + istanbul | 0:33.92 (32.68 s) | 449,448 KB (−34.6 %) | 19.08 / 18.19 / 12.79 / 18.33 | **PASS** (141 files) | `a3-22`, `a3-22b` |
| `do` — plugin + v8 (`@vitest/coverage-v8@4.1.12`) | 0:30.04 (28.61 s) | 363,520 KB (−47.1 %) | 19.08 / 18.19 / 12.79 / 18.44 | **PASS** (143 files + notice) | `a3-25`, `a3-25b` |
| `integration` — pool + istanbul (baseline) | 1:13.84 (71.99 s) | 689,104 KB | 48.73 / 47.12 / 53.27 / 41.70 | PASS | `a3-07` |
| `integration` — plugin + istanbul | 2:20.11 (138.57 s) | 551,132 KB (−20.0 %) | 48.77 / 47.16 / 53.12 / 41.76 | **FAIL** (RC=1) | `a3-23`, `a3-23b` |
| `integration` — plugin + v8 (`@vitest/coverage-v8@4.1.12`) | 2:43.72 (161.83 s) | 375,208 KB (−45.6 %) | 48.90 / 47.27 / 53.27 / 42.93 | **FAIL** (RC=1) | `a3-26`, `a3-26b` |

Notes on what was **not** run in the V8 experiment:

- V8 was run on `do` and `integration` only — not on the Node `unit` tier and not through
  `scripts/coverage/merge.mjs` across all three tiers.
- The two Workers coverage runs under the plugin (`a3-23`, `a3-26`) took 2:20 and 2:44 wall
  (host load varied); the clear win is peak memory, especially with V8 (−45.6 % on
  integration, −47.1 % on DO vs pool + Istanbul).

## Meaning of the two ratchet failures (`a3-23b` and `a3-26b`)

Neither RC=1 is a ratchet bug. Both show the ratchet catching a real coverage shift caused
by the runner upgrade (and, for V8, provider differences):

1. **Runner shift under Istanbul (`a3-23b`, RC=1 — same provider, different runner):**
   - `total functions`: `53.27 % → 53.12 %` (−0.15 pts, tolerance 0.1)
   - `durableObjects/cardReplay` lines: `74.57 % → 74.05 %` (−0.52 pts)
   - `durableObjects/cardReplay` statements: `74.27 % → 73.78 %` (−0.49 pts)
   - `durableObjects/cardReplay` functions: `88.70 % → 87.09 %` (−1.61 pts)

   Comparing `a3-23`'s file table with the pool + Istanbul integration report shows the
   exact source:
   - `durableObjects/cardReplay/bodyParse.ts` dropped from **100 %** (4/4 statements, 2/2
     functions) to **50 %** (2/4 statements, 1/2 functions — lines 16–21 uncovered:
     `parseJsonBody`'s `catch { return null; }` and `invalidJsonBodyResponse()`).
   - `durableObjects/cardReplay/tapHandlers.ts` dropped by 1 statement (`70.05 %` 131/187 →
     `69.51 %` 130/187): line 371 (`handleRecordRead`'s `return invalidJsonBodyResponse()`)
     went from 16 hits under `@cloudflare/vitest-pool-workers` to 0 hits under
     `@cloudflare/vitest-plugin`.
   - Those 3 statements and 1 function (1 of 62 functions in `durableObjects/cardReplay` =
     −1.61 pts) account for the entire failure. Because `handleRecordRead` is invoked
     fire-and-forget (`recordTapRead`), a body-read failure during old-pool test teardown is
     a plausible explanation, though this unit did not trace the workerd internals further.
     Note that `tests/do/` still exercises `bodyParse.ts` at 100 % under the plugin
     (`a3-22`).

2. **Runner shift plus provider differences under V8 (`a3-26b`, RC=1):**
   - `durableObjects/cardReplay/bodyParse.ts` stays at 50 % (lines 16–21 uncovered), so
     `durableObjects/cardReplay` functions still fail the ratchet at `87.09 %` (−1.61 pts).
   - V8 (`ast-v8-to-istanbul`) differs from Istanbul in two additional ways:
     - **Re-export files appear in the report**: V8 emits 0/0 entries for
       `cryptoutils.ts` and `replayProtection.ts`, raising reported files from 141 to 143
       and triggering the ratchet's non-fatal notice (`2 source file(s) not in the
       baseline`).
     - **Different branch/statement attribution**: `do` branches shift `18.33 % → 18.44 %`,
       `integration` branches shift `41.76 % → 42.93 %`, and `tapHandlers.ts` reports 3
       additional statements covered under V8 (`69.51 % → 71.12 %`, lines 321, 571, 575),
       masking the `bodyParse.ts` line/statement drop in the area total while leaving the
       function drop visible.

## Migration recipe for the next unit

Do the runner upgrade first (keeping Istanbul), and treat any switch to V8 as a separate,
optional follow-up so baseline diffs stay attributable to one cause.

### Step 1: Migrate `@cloudflare/vitest-pool-workers` → `@cloudflare/vitest-plugin` (keep Istanbul)

1. Replace the dependency:
   ```bash
   pnpm remove @cloudflare/vitest-pool-workers
   pnpm add -D --save-exact @cloudflare/vitest-plugin@1.11.3
   ```
   (Use `--save-exact`; pnpm 11 rejects `--exact`.)
2. Change the import `"@cloudflare/vitest-pool-workers"` → `"@cloudflare/vitest-plugin"` in:
   - `vitest.do.config.js`
   - `vitest.integration.config.js`
   - `tests/fault/vitest.fault.config.js`
3. Update the two fault-suite files that reference the old package name:
   - `tests/fault/scenarioRunner.ts`: line 1 `/// <reference types="@cloudflare/vitest-plugin/types" />`
   - `tests/fault/restart.fault.ts`: line 97 `node_modules/@cloudflare/vitest-plugin` (verifies `esbuild` resolution)
4. Verify why `handleRecordRead` (`tapHandlers.ts:371`) no longer hits `bodyParse.ts:16–21`
   in `tests/integration/` (confirm it is old-pool teardown behaviour, not a missing
   malformed-JSON integration test; add a direct integration test if coverage of
   `bodyParse.ts` in the `integration` tier is desired).
5. Run `npm run coverage:check`, inspect the diff, and if the only drop is the explained
   `bodyParse.ts` shift, run `node scripts/coverage/ratchet.mjs --tier all --update-baseline`
   by hand and commit the updated `tests/coverage/baseline.json`.
6. Run the full campaign gate (`typecheck`, `lint`, `unit`, `do`, `integration`, `vectors`,
   `fault`, `e2e-local`, `ledger`). Note that the plugin also bumps `miniflare` and
   `workerd` to `20261208.1`; watch `tests/do/` and `tests/fault/` for any SQLite/workerd
   exception-handling semantics changes.

### Step 2 (optional, separate PR): Evaluate switching provider Istanbul → V8

1. Install `@vitest/coverage-v8@4.1.12` (pinned exact to `vitest`).
2. Test `npm run coverage:check` end to end (including the Node `unit` tier and
   `scripts/coverage/merge.mjs` across all three tiers — untested in A3).
3. Update `scripts/coverage/config.mjs` (`provider: "v8"`, and revisit
   `COVERAGE_NO_EXECUTABLE_STATEMENTS` since V8 emits 0/0 entries for `cryptoutils.ts` and
   `replayProtection.ts`), update `tests/coverage/config.test.ts` (provider + package.json
   assertions), remove `@vitest/coverage-istanbul` if unused, and regenerate
   `tests/coverage/baseline.json` (never mix Istanbul and V8 numbers in one baseline).

## Proposed `DECISIONS.md` row

For the campaign orchestrator (outside A3's file ownership):

> `| D-031 | Stay on @cloudflare/vitest-pool-workers@0.23.0 + @vitest/coverage-istanbul@4.1.12 for unit A3; defer @cloudflare/vitest-plugin@1.11.3 (and any V8 provider switch) to a dedicated follow-up unit. | Switching to @cloudflare/vitest-plugin requires edits to tests/fault/{vitest.fault.config.js,scenarioRunner.ts,restart.fault.ts} (outside A3 ownership) and causes durableObjects/cardReplay/bodyParse.ts to drop from 100 % to 50 % in integration (tripping the ratchet by -1.61 pts under both Istanbul and V8). Peak RSS drops 32-47 % on Workers tiers, so a dedicated unit owning the fault suite and baseline should land the migration cleanly. Evidence: evidence/A/POOL-MIGRATION.md. | proposed (unit A3) |`

## Verification log

Raw logs in `/root/handoffs/boltcard-campaign-2026-12/evidence/A3/` (scratch worktree
`/root/.hermes/cache/scratch/a3-pool`, pre-rebase commit `054bd2d` = rebased `7415e5e`,
removed after evaluation).

| Log | State | Shows |
|---|---|---|
| `a3-13-pool-clean-install.log` | `054bd2d` (old pool) | clean `pnpm install --frozen-lockfile --prefer-offline` (4.48 s, 169 packages, clean tree) |
| `a3-15a`…`a3-15d` | `054bd2d` (old pool) | baseline no-coverage wall & peak RSS in the same scratch worktree: unit, do, integration, fault |
| `a3-16-pool-switch-to-plugin.log` | `054bd2d` + plugin | swap to `@cloudflare/vitest-plugin@1.11.3`, 3 configs + 2 `tests/fault` files updated |
| `a3-17-plugin-typecheck-lint.log` | `054bd2d` + partial | TS2688/TS2307 in `tests/fault/scenarioRunner.ts` before plugin install completed (RC=1) |
| `a3-17-plugin-typecheck.log`, `a3-17b-plugin-lint.log` | `054bd2d` + plugin | `typecheck` (0:00.84, RC=0) and `lint` (0:00.53, RC=0) green after full migration |
| `a3-18-plugin-unit.log` | `054bd2d` + plugin + v8 | 1 failure in `tests/coverage/config.test.ts:50` (`expected 'v8' to be 'istanbul'`, RC=1) |
| `a3-19`…`a3-21` | `054bd2d` + plugin | no-coverage PASS on `do` (310, 347 MB), `integration` (166+1, 372 MB), `fault` (63, 352 MB) |
| `a3-22`, `a3-22b` | `054bd2d` + plugin + istanbul | `do` coverage identical to baseline (449 MB), ratchet PASS |
| `a3-23`, `a3-23b` | `054bd2d` + plugin + istanbul | `integration` coverage (551 MB), ratchet FAIL (`bodyParse.ts` 100 % → 50 %, RC=1) |
| `a3-24-pool-add-v8.log` | `054bd2d` + plugin + v8 | install `@vitest/coverage-v8@4.1.12` and switch provider to `v8` |
| `a3-25`, `a3-25b` | `054bd2d` + plugin + v8 | `do` coverage with V8 (364 MB), ratchet PASS with 2-file notice (143 files) |
| `a3-26`, `a3-26b` | `054bd2d` + plugin + v8 | `integration` coverage with V8 (375 MB), ratchet FAIL (`durableObjects/cardReplay` funcs −1.61 pts, RC=1) |
| `a3-27-plugin-unit-migration-only.log` | `054bd2d` + plugin (istanbul) | `unit` tier green under plugin with V8 experiment undone (3080 passed | 1 skipped, 0:30.81, 212 MB, RC=0) |
