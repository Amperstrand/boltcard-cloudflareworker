# PERFORMANCE — measured timings

All numbers are wall-clock seconds on the campaign host (20 cores, shared, memory-starved) unless
stated otherwise. "Before" is the measured baseline at `f6c4cbe`; "after" rows are added only with a
measurement made the same way. Local measurements are proxies for developer feedback time, not for
deployed latency or billing.

## Developer feedback loop

| Measurement | Before (f6c4cbe) | After | Method |
|---|---|---|---|
| `npm run typecheck` | 0.7 | — | `baseline.sh` step timer |
| `npm run lint` | 0.5 (red on build-info stamp) | — | step timer |
| `npm test` (unit tier, 2296 tests) | 5.5 | — | step timer |
| `npm run test:do` (250 tests) | 21.5 | — | step timer |
| `npm run test:integration` (91 tests) | 12.7 | — | step timer |
| `npm run vectors:check` | 0.6 | — | step timer |
| Full vitest regression (`test:all`) | 39.7 (sum of tiers) | — | sum |
| Browser suite, local Worker, `workers: 1` (129 pass / 15 skip) | 145 | — | Playwright JSON `stats.duration` |
| Worker cold start to healthy (`/status` 200) | not measured | — | lane A1 measures |
| Worker warm start | not measured | — | lane A1 measures |
| One targeted browser spec | not measured | — | lane A1 measures |
| Fixture creation (one synthetic card) | not measured | — | lane A5 measures |

## Runtime

Not yet measured. Planned (lanes C and E): card authentication latency, issuer candidate scan cost,
large registry listing and pagination, transaction history retrieval, SQLite query plans on a
representative data set, Worker bundle size, static asset weight.

## Resource consumption

| Measurement | Value | Note |
|---|---|---|
| Host memory available during the campaign | 2.5–5.7 GB of 31.9 GB | shared host; swap full; limits lane concurrency |
| Browser suite, rough memory delta | ~0.8 GB | host "available" before/after the baseline run |
| Peak RSS per test tier | not measured | lane A2 captures `/usr/bin/time -v` |

## After unit A1 (integration 6fd6ba1) — developer feedback loop

Measured by lane A1 with `/usr/bin/time -v` on this host (`docs/engineering-campaign/evidence/A/benchmark.md`,
raw data in the campaign evidence directory). Single runs on a shared host: differences under ~10 % are noise.

| Measurement | Before (hand-assembled) | After (`scripts/dev`) |
|---|---|---|
| Cold start to healthy (fresh storage) | 2.19 s | 1.82 s |
| Warm start to healthy | 1.59 s | 1.44 s |
| Worker process tree at healthy | 659,884 KB over 8 processes | 568,576 KB over 5 processes |
| One targeted spec (15 tests) | 9.3 s | 10.61 s |
| Full browser suite (129 pass / 15 skip) | 124.8 s | 124.60 s via `npm run test:e2e:local` (133.56 s against a `npm run dev` Worker) |
| Steps a developer must get right | 5 hand-assembled (port conflict workaround included) | 1 + 1 |

## Integration gate on 6fd6ba1 (2026-12-10T23:20Z–23:23Z)

| Step | Wall clock | Largest single process RSS |
|---|---|---|
| typecheck | 0.6 s | 262 MB |
| lint (after stamp sync) | 0.5 s | 62 MB |
| unit tier (2342 tests, 104 files, `--maxWorkers=4`) | 8.7 s | 248 MB |
| DO tier (250 tests) | 18.9 s | 497 MB |
| integration tier (91 tests) | 11.5 s | 611 MB |
| vectors check | 0.6 s | 114 MB |
| browser suite via `test:e2e:local` (128 pass first time, 1 flaky, 15 skipped) | 124.0 s | 256 MB (wrapper process; browser children not summed) |

Whole gate: 2 min 48 s wall clock. One flaky test was observed under host load (FLAKY-1 in `TASKS.md`).

## Integration gate timings over the campaign (41 passing runs, computed from the gate evidence)

Computed by `bin/gate-timings.py` from every `steps.tsv` on disk (raw result in the campaign evidence directory,
`gate-timings.json`). Shared host, other lanes running at the same time: differences under ~10 % are noise.
Three runs failed (20013b0, d428bac, 67d8cf8) and are not in the table; one passing run (9f8327b) overlapped an
edit of the tree and was not used as evidence.

| Step | Runs | Median | Min – max | Peak RSS (largest single process, median / max) |
|---|---|---|---|---|
| typecheck | 41 | 1 s | 0–1 s | 341 MB / 374 MB |
| lint | 41 | 1 s | 0–1 s | 61 MB / 62 MB |
| unit tier | 41 | 25 s | 9–31 s | 295 MB / 375 MB |
| Durable Object tier | 41 | 23 s | 18–38 s | 579 MB / 637 MB |
| integration tier | 41 | 70 s | 12–84 s | 603 MB / 657 MB |
| vectors check | 41 | 1 s | 0–1 s | 153 MB / 158 MB |
| fault suite (added as a gate step mid-campaign) | 28 | 26 s | 24–30 s | 633 MB / 659 MB |
| browser suite, local Worker | 41 | 141 s | 124–174 s | 252 MB / 335 MB |
| Sum of the steps | 41 | 286 s (4 min 46 s) | 167–332 s | |

How to read the ranges: the early runs had fewer tests and the unit tier used four workers (9 s); the gate now runs
every Worker-runtime tier with two workers, which fits the shared host's memory, at 25 s for the unit tier (3042 tests). The
integration tier went from 91 tests (12 s) to 166 (about 70 s); where that time goes was not profiled. These are local
feedback times, not deployed latency.

Peak single-process memory of the three Worker-runtime tiers is 550–650 MB each; they are run one after another, so the
whole gate fits in a 2.5 GB lane. The browser tier's own wrapper is small (about 250 MB); the local Worker it drives
was measured separately at about 570 MB over five processes (see the A1 section above).

Not measured in this campaign: card authentication latency in the deployed Worker, issuer candidate scan cost with a
large registry, SQLite query plans on a representative data set, bundle size and static asset weight. They remain
listed under "Runtime" above.
