# Lane A / unit A1 "dev-env" — BEFORE / AFTER benchmark

Local Worker tooling and the Playwright target gate. One run per row on the shared
campaign host (20 cores, about 3 GB available memory, other lanes active — load
2.7-4.4 during the runs), Linux, Node 22.23.1, wrangler 4.160.0, Playwright 1.65.0,
Chromium, virtual card provider. Treat differences under about 10 % as noise.

| Step | BEFORE — hand-assembled (`f6c4cbe`) | AFTER — new tooling |
|---|---|---|
| Cold start to healthy `GET /status` (fresh storage) | **2.19 s** | **1.82 s** (`npm run dev`) |
| Warm start to healthy (existing storage) | **1.59 s** | **1.44 s** (`npm run dev`) |
| Worker tree RSS at healthy | 659,884 KB / 8 processes | 568,576 KB / 5 processes |
| One targeted spec (`tests/e2e/operator-ui.spec.ts`) | **9.3 s**, 15 passed | **10.61 s**, 15 passed |
| Full suite against a running local Worker | **124.8 s**, 129 passed / 0 failed / 15 skipped | **133.56 s**, 129 passed / 0 failed / 15 skipped |
| Whole suite from one command (start, run, stop) | not available | **124.60 s**, 129 passed / 0 failed / 15 skipped (`npm run test:e2e:local`) |
| Playwright-managed start (nothing listening) | port hard-coded to another project's | 10.8 s, 15 passed, no listener left |
| Commands a developer has to get right | 5 hand-assembled steps | 1 (`npm run dev`), 1 (`npm run test:e2e:local`) |

## What "hand-assembled" meant

At `f6c4cbe` there was no way to start the local Worker non-interactively and no way
to run the suite against it without writing files:

1. Pick a free port yourself — the config hard-codes `8787`, which belongs to another
   project on this host. The stock config therefore fails outright:
   `[WebServer] Address already in use (127.0.0.1:8787)` → exit code 1 in ~2 s
   (`evidence/baseline-f6c4cbe/steps.tsv`, row `playwright-local`).
2. Start `npx wrangler dev --ip 127.0.0.1 --port <port> --persist-to ... --show-interactive-dev-session false`
   in the background, in its own process group, and remember the pid.
3. Poll `GET /status` by hand.
4. Write an override Playwright config that removes `webServer`, because the repo
   config would otherwise start a second Worker or run against production
   (`PLAYWRIGHT_BASE_URL` unset defaulted to the production deployment).
5. Kill the whole process tree by hand afterwards and remove the storage.

BEFORE numbers come from exactly those steps (`bench-before.sh`: `npx wrangler dev`
in its own process group, hand-written override config in gitignored
`test-results/`). AFTER numbers use only the committed commands.

## Notes on comparability

- **Start-up.** The tool runs wrangler's own `bin/wrangler.js` directly instead of
  going through `npx` → `npm exec` → `sh -c`, hence 5 instead of 8 processes and
  the lower tree RSS. The cold/warm deltas are consistent with that but are
  single runs.
- **Targeted spec / full suite.** AFTER uses the real config, which also writes the
  HTML report (the BEFORE override did not); the suite itself is unchanged. The
  two AFTER full-suite runs bracket the BEFORE one (124.6 s and 133.6 s vs 124.8 s).
- **Peak RSS.** `/usr/bin/time -v` is available only for BEFORE (it wraps the
  hand-started process): 84,040 KB cold / 82,152 KB warm, largest single process
  of the tree. AFTER's Worker is spawned by the tool, so the comparable figure is
  the tree snapshot at healthy, taken with the same helper on both sides.
- **Not benchmarked:** remote runs (`PLAYWRIGHT_ALLOW_REMOTE=1`), non-Linux hosts,
  GitHub runners.

## Correctness checks recorded alongside

- `npm run dev` refuses: already running, `PORT` in use, `PORT` outside `DEV_PORTS`,
  invalid `PORT` / `DEV_PORTS` / `DEV_ENV` / `DEV_PERSIST` (all exit 1, nothing started).
- A second environment (`DEV_ENV=b PORT=8897`) runs next to the first; auto-selection
  skips the busy port.
- Ephemeral storage directory is gone after `dev:stop`.
- `dev:status` exits 1 when nothing runs; `dev:logs` still reads the log after a stop.
- Playwright config, real loader: unset, malformed, remote-without-interlock and
  port-disagreement targets are refused with exit code 1 before any test runs;
  loopback and interlocked remote targets list 144 tests in 14 files.
- After every benchmark: 0 listeners left on the lane's ports and an identical
  `wrangler dev` / `workerd` process list before and after.

## Harness caveats (raw evidence kept as-is)

- `before/steps.tsv` has `tree_rss_kb=0`: the first run's RSS helper had a bash
  expansion bug. The helper was fixed and the start/stop pair re-run into
  `before-rss/`; the timings in `before/` are unaffected.
- `after/steps.tsv` row `playwright_managed` shows `rc=1`: the AFTER harness pinned
  `PLAYWRIGHT_WEB_SERVER=none` for that step, so nothing listened and the run failed
  in 0.9 s. The managed-start and reuse paths were re-run with a separate harness
  into `after-managed/`. (Incidentally this shows that with no server managed and
  nothing listening, the suite fails fast instead of adopting or starting anything.)
- `managed_webserver_ready_banners=0` is not a signal: Playwright does not echo
  webServer output unless it fails. The before/after listener counts are.

## Evidence

Campaign evidence directory `/root/handoffs/boltcard-campaign-2026-12/evidence/A/`:

| Path | Content |
|---|---|
| `bench-before.sh`, `bench-after.sh`, `bench-after-managed.sh` | Harnesses (outside the repository) |
| `before/` | BEFORE: `steps.tsv`, `env.txt`, wrangler + Playwright logs, JSON reports |
| `before-rss/` | BEFORE start/stop re-run with the fixed RSS helper and `/usr/bin/time -v` output |
| `after/` | AFTER: `steps.tsv`, `env.txt`, stdout/stderr of `npm run dev`, logs, JSON reports |
| `after-managed/` | AFTER managed-start and reuse paths |
| `smoke-dev.log`, `smoke-dev2.log` | `dev*` commands: refusals, two environments, ephemeral storage |
| `playwright-refusal.log` | Config gate in the real Playwright loader |
