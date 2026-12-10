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
