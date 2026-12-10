# Independent review log

One entry per review. The reviewer never authored the change. Verdicts: APPROVE · APPROVE WITH
FOLLOW-UPS · REQUEST CHANGES. A unit counts as reviewed only when an entry here says so.

## A1 — dev-env (scripts/dev tooling, fail-closed Playwright target, test:e2e:local) and 6fd6ba1 (evidence pipeline target)

- Reviewed: diff `f6c4cbe...campaign/A-dev-env` (6 commits, 13 files) and `6fd6ba1`; integration state a9dfd26/6fd6ba1.
- Method (experimental, port 8897 only, under the campaign gate): 29 `playwright test --list` interlock cases; 8 injected mutants (each restored, worktree left clean); live start/status/stop/reset/logs for a named environment; kill-safety with 5 crafted state files naming decoy processes; real Ctrl-C through a pty during start-up and during a test; SIGKILL of the recorded launcher (orphan path).
- Verdict: **REQUEST CHANGES**.

| # | Severity | Finding | Disposition |
|---|---|---|---|
| 1 | high | `scripts/dev/worker.mjs:551` `cmdStatus` calls `statusEnvironment()` without the environment name, so `DEV_ENV=<name> npm run dev:status` always inspects the `default` environment while printing the requested name (false "not started", or another environment's pid/port/storage shown under the wrong name) | fix-up unit A1b |
| 2 | medium | After the recorded launcher is killed, `dev:stop` reports "stopped … 0 process(es) signalled" and deletes the state file while orphaned workerd descendants keep serving the port | A1b |
| 3 | medium | In `scripts/dev/e2e-local.mjs` a Ctrl-C during the Worker start (up to 60 s) is swallowed and the full suite is then launched | A1b |
| 4 | low | Hard-killed `test:e2e:local` leaves its ephemeral Worker running and the next run's advice does not work | A1b |
| 5 | low | `*.localhost` names count as loopback by name, not by address (resolver-dependent); the mutant `host.endsWith('localhost')` survived the suite | A1b |
| 6 | low | An explicit default port (`:80`/`:443`) is dropped by the URL parser, so a disagreeing `PLAYWRIGHT_PORT` is silently accepted | A1b |
| 7 | low | Four spec files still read the raw environment variable with a production fallback; divergent for the port-less form; `dashboard.spec.ts` has its own `isLocal` heuristic | A1b (baseURL lines only) |
| 8 | low | `CONTRIBUTING.md` clone URL uses a dashed repository name that does not exist | A1b |
| 9 | low | No test exercises the CLI wiring (`worker.mjs`, `e2e-local.mjs`); a mutant dropping the managed-process condition survived | A1b |
| 10 | info | Dead conditional in `lib.mjs:279`; `buildPlaywrightInvocation` outside the `try/finally` | A1b |
| 11 | info | `6fd6ba1`: no defect; same effect for the owner's pipeline; no deploy trigger or credential touched | none |

Held up under attack: the interlock refused 13 hostile targets with zero tests listed; the managed-process check refused five decoy state files and signalled only the exact mimic; Ctrl-C during the Playwright phase stops the Worker; reports and benchmark numbers match the raw evidence.

Not verified by the reviewer: full browser suite re-run (read from the orchestrator's gate evidence), Chromium-side name resolution and proxy variables, non-Linux branches, concurrent starts of one environment, the workflow in execution.
