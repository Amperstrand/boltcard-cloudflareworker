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
