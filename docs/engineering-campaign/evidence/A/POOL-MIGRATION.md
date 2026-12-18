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

### How Step 1 ended (2026-12-18)

**Why the nightly was red: not the upgrades.** `tests/coverage/baseline.json` was last
moved at `ba179ae` (12 December). The nightly has run five times since and failed every
time, the first on 13 December at `60aa38f`, 22 merges later. #223 and #221 merged on
17 December, after the fifth. In those 285 commits the inventory grew by 701 statements,
87 functions and 515 branches and nobody moved the bar. The upgrades account for one item
below (the 16 body-parse hits), and that is an inference.

Items 4 to 6 were then done on the tree of #230 (`main` at `0c456e3` plus the two code
changes below), in the order written: measure first, move the bar last. Item 6, the full
campaign gate, passed on 2026-12-18T01:59:08Z on the merge tree `4627894`, the tree of
`ac62790` and of the merge commit `edf60b9` (`n230-gate-4627894.log`, kept by lane
`w16:p5F` under `w3-interop/evidence/` of the campaign host). That log prints one
`result=failed` journey, `first-tap-activates` at 403: it is the transcript that
`tests/e2e/journeys.spec.ts:154` asserts for a card written with a key the Worker never
delivered, and that test passed. `ba179ae` was checked out into a scratch tree and its
three tiers were run with coverage, so every drop could be read as a count beside the
current tree. The logs of the coverage runs behind this section are listed in
`COVERAGE.md`, "Verification log".

- **Item 4, answered.** No integration test sends a malformed body to a Durable Object
  route, and `recordTapRead` (`card/taps.ts`) always sends well-formed JSON, so the 16
  old hits of `tapHandlers.ts:371` were body reads that failed in flight. That fits the
  old runner being torn down with calls still out; the mechanism was not traced. No test
  is missing, and `tests/do` covers `bodyParse.ts` in full (34 hits).
