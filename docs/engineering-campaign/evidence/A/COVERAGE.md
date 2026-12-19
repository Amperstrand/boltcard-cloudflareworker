# Lane A / unit A3 "coverage" — tooling, baseline, ratchet and costs

Coverage of the three test tiers, a cross-tier ratchet that cannot fall below a committed
baseline or become silently narrower, and the measurements behind both. Tooling commits
`66d6a76` to `7415e5e` on `w2/A3-coverage` (rebased onto `main` `3467813`; earlier raw logs
`a3-01`…`a3-27`, `a3-T1`, `a3-T2` record the pre-rebase SHAs `ec301c1`, `6405c2e`…`054bd2d`
and `a3-28` re-verifies `npm run coverage:check` on the rebased tip `7415e5e`).

Every number below was taken on the shared campaign host with other lanes running
(Node 22.23.1, vitest 4.1.12, pnpm 11.29.0, `--maxWorkers=2`). Run-to-run spread on that
host is large: the same command at the same commit ranged over 29.2–31.7 s for the unit
tier, 29.6–36.5 s for the Durable Object tier and 75.9–90.6 s for the integration tier.
Read differences inside those ranges as noise. Raw logs are in `evidence/A3/` outside the
repository (last table).

## How to run

| Command | What it does | Writes |
|---|---|---|
| `npm run test:coverage` | unit tier with coverage, then the ratchet on `unit` | `coverage/unit/` |
| `npm run test:coverage:do` | Durable Object tier with coverage, then the ratchet on `do` | `coverage/do/` |
| `npm run test:coverage:integration` | full-pipeline tier with coverage, then the ratchet on `integration` | `coverage/integration/` |
| `npm run coverage:check` | the three tiers in that order, merges them, then the ratchet on `unit`, `do`, `integration` and `merged` | `coverage/{unit,do,integration,merged}` |
| `node scripts/coverage/ratchet.mjs --tier <scope\|all>` | the ratchet alone, on reports already on disk | nothing |
| `node scripts/coverage/ratchet.mjs --tier all --update-baseline` | rewrites `tests/coverage/baseline.json` and prints the diff — by hand | `tests/coverage/baseline.json` |

- Each tier directory holds the text summary's data (`coverage-final.json`), the
  machine-readable `coverage-summary.json` the ratchet reads, and `index.html` with one
  page per file. The text summary goes to the terminal.
- The tiers run one after the other because each has its own vitest config (Node,
  Workers pool, Workers pool). `scripts/coverage/merge.mjs` merges the three
  `coverage-final.json` maps into `coverage/merged`, which is checked as a fourth scope.
- `scripts/coverage/run.mjs` passes `--maxWorkers=2` to every tier unless the caller
  passes their own after `--` (`node scripts/coverage/run.mjs all -- --maxWorkers=4`).
  `--baseline` and `--tolerance` accept both the space form and the `=value` form, and
  `--update-baseline` takes no value. Any other argument before `--` is rejected with
  `Unknown control argument` before vitest starts, and `--update-baseline` refuses
  extra vitest arguments after `--`. Under npm a vitest flag therefore needs a second
  separator: `npm run coverage:check -- -- --maxWorkers=4`.
- `coverage:check` stands on its own; it is not part of `npm test` or `test:all`.
- Every ratchet line names its scope:
  `[coverage-ratchet:unit] PASS — lines 79.77%, stmts 79.12%, funcs 81.39%, branches 70.49% (141 files, tolerance 0.1)`.