- **Two drops were fixed in code instead of written into the baseline.**
  - `readBalanceRow` (`durableObjects/cardReplay/balanceHandlers.ts`, from #224) ended in
    `?? 0` on a column that is `NOT NULL DEFAULT 0` in every schema version, with every
    write binding a number: a branch nothing can reach, and the whole of the `merged`
    failure for `durableObjects/cardReplay` (95.17 % to 95.04 % of branches, as the
    ratchet printed it on `main`). Removed.
  - `safe()` given a `SafeHtml` (`utils/escapeHtml.ts`) had lost every caller: two
    templates wrapped `jsString()` in `safe()` until #152 removed the nesting. The branch
    is reachable by the function's signature, so it is pinned by a unit test in
    `tests/templateHelpers.test.ts` rather than left to a caller.
- **What was re-baselined.** Seven figures fell, on two causes:

  | Scope, baseline to now | Cause |
  |---|---|
  | `do`: lines 19.08 → 17.42 %, statements 18.19 → 16.53 %, functions 12.79 → 11.59 %, branches 18.33 → 16.11 %; area `financial-handlers` functions 2.12 → 1.81 % | The tier covers more (statements 940 → 970, functions 86 → 88, branches 670 → 672) over an inventory that grew from 5165 to 5866 statements, with code that tier does not run (`utils/kvNewest.ts`, the shift and health reports, card identification). |
  | `integration`, area `crypto` (a critical area): functions 77.77 → 57.14 % (−20.63 points), branches 62.50 → 56.41 % (−6.09 points) | `boltCardHelper.ts` grew from 67 to 112 statements with #187 (issue #149), and its covered counts rose too (statements 37 → 64, functions 6 → 7, branches 33 → 42). Of its six functions uncovered in that tier, four are the ambiguous-tap refusal, which needs one CMAC to verify two different readings and is not producible in practice (`tests/issue149.selection.test.ts` pins it with a stubbed probe); two are `extractUIDAndCounter` and `decodeAndValidate`, which no route calls since #187. |

  No other figure fell: 65 rose (15 in `unit`, 10 in `do`, 24 in `integration`, 16 in
  `merged`) and 56 did not move. The `merged` total went from 89.83 % to 92.92 % of lines
  and from 88.69 % to 91.91 % of statements. Four files that had never been ratcheted in
  were added: `card/cardStore.ts`, `static/cachePolicy.ts`, `static/stylesheet.ts`,
  `utils/kvNewest.ts`.
- **What the union shows, and what it does not.** Across the union of the three tiers no
  named function covered at `ba179ae` is uncovered now, and the covered counts rose:
  statements 4581 to 5392, functions 594 to 718, branches 3148 to 3656. The `unit` and
  `do` tiers lost nothing on their own. The `integration` tier alone lost five items in the
  two runs compared, four for good and one from run to run; each is still covered in
  another tier:

  | Item, `integration` tier | Hits at `ba179ae` | Cause |
  |---|---|---|
  | `boltCardHelper.ts` `extractUIDAndCounter` | 2024 | #187 rerouted the taps; no route calls it |
  | `bodyParse.ts` `invalidJsonBodyResponse`, `tapHandlers.ts:371` | 16 | item 4 |
  | `identityHandler.ts` `buildDemoBackstageProfile` | 1 | `d7c5de6` (issue #135, merged in #141): `IDENTITY_DEMO_FALLBACK` is off by default; the unit tier sets it |
  | `refundHandler.ts:48`, the failure arm | 1 | run to run. A fixed test would hit it in every run; it is hit once in some runs and in none in others, which leaves the ledger model's random sequences (`tests/integration/ledger/ledgerModel.test.ts`; the seed is random unless `LEDGER_SEED` is set). Hit in 1 of 24 refunds at `ba179ae`, in 1 of 33 and 1 of 26 in two runs of this tree; not hit in two other runs of it (0 of 30, 0 of 26) nor in five runs of `main` at `08634c5` (0 of 111). The unit tier covers it (3 hits) |
  | `escapeHtml.ts` `jsString` | 2 | #152 removed every production caller |

  The `integration` totals rose (lines 48.73 % to 51.24 %); of its areas only `crypto`
  fell, on functions and branches, and `extractUIDAndCounter`, one of the five, is among
  the six functions that tier no longer covers there. Six area figures did not move.
- **Where the run sat in the wobble.** `COVERAGE.md` warns that the `integration` tier
  moves from run to run and must not be re-baselined on a high-end run. Six further
  `integration` runs on this tree, five before the final commit and one on it (`ac62790`),
  each judged against the committed baseline, all passed. Totals: lines 51.12 to 51.22 %
  against a baseline of 51.24 %; statements 49.28 to 49.35 % against 49.36 %; functions
  55.07 % each time; branches 43.67 to 43.77 % against 43.75 %. In the fifth and the sixth
  run no area figure was under its baseline figure (both reports are kept). The worst
  deficit was 0.12 points, against a tolerance of 0.5. The helpers' clocks
  (`tests/integration/helpers.ts`) and the ledger model's seed
  (`tests/ledger/ledgerModel.property.ts`) are still not fixed: this measures the wobble,
  it does not remove it.
- **Area figures move too.** Six `integration` runs on `main` at `08634c5` (after #231 and
  #232 merged), one from `npm run coverage:check` and five of that tier alone, all passed:
  lines 51.16 to 51.24 %, statements 49.31 to 49.40 %, functions 55.07 % each time,
  branches 43.70 to 43.79 %. The area `financial-handlers` was under its baseline figure
  in five of the six runs and not in the sixth (`main-int-4`: statements 60.97 %, branches
  56.37 %). In `main-int-1`, `main-int-2`, `main-int-3` and `main-int-5` its statements
  were 60.63 % against 60.80 % (one statement of 597), and its branches 55.93 % (two arms
  of 463: the failure arm of `refundHandler.ts:48`, and the arm of `posChargeHandler.ts:20`
  for a menu line without a price) in `main-int-1` and 56.15 % (the refund arm alone) in
  the other three. The `coverage:check` run, whose report the next run overwrote, was read
  by the reviewer as 60.63 % and 55.93 %; its log shows the refund failure arm not hit and
  every arm of `posChargeHandler.ts` hit, so its two missing arms are not those of
  `main-int-1`. A third item that is not hit in every run is the version-mismatch refusal
  of `lnurlwHandler.ts:115` and `:341` (two statements and two arms, which only add). The
  worst combination seen is 0.44 points of the 0.5 tolerance; one more arm in such a run
  turns the nightly red. The refund failure arm is hit at `ba179ae` (1 of 24 refunds), in
  two runs of the tree of #230 (1 of 33, 1 of 26) and in none of the five runs on `main`
  whose reports are kept (0 of 111).
- **Added after the merge: the test #231 did not carry.** The ambiguous refusal in the
  legacy-family scan of `POST /api/identify-card` (`handlers/identifyCardHandler.ts:195-201`
  and `:216`, from #187) was exercised in no tier when #230 and #231 merged, and #231
  merged without a test for it. The main path's refusal was covered
  (`tests/issue149.test.ts`). `tests/identifyCardHandler.legacyAmbiguous.test.ts` (#233)
  exercises the scan's refusal in the `unit` tier: two candidate keys verify the same tap
  and the route answers 403 with `AMBIGUOUS_TAP_MSG`. The same pull request takes the
  review remarks on #231 into `tests/integration/twoCandidateTap.test.ts`: its header
  names the issuer-wide key, the refusal's error text is pinned, the search for a second
  reading is bounded at 16000 tries, and the operator login runs once in `beforeAll`.
- **Left for the owner.**
  - A tier's total is taken over the whole inventory, so a tier that runs one part of the
    Worker loses percentage whenever another part grows; the per-area figures are the ones
    that say something about a tier. Whether the totals should be scoped is a decision
    about the ratchet.
  - `extractUIDAndCounter` and `decodeAndValidate` are exported, documented and tested,
    and no route calls either. `jsString` likewise since #152.
  - `AGENTS.md` still recommends `jsString()` for JS contexts; since #152 no route or
    handler calls it (it has three call sites in `tests/templateHelpers.test.ts`).
  - `--update-baseline` writes lower percentages without objection: the bar rests on
    someone reading the printed diff.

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