- Under each scope's verdict the ratchet prints one line per critical area, with the area's four figures
  as this run measures them and as the baseline holds them (`this run / baseline`), in the order of
  `CRITICAL_AREAS` and in cells of one width, right-aligned with their labels, so that two nights' logs
  read line against line. A failing scope prints its verdict and its reasons first. The block opens
  `Critical areas, % covered: this run / baseline`, then the columns (`area`, `files`, `lines`,
  `statements`, `functions`, `branches`), an `all files` row (every file the scope holds, which is what
  the verdict line's figures are made of) and one row per area; an area with no file prints `-`
  (issue #241, pull request #247).
- Run the ratchet in the checkout that produced the reports. Istanbul keys every file by
  the absolute path it was loaded from, so a report from another checkout is refused with
  one line (`Coverage report was produced in another checkout (...)`) instead of being
  read as 141 missing files.

## What is measured

- Provider: `@vitest/coverage-istanbul` 4.1.12. Istanbul instruments the source at
  transform time, so the numbers describe the code as the tests load it, per provider. Do
  not mix reports of two providers in one baseline.
- `coverage.include` (`scripts/coverage/config.mjs`) lists the Worker source by name: the
  root modules, `handlers/`, `routes/`, `middleware/`, `utils/`, `card/`,
  `durableObjects/`, `templates/`, `static/js/registry.ts` and `static/pwa-assets.ts` —
  143 files on disk (141 with executable statements).
- A file that `coverage.include` matches but no test executes is reported at 0 % instead
  of leaving the report. Vitest 4 does this for every included file; the `coverage.all`
  option of earlier versions no longer exists, so there is nothing to switch on.
- Left out on purpose, each by name:
  - `**/*.d.ts` — types, no runtime;
  - `durableObjects/cardReplay/routes.ts` (`COVERAGE_TYPE_ONLY_EXCLUDES`) — a type-level
    route contract map with no runtime code; a unit test transpiles every entry in
    `COVERAGE_TYPE_ONLY_EXCLUDES` with `esbuild` and fails if any emits runtime
    JavaScript;
  - the generated data modules `static/js/exports.ts`, `static/tailwind-css.ts` and
    `utils/generatedKeyData.js` (`COVERAGE_GENERATED_MODULES`): string or data constants
    written by `scripts/sync-js-exports.mjs`, `scripts/sync-tailwind-css.mjs` and
    `scripts/build_keys.js`, with no logic of their own.
- Two listed files are re-export facades without an executable statement, so Istanbul has
  no entry for them: `cryptoutils.ts` and `replayProtection.ts`
  (`COVERAGE_NO_EXECUTABLE_STATEMENTS`). They are the only files the ratchet accepts as
  absent from a report.
- One test builds the Worker bundle from `index.ts` and requires every file the bundle
  takes from this repository to be either matched by `coverage.include` or on the
  generated-modules list. A new source directory, or a new generated module, cannot fall
  outside the reports unnoticed. (The three generated modules were outside every report
  by omission until that test was written.)
- Percentages use Istanbul's own convention (truncated to two decimals). The ratchet
  computes them with the same formula, so it compares like with like.

## The ratchet rule

`scripts/coverage/ratchet.mjs` reads `coverage/<scope>/coverage-summary.json` and
`tests/coverage/baseline.json`, and exits 1 when any of the following holds:

1. A scope total — lines, statements, functions or branches — is more than that scope's
   tolerance below the baseline (or `--tolerance` when overridden on the CLI). Per-scope
   tolerances live in `tests/coverage/baseline.json`: `unit` 0.1, `do` 0.1, `integration`
   0.5 (from measured run-to-run spread; see below), `merged` 0.1. At tolerance 0.1, a
   drop of 0.10 passes and 0.11 fails.
2. In a critical area, any of the four totals drops by more than that scope's tolerance.
   The areas are `durableObjects/cardReplay` (9 files), `durableObjects/CardReplayStore`
   (`durableObjects/CardReplayStore.ts`), `crypto` (`boltCardHelper.ts`,
   `utils/cmacScan.ts`; `cryptoutils.ts` is matched on disk and has no executable
   statement), `keygenerator.ts`, `getUidConfig.ts`, `middleware` (4 files) and
   `financial-handlers` (8 files: top-up, POS charge, refund, void, `lnurlHandler`,
   `lnurlwHandler`, `lnurlPayHandler`, `withdrawHandler`) — 26 files with executable
   statements.
3. Any scope or critical-area denominator (`counts` for lines, statements, functions or
   branches) shrinks without a file leaving the report (or area). This catches narrowing
   the denominator via `/* istanbul ignore */` hints or removing untested code without
   re-baselining.
4. A file on the baseline's file list for the scope is missing from the report
   (`source file disappeared from coverage report`): a discovery or include regression.
5. In the `merged` scope (checked by `coverage:check`), a new source file not yet in the
   baseline has zero test coverage (`new source file has zero test coverage`): catches
   untested new files even when they are too small to push percentages past tolerance.
6. A file that `coverage.include` matches on disk is missing from the report
   (`source file matched by coverage.include but missing from report`): the report is
   narrower than the tree.
7. A file is in the report but nothing that `coverage.include` matches on disk carries
   it (`in report but not matched by coverage.include on disk`): the report is wider
   than the tree, typically a renamed file or a stale entry.
8. A critical area matches no file, or a baseline area is no longer defined.
9. The baseline is missing, malformed, missing a scope, missing per-scope `tolerance` or
   `counts`, or has an empty file list for a scope. The report is missing, or was
   produced in another checkout. These stop the run with one line; the rules above are
   listed per scope.

What the baseline pins, per scope: `tolerance`, the four percentage totals, the four
denominator `counts`, the four percentage totals and denominator `counts` of each
critical area, and the sorted list of files. It does not pin a percentage per file; a
drop inside one non-critical file shows up in the scope total. In the default unit tier
(`npm test`), `tests/coverage/config.test.ts` fails only on stale baseline entries (a
file listed in the baseline that is no longer matched by `coverage.include` on disk) and
on a narrowed include list (also guarded by the bundle-input test). New source files on
disk are left to the ratchet (`coverage:check`), which fails if a new file has zero tests
in `merged` and otherwise prints a notice until `--update-baseline` is run.

`--update-baseline` rewrites the baseline and prints the diff. It refuses to write a
baseline narrower than what `coverage.include` matches on disk. It refuses to run under a
test run (`VITEST` set), in process or in a child a test spawns: the committed baseline is
rewritten by hand, from a shell, after reading the diff. No test points it at the
committed file; the tests exercise it on a baseline of their own.

The ratchet prints two inventories after every scope so that a narrowing is readable: the
source files with zero tests, and the listed files without an executable statement.

## Baseline

Measured at pre-rebase `6405c2e` (`a3-05`…`a3-07`, rebased commit `66d6a76`), committed in
`tests/coverage/baseline.json` (`4232972`, pre-rebase `15f8e74`), and re-verified on the
rebased tip `7415e5e` (`a3-28`, PASS on all four scopes with identical `unit`, `do` and
`merged` totals).

| Scope | Lines | Statements | Functions | Branches | Files |
|---|---|---|---|---|---|
| unit | 79.77 % (3775 / 4732) | 79.12 % (4087 / 5165) | 81.39 % (547 / 672) | 70.49 % (2576 / 3654) | 141 |
| do | 19.08 % (903 / 4732) | 18.19 % (940 / 5165) | 12.79 % (86 / 672) | 18.33 % (670 / 3654) | 141 |
| integration | 48.73 % (2306 / 4732) | 47.12 % (2434 / 5165) | 53.27 % (358 / 672) | 41.70 % (1524 / 3654) | 141 |
| merged | 89.83 % (4251 / 4732) | 88.69 % (4581 / 5165) | 88.39 % (594 / 672) | 86.17 % (3149 / 3654) | 141 |

Statements per critical area, by scope:

| Area | Files | unit | do | integration | merged |
|---|---|---|---|---|---|
| `durableObjects/cardReplay` | 9 | 32.68 % | 94.49 % | 74.27 % | 97.57 % |
| `durableObjects/CardReplayStore` | 1 | 0.00 % | 97.10 % | 91.30 % | 97.10 % |
| `crypto` | 2 | 97.14 % | 2.85 % | 57.14 % | 97.14 % |
| `keygenerator.ts` | 1 | 100.00 % | 0.00 % | 58.33 % | 100.00 % |
| `getUidConfig.ts` | 1 | 97.77 % | 0.00 % | 64.44 % | 97.77 % |
| `middleware` | 4 | 98.43 % | 7.81 % | 76.56 % | 98.43 % |
| `financial-handlers` | 8 | 91.42 % | 0.71 % | 53.03 % | 91.60 % |

No file is covered by the Durable Object tier alone (every file with executed statements
in `do` also has executed statements in `integration`), **but** `do` reaches 148
statements that `integration` does not, and 129 statements reached by neither `unit` nor
`integration` — all in `durableObjects/CardReplayStore.ts` (4) and
`durableObjects/cardReplay/*` (`tapHandlers.ts` 42, `k1ChallengeHandlers.ts` 35,
`stateExportHandlers.ts` 23, `balanceHandlers.ts` 11, `cardStateHandlers.ts` 11,
`configHandlers.ts` 3). That is why `merged` reaches 97.57 % of
`durableObjects/cardReplay` (versus 32.68 % in `unit` and 74.27 % in `integration`) and
97.10 % of `durableObjects/CardReplayStore` (versus 0.00 % and 91.30 %).

## Ten lowest-covered files in the critical areas

Merged scope, statements, lowest first. Line numbers are those of the files at `7415e5e`
(`a3-28`).

| # | File | Uncovered statements | What is not executed |
|---|---|---|---|
| 1 | `handlers/lnurlwHandler.ts` | 23 of 173 (86.70 %) | discovery persistence failures (57, 62, 67), tap-record failure (104, 106, 218), fallback version return (151), K2 missing (177, 182), replay refusal (205), k1 issue failure (234–235), proxy `ERROR` status (239), VC issuance failure (243), UID undefined after decryption (278–279), rate limited (290–291), invalid counter (295), UID not in configuration (338–339), unhandled error (354–355) |
| 2 | `handlers/refundHandler.ts` | 2 of 25 (92.00 %) | balance check failure (35), non-positive amount rejection (40) |
| 3 | `handlers/lnurlHandler.ts` | 14 of 181 (92.26 %) | k1 store unavailable (109–110), tap status updates (166, 168), unexpected withdrawal result (175–176), unhandled error (183), undefined UID (275–276), no configuration (282–283), fakewallet debit threw (294–295), `markRes.json()` parse fallback (366) |
| 4 | `handlers/withdrawHandler.ts` | 1 of 13 (92.30 %) | invalid counter value (35) |
| 5 | `handlers/voidHandler.ts` | 4 of 60 (93.33 %) | `handleVoidPage`, the GET page (23–25), and `!match` null return (37) |
| 6 | `handlers/lnurlPayHandler.ts` | 3 of 66 (95.45 %) | card not available refusal (83–84), tap status update (145) |
| 7 | `durableObjects/cardReplay/tapHandlers.ts` | 8 of 187 (95.72 %) | `Invalid key version` rejections (279, 375, 507), invalid JSON body (452, 477), three `Tap already claimed` branches (354, 521, 572) — the behaviour itself is executed at 203, 541 and 557 |
| 8 | `durableObjects/cardReplay/stateExportHandlers.ts` | 7 of 168 (95.83 %) | import validation rejects (26, 36, 99, 108, 118, 121, 212) |
| 9 | `boltCardHelper.ts` | 2 of 67 (97.01 %) | `Failed to parse BOLT_CARD_K1.` (33), percard key without K2 (190) |
| 10 | `durableObjects/CardReplayStore.ts` | 2 of 69 (97.10 %) | unhandled Durable Object error (147–148) |

Next in line: `middleware/operatorAuth.ts` (2 of 85, lines 74 and 85) and
`getUidConfig.ts` (1 of 45, line 109).

## Source files with zero tests

No tier executes any statement of these nine files (merged scope; each is also at 0 % in
the unit tier):

| File | Statements |
|---|---|
| `handlers/reportsHandler.ts` | 59 |
| `handlers/testErrorHandler.ts` | 8 |
| `templates/operatorShared.ts` | 5 |
| `templates/credentialPage.ts` | 3 |
| `templates/verifyPage.ts` | 3 |
| `handlers/verifyPageHandler.ts` | 2 |
| `templates/nostrPairingPage.ts` | 2 |
| `templates/healthPage.ts` | 1 |
| `templates/voidPage.ts` | 1 |

The unit tier lists twelve: these nine plus `durableObjects/CardReplayStore.ts`,
`durableObjects/cardReplay/cardStateHandlers.ts` and
`durableObjects/cardReplay/configHandlers.ts`, which the Durable Object and integration
tiers do execute.

Lowest non-zero files in the merged scope: `utils/nostrRelay.ts` 5.97 % (4 of 67),
`handlers/nostrPairingHandler.ts` 11.36 % (5 of 44), `handlers/clientLogHandler.ts`
16.66 % (5 of 30), `handlers/credentialHandler.ts` 43.66 % (31 of 71),
`card/k1Challenges.ts` 76.47 % (13 of 17), `handlers/healthHandler.ts` 76.92 % (60 of 78),
`handlers/menuEditorHandler.ts` 78.26 % (18 of 23), `utils/cardMatching.ts` 78.57 %
(33 of 42), `handlers/bolt11DecodeHandler.ts` 80.00 % (8 of 10).

### What a next unit should test first

1. `handlers/reportsHandler.ts`: 59 statements, no test in any tier.
2. `utils/nostrRelay.ts` and `handlers/nostrPairingHandler.ts`: relay input and output
   behind a `fetch` boundary, 9 of 111 statements executed. A stubbed `fetch` answers most
   of it without a network.
3. `handlers/clientLogHandler.ts` (25 of 30 uncovered; 5 covered) and
   `handlers/credentialHandler.ts` (40 of 71 uncovered; 31 covered).
4. In the critical areas, which all sit at 86.7 % or more, the uncovered statements are
   refusal and failure branches: card not available, invalid key version, k1 store
   unavailable, debit threw, import validation rejects. They are the cheap remainder of a
   security-relevant surface; table above says where.

## Costs

### Install

`@vitest/coverage-istanbul@4.1.12` adds 42 packages to `pnpm-lock.yaml` (280 → 322): the
provider, `istanbul-lib-*`, `istanbul-reports`, `@istanbuljs/schema`, `magicast`,
browserslist data, and Babel's parser chain (`@babel/core`, `parser`, `traverse`, `types`,
`generator`, helpers). 10.15 MiB (10.64 MB) of files in `node_modules/.pnpm`, all
`devDependencies`.

### Worker bundle

The tooling is development-only. Three independent checks:

- none of the files this branch adds or edits (18 tooling, config and test files plus 2
  campaign docs) is an input of the Worker bundle built from `index.ts` (165 total inputs,
  144 from this repository);
- `npx wrangler deploy --dry-run --outdir <tmp>` at pre-rebase `ab4dca0` (rebased
  `341a5bb`): `index.js` 1,186,396 bytes (gzip 247.18 KiB), zero occurrences of
  `istanbul`, `@vitest/coverage`, `__coverage__` or `@babel`; dry run only, nothing
  uploaded (`a3-11-wrangler-dry-run.log`);
- a unit test builds the same bundle and fails on `istanbul`, `@vitest/coverage` or
  `__coverage__` in its text, or on any instrumentation package among its inputs
  (`tests/coverage/config.test.ts`).

### With coverage

Single runs, before = pre-rebase `ec301c1` without the flag (`a3-02`…`a3-04`), after =
pre-rebase `6405c2e` (`66d6a76`) with `--coverage` (`a3-05`…`a3-07`).

| Tier | Without coverage | With coverage | Difference |
|---|---|---|---|
| unit | 27.93 s, 206,408 KB | 39.47 s, 496,708 KB | +11.5 s, +290 MB |
| do | 28.40 s, 511,156 KB | 27.34 s, 687,512 KB | inside host noise, +176 MB |
| integration | 1:26.93, 565,128 KB | 1:13.84, 689,104 KB | inside host noise, +124 MB |

- `npm run test:coverage` (unit tier, ratchet included) at pre-rebase `15f8e74`: 43.82 s
  wall, 492,128 KB (`a3-08`).
- `npm run coverage:check` (all three tiers + merge + 4-scope ratchet) at rebased tip
  `7415e5e`: 2:32.42 wall, 794,096 KB peak RSS on a quiet host (`a3-28`).
- The peak stays far below the 3 GB the host asks for. The Workers tiers do not get
  slower in a way this host can resolve: their run-to-run spread is larger than any
  effect of the instrumentation.

### Without coverage: not slower than before

Three rounds per side, no coverage flag, scratch worktrees, each run under the host gate
(`a3-T1`, `a3-T2`). Base = pre-rebase `ec301c1`. "After" rounds 1–3 were taken at
pre-rebase `ab4dca0` / `e0179c9` (rebased `341a5bb` / `f654004`); the final column is
pre-rebase tip `054bd2d` (rebased `7415e5e`, unit tier, three rounds, interleaved with the
same tier run without `tests/coverage/**`).

| Tier | Base, 3 rounds | After `ab4dca0` / `e0179c9`, 3 rounds | Final tip `054bd2d` (`7415e5e`), 3 rounds |
|---|---|---|---|
| unit | 29.18, 29.83, 31.69 s | 31.70, 32.93, 32.63 s | 29.75, 30.18, 42.84 s (without the new tests: 30.37, 37.84, 47.76 s) |
| do | 29.59, 34.54, 36.53 s | 26.28, 60.40, 34.76 s | not re-run (see below) |
| integration | 75.92, 77.77, 90.61 s | 70.92, 76.41, 102.91 s | not re-run (see below) |

- Peak memory did not move: unit 206–216 MB (`a3-02`, `a3-T1`, `a3-T2`), do 511–585 MB
  (`a3-03`, `a3-T1`), integration 539–618 MB (`a3-04`, `a3-T1`) on every run of every
  side.
- Unit tier. The "after" rows carry 38 new tests that cost 2.6 s when written, which put
  the tier about 7 % above base. Commit `7415e5e` (pre-rebase `054bd2d`) parallelised
  their child-process spawns so they run in about 1.0 s: at the tip the quiet round is
  29.75 s against a base mean of 30.23 s, and against 30.37 s for the same tier without
  the new tests. Rounds 2 and 3 of the final column were taken under load and rose on
  both variants (42.84 s and 47.76 s in the same round), which is the host, not the code.
- Durable Object and integration tiers. All differences lie inside the spread the base
  commit shows against itself; the single 60.40 s and 102.91 s rows fell in a round in
  which the base rows also rose (36.53 s and 90.61 s). These tiers do not load
  `tests/coverage/**`, and the two commits after `e0179c9` change nothing they load, so
  they were not re-run at the tip.

## Run-to-run stability

Four Istanbul measurements, compared file by file by relative path: the initial baseline
measurement (`a3-05`…`a3-07`, Run 1), unit verification (`a3-08`, Run 2), a fresh checkout
of pre-rebase `054bd2d` after a real install (`a3-14`, Run 3), and the rebased tip
`7415e5e` (`a3-28`, Run 4).

| Scope | Run 1 (`a3-05`…`07`) | Run 3 (`a3-14`) | Run 4 (`a3-28`) | What differs |
|---|---|---|---|---|
| unit | 79.77 / 79.12 / 81.39 / 70.49 | 79.77 / 79.14 / 81.39 / 70.52 | 79.77 / 79.12 / 81.39 / 70.49 | Run 3 had +1 stmt/+1 branch in `utils/shiftSummary.ts` L119; Run 1, 2, 4 identical |
| do | 19.08 / 18.19 / 12.79 / 18.33 | 19.08 / 18.19 / 12.79 / 18.33 | 19.08 / 18.19 / 12.79 / 18.33 | 141 of 141 identical across all runs |
| integration | 48.73 / 47.12 / 53.27 / 41.70 | 48.83 / 47.22 / 53.42 / 41.81 | 48.83 / 47.22 / 53.42 / 41.87 | 5 files moved between these three runs; a sixth moves in later runs (below) |
| merged | 89.83 / 88.69 / 88.39 / 86.17 | 89.83 / 88.69 / 88.39 / 86.17 | 89.83 / 88.69 / 88.39 / 86.17 | 141 of 141 identical across all runs |

- The unit difference in Run 3 is one comparison on operation timestamps
  (`if (op.ts > summary.lastActivity)` at `utils/shiftSummary.ts:119`), +0.02 statement
  and +0.03 branch points.
- The integration scope moves **both downward and upward** across runs of unchanged code,
  and area metrics move more than the scope totals because area denominators are smaller.
  Seven logged runs are compared file by file: Run 1, Run 3, Run 4, three consecutive
  runs at `ba179ae` and the tip run at `b51654f`
  (`evidence/A3d/a3d-docs-integration-file-diff.log`).
  - Scope totals: lines 2306 (Run 1) → 2308–2311 (+0.04 to +0.10 pts), statements
    2434 → 2435–2439 (+0.02 to +0.10 pts), functions 358 → 359 (+0.15 pts), branches
    1524 → 1525–1531 (+0.03 to +0.19 pts). No logged run went below the baseline
    totals. In the `unit` scope the same comparison in `utils/shiftSummary.ts` moved
    upward (+1 statement, +1 branch) in two of the four A3d runs; the `do` scope is
    identical in every run and the `merged` totals were identical in every run.
  - Six files move, each between two or three discrete states. No other file in the
    integration scope differed across the seven logged runs.
    - In the critical area `financial-handlers` (522 lines, 560 statements, 47 functions,
      422 branches): `handlers/lnurlwHandler.ts` (117 or 119 of 173 statements, 69 or 71
      of 105 branches, 114 or 115 of 163 lines), `handlers/refundHandler.ts` (19 or 20 of
      25 statements, 14 or 15 of 18 branches) and `handlers/posChargeHandler.ts` (19 or 21
      of 22 statements, 12 or 16 of 22 branches, 2 or 3 of 3 functions). The other five
      files of the area are constant.
    - Outside the area: `handlers/cardBatchHandler.ts` (49, 51 or 53 of 61 statements),
      `handlers/cardDashboardHandler.ts` (75 to 77 of 88 statements, 44 to 48 of 59
      branches) and `durableObjects/cardReplay/stateExportHandlers.ts` (123 of 177
      branches in Run 1, 124 in every later run).
  - The independent review run at `131ffb9` moved the area **downward** below the
    committed baseline: lines 54.02 % → 53.83 % (−0.19), statements 53.03 % → 52.85 %
    (−0.18), branches 49.76 % → 49.52 % (−0.24). That failed the original global 0.10
    tolerance. A reading of the report that run left in `coverage/`, before later runs
    overwrote it, showed `lnurlwHandler.ts` at its low state, `refundHandler.ts` at its
    high state and `posChargeHandler.ts` at its low state, against a baseline taken with
    `lnurlwHandler.ts` high and the other two low. Those three states add up to exactly
    those numbers, and setting them on the tip report reproduces them under
    `--tolerance 0.1` (`evidence/A3d/a3d-docs-reachable-range-probe.log`).
  - Every combination of the observed states puts the area at 295 to 300 of 560
    statements (−0.36 to +0.54 pts against the committed baseline), 208 to 215 of 422
    branches (−0.48 to +1.18 pts), 281 to 283 of 522 lines (−0.19 to +0.19 pts) and 25
    to 26 of 47 functions (0.00 to +2.12 pts). Observed so far: statements −0.18 to
    +0.54, branches −0.24 to +1.18. The lowest state on statements and on branches, all
    three files low at once, has not been seen in a run yet.
  - Likely origin: every run builds its card identifiers from a random nonce and the
    clock (`tests/integration/helpers.ts:23,28`). Seeding them belongs to another unit.
- Consequence for the ratchet: each scope now carries its own `tolerance` in
  `tests/coverage/baseline.json` (`unit` 0.1, `do` 0.1, `integration` 0.5, `merged` 0.1).
  All three consecutive `npm run coverage:check` runs at `ba179ae` passed on all four
  scopes, and a seeded drop exceeding the per-scope tolerance (−0.55 on `integration`,
  −0.15 on `merged`) still fails (`a3d-f1-seeded-drop-RED.log`). Three limits on the
  number 0.5:
    - It clears the lowest reachable state by 0.02 pts only (branches −0.48). One more
      timing-dependent branch in any of the three files turns the nightly red again: the
      probe's `one-below-lowest` state (207 of 422 branches) fails with −0.71.
    - It comes from eight runs on one host. Revisit it once the nightly has run for
      several nights.
    - The `integration` baseline of 12 December sat at the low end of the wobble measured
      then. A baseline taken on a high-end run would have put the low end 1.66 pts lower on
      branches and 0.90 pts lower on statements, and failed 0.5. The baseline of 18 December
      is at the top of the twelve runs taken since on lines (equalled once, never passed),
      above nine of them on statements (equal to two, below one) and in the middle on
      branches (five runs above, seven below); the lowest run is 0.12 points under it (see
      "Baseline moved after five red nights"). Do not re-baseline `integration` on a
      high-end run before `tests/integration/helpers.ts:23,28` is seeded deterministically
      and the ledger model's seed (`tests/ledger/ledgerModel.property.ts`) is fixed.

## Clean checkout

A fresh detached checkout of pre-rebase `054bd2d` without `node_modules`, then exactly
what the dispatch script runs, `pnpm install --frozen-lockfile --prefer-offline`:
`Lockfile is up to date, resolution step is skipped`, 4.4 s, `git status --short` empty
(`a3-13-pool-clean-install.log`). Then `npm run coverage:check` and nothing by hand:
unit 3080 passed | 1 skipped, Durable Object 310 passed, integration 166 passed | 1
skipped; ratchet PASS on `unit`, `do`, `integration` and `merged`;
`Source files with zero tests (merged): 9`; exit 0
(`a3-14-clean-checkout-coverage-check.log`). That run was taken while another lane held
the machine (10:16.66 wall, 839,396 KB peak RSS), so its duration is not used above. On
the rebased tip `7415e5e` (quiet host, `a3-28`), `npm run coverage:check` passed all four
scopes in 2:32.42 wall / 794,096 KB peak RSS (unit 3129 passed | 1 skipped, reflecting
the CI/provenance tests merged on `main`; DO 310 passed; integration 166 passed | 1
skipped).

## Dependency decisions

| Decision | Verdict | Reason |
|---|---|---|
| `@vitest/coverage-istanbul` 4.1.12 | ADOPT | Pinned exact; its peer is `vitest: 4.1.12` exactly, the installed version. MIT. Released from the vitest repository, so its maintenance follows vitest's and its API moves with vitest's. `devDependency`; never reaches the Worker bundle (three checks above). Costs 42 lockfile packages and 10.15 MiB on disk. |
| `@vitest/coverage-v8` | REJECT for now | Binding research decision: not while the Workers pool is the deprecated `@cloudflare/vitest-pool-workers` 0.23.0 (workers-sdk issue #16349, instrumentation message against workerd's 32 MiB limit). Measured under the successor plugin in `POOL-MIGRATION.md`. |
| `nyc`, `c8` | REJECT | They drive Node or V8 from outside. Code executed inside workerd through vitest is visible only to a provider that instruments at the pool's transform step. |
| `picomatch`, `tinyglobby` as direct dependencies | REJECT | Both are already dependencies of vitest. `scripts/coverage/sourceFiles.mjs` resolves them through vitest's own chain and says so. If vitest ever drops one, the import fails at once and every coverage command stops; a unit test pins the resolution. |
| vitest's own `coverage.thresholds` as the ratchet | REJECT | Thresholds belong to one vitest run and one config. They cannot express a rule over a merged scope, a per-area rule over a named file list, or a file that left the report, and `thresholds.autoUpdate` would move the bar by itself. The script reads the JSON vitest writes. |
| `coverage.all: true` | not available | Vitest 4 removed the option and reports every included file by default. Verified: nine files appear at 0 %. |
| `@cloudflare/vitest-plugin` | REJECT for now (see `POOL-MIGRATION.md`) | Decided by measurement in a throwaway worktree (`a3-15a`…`a3-27`): the fault suite requires edits to two test files outside this unit's ownership (`tests/fault/restart.fault.ts`, `tests/fault/scenarioRunner.ts`), and the integration ratchet fails under both Istanbul and V8 (−1.61 pts on `durableObjects/cardReplay` functions) because `durableObjects/cardReplay/bodyParse.ts` drops from 100 % to 50 % under the new runtime. Peak RSS drops ~32–40 % on the Workers tiers, so a dedicated follow-up unit should migrate configs, fault tests and baseline together. |

## CI wiring proposal for unit E4

- Invocation, exactly: `npm run coverage:check`, on a tree prepared the way the PR
  verify tier prepares it (`pnpm install --frozen-lockfile`, PyYAML for the workflow
  YAML tests, `node scripts/sync-js-exports.mjs`). It runs the three tiers with
  coverage, merges them and applies the ratchet to the four scopes; non-zero when the
  ratchet fails. Peak memory about 795 MB for the combined run (`a3-28`: 794,096 KB,
  2:32.42 wall on a quiet host; loaded-host clean checkout `a3-14`: 839,396 KB; individual
  tiers peaked at 497–689 MB in `a3-05`…`a3-07`).
- Where it belongs: not in the fast tier and not as a required check. It is wired today
  as a scheduled workflow, `.github/workflows/coverage.yml` (cron `23 4 * * *` and
  `workflow_dispatch`, `permissions: contents: read`, `timeout-minutes: 30`, artifact
  `coverage/` kept 7 days, no deploy). If E4 wants it per pull request, add one
  non-required job with the same steps as the last job of the extended tier, and
  `actions/upload-artifact` with `if: always()`.
- The `integration` scope now carries a per-scope tolerance of `0.5` in
  `tests/coverage/baseline.json` (while `unit`, `do`, and `merged` remain at `0.1`), so
  the downward area wobble seen so far no longer turns the nightly red. The number is
  provisional (see "Run-to-run stability"): it clears every state observed so far by
  0.02 pts on branches, so a nightly that goes red without a code change means a
  timing-dependent state nobody has seen yet, and the spread should be re-measured before
  the number is widened. Seeding the random identifiers in
  `tests/integration/helpers.ts:23,28` remains the follow-up to remove the wobble
  altogether before considering a required PR check.
- The ratchet must run in the checkout that produced the reports, which the invocation
  above guarantees (it produces them). Never run `coverage:check` on reports uploaded
  from another machine or path.
- Moving the bar: `node scripts/coverage/ratchet.mjs --tier all --update-baseline` after
  a `coverage:check` on the same tree, read the printed diff, commit
  `tests/coverage/baseline.json`. It refuses to write a narrower baseline and refuses to
  run under vitest.

## Baseline moved after five red nights (2026-12-18)

`tests/coverage/baseline.json` was last moved at `ba179ae` and the nightly then failed five
times, the first on 13 December. It was re-measured on the tree of #230 (`main` at
`0c456e3` plus two code changes), with the tree of the baseline commit measured beside it.

Seven figures fell and are accounted for in `POOL-MIGRATION.md`, "How Step 1 ended
(2026-12-18)": `integration` area `crypto` by 20.63 points of functions and 6.09 of branches
(code added by #187 that the tier cannot reach); the `do` totals by 1.20 to 2.22 points and
its `financial-handlers` functions by 0.31 (the inventory grew while the tier covered more).
Two drops were fixed in code rather than written into the baseline. Across the union of the
three tiers no named function covered then is uncovered now. `merged` total: lines
89.83 % to 92.92 %, statements 88.69 % to 91.91 %.

The `integration` run that produced the baseline sat at most 0.12 points above the lowest
of six further runs on the same tree (lines 51.12 to 51.22 % against 51.24 %, statements
49.28 to 49.35 % against 49.36 %, branches 43.67 to 43.77 % against 43.75 %, functions
equal each time; all six passed the ratchet, and in the last two no area figure fell),
against the scope's 0.5. Area figures do move: in six runs on `main` at `08634c5` the area
`financial-handlers` was under its baseline figure in five, at worst 0.44 points of the
0.5 (`POOL-MIGRATION.md`, "How Step 1 ended (2026-12-18)").

## Baseline moved after one red night (2026-12-19)

The nightly of 19 December (run 50443113903, `main` at `4fee339`) failed on the four `do`
totals: lines 17.42 % to 17.05 %, statements 16.53 % to 16.14 %, functions 11.59 % to
11.29 %, branches 16.11 % to 15.72 %, against 0.1. The other three scopes passed. The
baseline had last been re-measured at `ac62790` (18 December, nine merges earlier); the six
merges after `de5f4bf` grew the inventory. It is moved for that tree in #245.

Measured beside `de5f4bf`, the commit of the last green nightly, with the three tiers of
both trees run with coverage on one host: no covered count fell in any scope. The Durable
Object tier covers 935 lines where it covered 933, 972 statements where 970, and the same
88 functions and 672 branches. Its totals fell because the inventory grew by 126 lines,
154 statements, 20 functions and 105 branches in four files, 124 of those 126 lines being
ones that tier does not cover: `utils/kvNewest.ts` (94 to 204 lines; #244),
`handlers/reportsHandler.ts` (145 to 147 lines, 9 to 12 functions; #243 and #244),
`handlers/loginActions.ts` (54 to 67 lines; #237 and #239) and `utils/constants.ts`
(45 to 46 lines; #237). Of the 712 functions covered then in the union of the three tiers
whose text is unchanged, all are covered now; five were rewritten by those pull requests
(`handleTopUpAction`, `handleLoginVerify`, `withCardTap`, `collectAuditEvents` and
`handleAuditExport`) and their new text is covered.

The baseline now holds the `do`, `unit` and `merged` totals as that tree measures them
(`do`: 17.05 % of lines, 16.14 % of statements, 11.29 % of functions, 15.72 % of branches;
`unit`: 84.54 %, 84.11 %, 88.83 %, 74.70 %; `merged`: 93.24 %, 92.32 %, 94.86 %, 88.18 %),
and in every scope the counts of the new inventory (5481 lines, 6020 statements, 779
functions, 4274 branches). Those three scopes measured the same in three runs on two
hosts: the nightly's, one on the development host and the independent reviewer's. Pinned
where they are, they have the tolerance for room: one covered function fewer in `unit`,
`do` or `merged` fails the next night, where `unit` and `merged` had two functions of room
before.

The `integration` percentages and every area figure are left as they were, and only that
scope's counts were moved, by hand. That scope passed on the nightly at `4fee339` against
them, and it moves from run to run: the nightly's run and the two on the development host
covered 2884, 2885 and 2885 lines, 3057, 3061 and 3059 statements, 1942, 1946 and 1943
branches, and the area `financial-handlers` 260, 263 and 260 of its 463 branches. Written
from the run that covered 263, that area would have failed the next nightly by 0.65
points (56.80 % against 56.15 %, the tolerance being 0.5).

A scope total is a share of the whole inventory, and the `do` scope's tests cover 314 of
its 935 lines outside `durableObjects/`. So eight added functions, or 36 added lines,
where those tests do not reach turn the nightly red; seven and 35 still pass. That the rule
account for a grown inventory is proposed in #246; until then the bar moves by hand, as
here. The logs are in the rows of 19 December of the verification log.

## Verification log

Raw logs in `/root/handoffs/boltcard-campaign-2026-12/evidence/A3/`, each starting with
`HEAD=` and the exact command. Logs `a3-15a`…`a3-27` (the pool-migration evaluation) are
catalogued in `POOL-MIGRATION.md`. The rows of 18 December are under
`evidence/coverage-rebaseline-2026-12-18/`; its `INDEX.md` gives each log's tree, command
and time, which most of those files do not carry themselves. The rows of 19 December are under
`w3-interop/evidence/cov1/` in the same handoff directory, with an `INDEX.md` of the same kind,
and those of the area block and of the posture record (pull request #247) under `w3-interop/evidence/c241/`.

| Log | Commit (logged SHA) | Shows |
|---|---|---|
| `a3-01-before-coverage-RED.log` | `ec301c1` | `npx vitest run --coverage` fails: `Cannot find dependency '@vitest/coverage-v8'` |
| `a3-02`…`a3-04` | `ec301c1` | the three tiers without coverage, before |
| `a3-05`…`a3-07` | `6405c2e` (rebased `66d6a76`) | the three tiers with `--coverage`, first measurement |
| `a3-08-test-coverage-unit.log` | `15f8e74` (rebased `4232972`) | `npm run test:coverage` green on a committed tip, ratchet PASS |
| `a3-09-defect-injection.log` | `5f53632` (rebased `944bbe4`) | 11 mutants of the tooling, each caught by a test |
| `a3-10-ratchet-red-green.log` | `ab4dca0` (rebased `341a5bb`) | GREEN, refused (other checkout), RED (baseline +0.5), RED (file removed from a report), refused (`--update-baseline` on the narrower report), GREEN |
| `a3-11-wrangler-dry-run.log` | `ab4dca0` (rebased `341a5bb`) | deploy bundle without instrumentation markers; dry run only |
| `a3-12-defect-injection-at-tip.log` | `054bd2d` (rebased `7415e5e`) | 18 mutants at the tip, 18 caught, in `tests/coverage` and `tests/ci/workflows.test.ts` |
| `a3-13-pool-clean-install.log` | `054bd2d` | clean checkout `pnpm install --frozen-lockfile --prefer-offline` (4.4 s, clean tree) |
| `a3-14-clean-checkout-coverage-check.log` | `054bd2d` | clean checkout `npm run coverage:check` alone, PASS on all 4 scopes |
| `a3-T1`, `a3-T2` (`.log` + `.tsv`) | `ec301c1`, `ab4dca0`, `e0179c9`, `054bd2d` | 3-round no-coverage timing comparison (unit, do, integration; tip unit with/without coverage tests) |
| `a3-28-coverage-check-rebased-tip.log` | `7415e5e` (rebased onto `3467813`) | `npm run coverage:check` on rebased tip: PASS on all 4 scopes, 2:32.42 wall, 794,096 KB peak RSS |
| `A3d/a3d-f1..f8-*.log` (`evidence/A3d/`) | `025c4b0`…`ba179ae` | Review-remediation red/green proofs for findings 1–8, including 3 consecutive green `npm run coverage:check` runs and seeded red drop at `ba179ae`, denominator shrink probe at `b694686`, and `git check-ignore` before/after at `025c4b0` |
| `A3d/a3d-tip-coverage-check.log`, `a3d-docs-integration-file-diff.log`, `a3d-docs-reachable-range-probe.log` | `b51654f` | `npm run coverage:check` at the tip, PASS on all 4 scopes; per-file diff of the integration tables across the 7 logged runs (six moving files); static probe of the `financial-handlers` states on the tip report: the review run's state fails under `--tolerance 0.1` with the review's three numbers, the lowest reachable state passes under 0.5, one branch lower fails with −0.71 |
| `A3d/a3d-docs-run-flags.log` | `b51654f` (tree dirty in `COVERAGE.md` only) | an unknown control flag exits 1 before vitest starts; `npm run test:coverage -- -- --maxWorkers=4` reaches vitest (unit 3138 passed, ratchet PASS on `unit`) |
| `coverage-rebaseline-2026-12-18/check.log` | `0c456e3` | `main` before #230, 00:02Z: `COVERAGE_EXIT=1`, eight figures under the old baseline (the four `do` totals, `do` area `financial-handlers` functions, `integration` area `crypto` functions and branches, `merged` area `durableObjects/cardReplay` branches) |
| `coverage-rebaseline-2026-12-18/check2.log` | `0c456e3` + the two code changes of #230 | 00:24Z: the run the new baseline was written from (`integration` lines 51.24 %, statements 49.36 %, branches 43.75 %); `COVERAGE_EXIT=1` against the old baseline on seven figures |
| `coverage-rebaseline-2026-12-18/update.log` | same tree | 00:25Z: `--update-baseline`, a second invocation, `(no changes)` on the four scopes; the invocation whose printed diff was read before the commit was not logged |
| `coverage-rebaseline-2026-12-18/check3.log` | the code and baseline later committed as `a3ed28a` | 00:31Z: `COVERAGE_EXIT=0`, PASS on four scopes |
| `coverage-rebaseline-2026-12-18/wobble-1`…`wobble-5.log` | `a3ed28a` | 01:22Z to 01:30Z: five `integration` runs alone, all PASS; lines 51.14 to 51.22 %, statements 49.28 to 49.35 %, branches 43.70 to 43.77 % |
| `coverage-rebaseline-2026-12-18/check-final-230.log` | `ac62790` | 01:37Z: `COVERAGE_EXIT=0`, PASS on four scopes; `integration` lines 51.12 %, statements 49.28 %, functions 55.07 %, branches 43.67 % |
| `coverage-rebaseline-2026-12-18/check-main-08634c5.log`, `main-int-1`…`main-int-5.log` (with `-final.json`) | `08634c5` | the independent reviewer's runs on `main` after #231 and #232 merged, 02:41Z to 02:57Z: `coverage:check` exit 0 and five `integration` runs, all PASS; area `financial-handlers` under its baseline figure in five of the six |
| `coverage-rebaseline-2026-12-18/reports/`, `main-int-1`…`main-int-5-final.json` | `ba179ae`, `a3ed28a`, `ac62790`, `08634c5` | the `coverage-final.json` reports the counts in `POOL-MIGRATION.md` were read from: the three tiers of the baseline commit; the author's `coverage:check` of 00:59Z, the fifth wobble run and the final run at `a3ed28a` and `ac62790` (no area figure under in the last two); the five `integration` runs on `main` |
| `cov1/nightly-50443113903-job.log` | `4fee339` | 04:24Z: the nightly itself, fetched with the jobs API: `COVERAGE_EXIT=1`, the four `do` totals under the baseline |
| `cov1/coverage-check-before.log` | `4fee339`, baseline of `ac62790` | 07:45Z to 07:48Z: `npm run coverage:check` on the development host, the same four FAIL lines; `unit`, `do` and `merged` equal to the nightly's figures |
| `cov1/update-baseline.log`, `cov1/ratchet-after.log` | `4fee339` + the moved baseline | 07:51Z and 07:52Z: `--update-baseline` (its `integration` figures then restored by hand, the four counts kept), then the ratchet: PASS on four scopes |
| `cov1/coverage-check-de5f4bf.log`, `cov1/coverage-integration-de5f4bf.log` | `de5f4bf` | 07:55Z to 08:04Z: the three tiers of the last green nightly's commit beside the new tree (the first file holds unit and `do`; its run was cut at the third tier); `integration` lines 51.22 % |
| `cov1/compare-de5f4bf-4fee339.log` | both trees | the counts of the section above: scope totals, the four grown files, the functions of the union of the tiers (`cov-compare.py`) |
| `cov1/ci-vs-local-integration-areas.log`, `cov1/review/whatif-integration.log` | `4fee339` | the nightly's own artifact against a local run: `integration` area `financial-handlers` 260 and 263 of 463 branches; the figures a local `--update-baseline` writes fail the nightly and the review's run on that area by 0.65 |
| `cov1/gate-e1fd253.log`, `cov1/review/coverage-check-e1fd253.log`, `cov1/review/REPORT.md` | `e1fd253` | 08:13Z to 08:20Z: the full gate, ALL_PASS; the independent reviewer's `npm run coverage:check`: PASS on four scopes; the review: APPROVE |
| `c241/red-areas-on-old-code.log` | `512558d` + the two tests of the area block | 09:23Z: `npx vitest run tests/coverage/ratchet.test.ts -t area`: 2 failed, no `formatAreaFigures` and no block under the verdict |
| `c241/green-areas-first-try.log`, `c241/green-areas-coverage-suite.log` | the tree later committed as `30cb1cf` | 09:23Z and 09:24Z: the two tests pass (5 passed, 29 skipped by the filter); `tests/coverage`, 2 files, 49 passed, the ratchet PASS on four scopes |
| `c241/mutations-areas.log` | the tree later committed as `30cb1cf` | 09:26Z: 11 single changes to `scripts/coverage/ratchet.mjs` in a scratch copy, each caught by a named test |
| `c241/ratchet-at-f3a7293.log` | `f3a7293` | 12:16Z: `node scripts/coverage/ratchet.mjs --tier all` on the reports of `4fee339`: PASS on four scopes, the area block under each verdict |
| `c241/gate-f3a7293.log` | `f3a7293` | 12:06Z to 12:13Z: the full gate, ALL_PASS |
| `c241/gate-dc1b634.log` | `dc1b634` | 12:17Z to 12:24Z: the full gate, ALL_PASS |
| `c241/review-red-on-pre-fix-code.log`, `c241/review-green.log`, `c241/review-green-full.log` | `dc1b634` + the tests of the review's findings, then their fixes | 13:11Z, 13:28Z and 13:33Z: the ratchet's, the posture script's and the smoke script's tests, 8 failed and 67 passed before the fixes and 75 passed after them; `tests/ci` and `tests/coverage`, 8 files, 171 passed, `tsc --noEmit` and `npm run lint` clean |
| `c241/review-mutations-areas.log`, `c241/review-mutations-flag.log`, `c241/review-mutations-guard.log` | the trees later committed as `7bb4070` and `6c7c8bb` | 13:29Z to 13:32Z: 18 single changes to the ratchet, 27 to the posture script and 6 to the guard in a scratch copy, each caught by a named test but one (`tls.connect`: a TLS socket connects through a socket the guard refuses already) |
| `c241/live-flag-record-after-fixes.log` | `dc1b634` + the fixes later committed as `6c7c8bb` | 13:34Z: the record by hand against the deployment at `512558d`, `RECORD_EXIT=0`, "3/3 hard assertions met; 3 posture observations above." |
| `c241/gate-43d261d.log` | `43d261d` | 13:35Z to 13:43Z: the full gate, ALL_PASS |
| `c241/review/REPORT-1.md`, `c241/review/REPORT-2.md`, `c241/review/REPORT-3.md` | `dc1b634`, `43d261d`, then `8c43284` | the independent review, three passes, each APPROVE WITH NITS: fourteen findings the first time, two to change before the merge and six that can wait the second time, nothing to change the third time |
| `c241/review2-red-on-pre-fix-code.log`, `c241/review2-green.log`, `c241/review2-green-full.log` | `43d261d` + the tests of the second review's findings, then their fixes | 14:09Z and 14:14Z: the two harnesses' tests, 5 failed and 35 passed before the fixes and 40 passed after them; `tests/ci` and `tests/coverage`, 171 passed, `tsc --noEmit` and `npm run lint` clean |
| `c241/review2-mutations-areas.log`, `c241/review2-mutations-flag.log`, `c241/review2-mutations-guard.log` | the tree later committed as `e7600d3` | 14:10Z to 14:13Z: 18 single changes to the ratchet, 29 to the posture script and 8 to the guard in a scratch copy, each caught by a named test but `tls.connect` (a TLS socket connects through a socket the guard refuses already) |
| `c241/gate-8c43284.log` | `8c43284` | 14:15Z to 14:23Z: the full gate, ALL_PASS |
| `c241/review3-red-on-pre-fix-code.log`, `c241/review3-green.log`, `c241/review3-green-full.log` | `8c43284` + the tests of the third review's findings, then their fixes | 14:34Z and 14:35Z: the two harnesses' tests, 1 failed and 39 passed before the fix and 40 passed after it; `tests/ci` and `tests/coverage`, 171 passed, `tsc --noEmit` and `npm run lint` clean |
| `c241/review3-mutations-flag.log`, `c241/review3-mutations-preload.log` | the tree later committed as `7fee3f` | 14:35Z to 14:37Z: 30 single changes to the posture script and 3 to the preload in a scratch copy, each caught by a named test |

## Notes and limits

- **Adding or removing Worker source files across parallel lanes**: `npm test`
  (`tests/coverage/config.test.ts`) fails only when a file listed in
  `tests/coverage/baseline.json` is stale (deleted from disk or dropped by narrowing
  `coverage.include`). Adding a new Worker source file does **not** break `npm test` for
  other lanes; instead, `npm run coverage:check` (nightly and pre-merge) enforces that
  every new source file has test coverage in the `merged` scope (`new source file has
  zero test coverage` exits 1) and prints a notice for tested new files until a human
  runs `--update-baseline`. Removing or renaming a source file requires updating
  `tests/coverage/baseline.json` (both `npm test` and `coverage:check` reject stale
  baseline entries).
- `.gitignore` now uses `/coverage/` (anchored to repo root, `025c4b0`), so
  `scripts/coverage/` and `tests/coverage/` are tracked normally without `git add -f`.
- `templates/operatorShared.ts` and `utils/fiat-rails/index.ts` are matched by
  `coverage.include` on disk but are not inputs of the Worker bundle built from
  `index.ts`. They may be unused; flagged for their owners, not changed here.
- A statement count is not a test-quality measure. Lines 354, 521 and 572 of
  `tapHandlers.ts` are uncovered while the same refusal is executed on three other lines
  (203, 541, 557); whether those three are reachable is a question for a review, not for
  coverage.
