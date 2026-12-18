# CI Tiers, Anti-Silent-Skip Gate, and Workflow Hygiene (Units E4 & E4b)

Evidence report for unit **E4 (`ci-tiers`, based on `34d50ec`)** and review follow-up unit **E4b (`ci-review-fixups`, based on `1a00daf`)**.

---

## 1. CI Tier Matrix

| Tier | Workflow | Triggers | Jobs (Timeout) | What Runs | Expected CI Duration | Locally Measured Duration (warm `node_modules`) | Artifacts (retention) |
|---|---|---|---|---|---|---|---|
| **Tier 0: Fast** | `.github/workflows/ci-fast.yml` | `pull_request` (all), `push` to `campaign/integration` ONLY (never `main` or lane branches) | `fast` (10m) | `sync-js-exports`, `npm run typecheck`, `npm run lint`, `vectors:check` (49 tests), `check-test-results.mjs` | Unmeasured on runner (bounded by 10m timeout) | `vectors` **1s** (`e4b-02-tier-counts.log`) | `ci-fast-reports` (`test-results/fast/`, 5d, `if: always()`) |
| **Tier 1: PR Verify & Main Deploy** | `.github/workflows/ci.yml` | `push` to `main`, `pull_request` to `main` (deploy jobs strictly gated on `push` + `refs/heads/main`) | `test` (30m), `e2e-local` (30m), `deploy-staging` (no timeout, matches `main`), `deploy-production` (no timeout, matches `main`) | `test`: PyYAML check, `typecheck`, `lint`, `vectors` (49), `unit` (3017+1), `do` (296), `integration` (160+1), `fault` (63), `check-test-results.mjs` on the five reports. `e2e-local`: Chromium install + `npm run test:e2e:local` (134+15 against isolated local Worker) + `check-test-results.mjs`. Deploys unchanged on `push` to `main`. | Unmeasured on runner (30m provisional timeout on `test` and `e2e-local`; measure on first run and ratchet down) | `vectors` 1s, `unit` 27s, `do` 22s, `integration` 68s (`e4b-02-tier-counts.log`); `e2e-local` 142s (`e4b-03-e2e-local-measure.log`) | `ci-vitest-reports` (5d), `ci-e2e-local-report` (5d), `if: always()` |
| **Tier 2: Extended** | `.github/workflows/ci-extended.yml` | Nightly `03:17 UTC` (`17 3 * * *`) + `workflow_dispatch` | `vitest-core` (30m), `e2e-local` (30m), `property-and-fault` (20m), `vpcsc-roundtrip` (15m) | All Tier 1 suites + explicit property suites (102 tests) + `LEDGER_STRESS=1` ledger model (25 tests, 1000-op stress batch) + C3 fault suite (63 tests) + `TODO(A3)` coverage ratchet placeholder + F1 virtual PC/SC roundtrip (capability-gated; when capability is present, checks both `vpcsc.json` and 15-phase `transcript.json` via `check-test-results.mjs`; since 2026-12-18 the job installs what the rig needs on stock `ubuntu-latest`, see Unit F1 below) | Unmeasured on runner | `property` 2s, `ledger-stress` 78s, `fault` 24s (`e4b-02-tier-counts.log`); `vpcsc` 27.35 s of test time in a 77 s job (run 50220172017) | `extended-vitest-core-reports`, `extended-e2e-local-report`, `extended-property-fault-reports`, `extended-vpcsc-reports` (7d, `if: always()`) |
| **Tier 3: Soak** | `.github/workflows/ci-soak.yml` | Weekly Sunday `04:23 UTC` (`23 4 * * 0`) + `workflow_dispatch` (`duration_seconds`, `max_iterations`) | `soak-load` (15m) | Repeated `tests/integration/load.test.ts` (10 tests/iter) inside wall-clock budget (default 180s, max 420s, max 10–20 iters), each verified by `check-test-results.mjs`; `TODO(C)` placeholder for lane C event simulation | Unmeasured on runner (15m timeout accommodates max 420s budget + install + final iteration) | 1 iteration: **6s** (`e4b-02-tier-counts.log`); 2 iterations under E4: 81s (`e4-07-tier3-soak-and-h0.log`) | `soak-load-reports` (`test-results/soak/`, 7d, `if: always()`) |
| **Tier 4: Hardware Lab** | `.github/workflows/ci-hardware.yml` | `workflow_dispatch` ONLY | `hardware` (10m; references `environment: hardware-lab`, `runs-on: [self-hosted, linux, nfc-hardware-lab]`) | Input guardrail + H0 `tools/hw/discover.sh` (read-only); H1–H3 fail-closed guarded placeholders requiring `I_AUTHORIZE_CARD_WRITES=YES` AND a write tier for H2/H3 | Unmeasured on runner | H0 `discover.sh`: rc=0, 95 lines (`e4-07-tier3-soak-and-h0.log`) | `hardware-<tier>-logs` (`test-results/hw/`, 7d, `if: always()`) |
| **Evidence Publish** (existing) | `.github/workflows/publish-evidence.yml` | `push` to `main`, `workflow_dispatch` | `publish` (15m) | Unchanged publishing logic (live E2E + dashboard + Nostr/Blossom); hygiene applied only | Unmeasured on runner | Not run (touches production) | `playwright-report` (30d) |
| **Posture Watch** (existing) | `.github/workflows/posture-watch.yml` | Daily `05:37 UTC`, `workflow_dispatch` | `posture` (10m) | Unchanged production default-OFF check; hygiene applied only | Unmeasured on runner | Not run (touches production) | None (by design) |

### In-Flight Lane Integration Points

- **Unit A3 (`coverage:check`)**: `package.json` does not yet define `coverage:check`. A commented `# TODO(A3)` step is placed in `.github/workflows/ci-extended.yml` (`property-and-fault` job).
- **Unit A5 (`tests/e2e/scenarios.spec.ts`)**: Placed with a `# TODO(A5)` marker in `ci.yml` (`e2e-local`) and `ci-extended.yml` (`e2e-local`). Because `check-test-results.mjs` imports the single `parsePlaywrightTestMatch` parser from `scripts/check-playwright-testmatch.js` and enforces two-way `tests/e2e/*.spec.ts` ↔ `playwright.config.ts` `testMatch` ↔ JSON report parity, adding any spec to `testMatch` automatically activates it in Tier 1 and Tier 2.
- **Unit C3 (`tests/fault/vitest.fault.config.js`)**: Running in Tier 2 (`property-and-fault`, floor 60, observed 63/63 pass) and before every merge: step `Fault-injection suite` of the `test` job in `ci.yml`, judged by the same results check (report `test-results/ci/fault.json`), and the last tier of `npm run test:all`.
- **Lane C event simulation**: Marked with `# TODO(C)` in Tier 3 (`.github/workflows/ci-soak.yml`).
- **Unit F1 (`tests/vpcsc/vitest.vpcsc.config.js`)**: Wired in Tier 2 (`vpcsc-roundtrip`). Checks `/usr/sbin/pcscd`, `/usr/lib/pcsc/drivers/serial/libifdvpcd.so`, and that `python3` imports the two modules the venv takes from the host (`Cryptodome`, `virtualsmartcard`, the `HOST_IMPORTS` of `tools/vpcsc/setup-venv.sh`); when any of them is absent on stock `ubuntu-latest`, emits an explicit `::warning::` and writes `test-results/vpcsc/capability.json`. When every capability is present, runs Vitest with `VPCSC_TRANSCRIPT=test-results/vpcsc/transcript.json` and passes both `vpcsc=test-results/vpcsc/vpcsc.json` and `vpcsc-transcript=test-results/vpcsc/transcript.json` to `check-test-results.mjs`. If neither `vpcsc.json` nor `capability.json` exists, the check step fails closed. Before 2026-12-18 the gate answered `missing import:Cryptodome import:virtualsmartcard` whenever the job ran, and the job was green without running the roundtrip (50156659104, a dispatch on `main` at `0c456e3`, and 50216669380, the one scheduled run before the change, on `main` at `08634c5`): the job's `actions/setup-python` step put a Python 3.12 ahead of the image's own, for which apt builds the two packages, and the job installed neither. Since pull request #234 the job installs what the capability needs, `vsmartcard-vpcd`, `python3-pycryptodome` and `python3-virtualsmartcard` among it, each a requirement of the apt step and not a best effort, and has no `actions/setup-python` step. An image that lacks one of them fails the job at that step; the gate is left with what apt installed at another path. The 15 phases have run on a hosted runner in dispatches only so far: 50215093642 on the throwaway branch `w3/ext-vpcsc-probe`, then 50220172017, 50220797821, 50221365440, 50226942576 and 50228158451 from pull request #234; no scheduled run had run them when this was written. The rig runs there as the unprivileged `runner` user: `tools/vpcsc/up.sh` and `down.sh` start and stop their transient unit through passwordless sudo (`tests/vpcsc/launcherScripts.test.ts` pins both ways).
- **Hardware runner label & environment**: Tier 4 requires `runs-on: [self-hosted, linux, nfc-hardware-lab]` (does not exist yet) and references GitHub Environment `hardware-lab`. Approval rules live in repository settings and are **not** in force until an administrator creates `hardware-lab` with a required reviewer (see Section 6, Owner Action #1).

---

## 2. Anti-Silent-Skip and Floor Detection

- **Script**: `scripts/ci/check-test-results.mjs` (pure ESM, zero added npm dependencies, unit-tested in `tests/ci/checkTestResults.test.ts`). Imports `parsePlaywrightTestMatch` from `scripts/check-playwright-testmatch.js` so there is a single parser for `playwright.config.ts`.
- **Allow-list & floors**: `scripts/ci/skip-allowlist.json`.

### What Fails the Gate

1. **Missing, unreadable, or malformed report file**, or an unknown tier name (fail-closed).
2. **Zero tests/phases executed or passed** (`total === 0` or `passed === 0`).
3. **Any test, suite, or phase failure** (`numFailedTests > 0`, `numFailedTestSuites > 0`, `success === false`, Playwright `stats.unexpected > 0` or `errors.length > 0`, `vpcsc-transcript` `result !== "PASS"` or any phase `ok !== true` or duplicate phase name).
4. **Flaky Playwright tests** (`stats.flaky > maxFlaky`, default `maxFlaky = 0`).
5. **Passed count below committed floor** (`passed < minPassed`) with per-tier slack capped at `<= 20` (measured at E4b tip / base `1a00daf`):

| Tier | Format | Measured Passing | Committed Floor (`minPassed`) | Slack (Measured − Floor) | Allowed Skips (Per-Rule `maxCount`) |
|---|---|---:|---:|---:|---|
| `vectors` | `vitest` | 49 | 49 | 0 | none (0) |
| `unit` | `vitest` | 3017 (3014 at base `1a00daf`) | 3010 | 7 (4 vs base) | 1 (`workerProducer.test.ts`, `maxCount: 1`) |
| `do` | `vitest` | 296 | 290 | 6 | none (0) |
| `integration` | `vitest` | 160 | 155 | 5 | 1 (`ledgerModel.test.ts`, `maxCount: 1`) |
| `fault` | `vitest` | 63 | 60 | 3 | none (0) |
| `property` | `vitest` | 102 | 100 | 2 | none (0) |
| `ledger-stress` | `vitest` | 25 | 25 | 0 | none (0) |
| `soak-load` | `vitest` | 10 | 10 | 0 | none (0) |
| `vpcsc` | `vitest` | 1 (Vitest wrapper in `roundtrip.vpcsc.mjs`) | 1 | 0 | none (0) |
| `vpcsc-transcript` | `vpcsc-transcript` | 15 (`roundtrip.py` phases: 6 positive + 9 error models; verified on `evidence/F/transcript.json`) | 15 | 0 | none (0) |
| `e2e-local` | `playwright` | 134 | 130 | 4 | 15 across 4 rules: `dashboard.spec.ts` relay (`maxCount: 2`), `dashboard.spec.ts` UI (`maxCount: 2`), `hardware-financial.spec.ts` (`maxCount: 7`), `hardware-lifecycle.spec.ts` (`maxCount: 4`) |

*Floor-slack honesty note*: A `unit` slack of 7 protects 105 of the 140 unit test files from silent deletion (up from 1/130 when the floor was 2800 with 118+ slack); the 35 smallest files (`<= 7` tests each) would not cross the floor alone if deleted individually without triggering another check. `vpcsc` uses floor `1` on the Vitest report because `tests/vpcsc/roundtrip.vpcsc.mjs` wraps all 15 `roundtrip.py` phases in one `it(...)` case; `vpcsc-transcript` enforces the floor of `15` directly on the transcript emitted by `roundtrip.py`.

6. **Any skipped/pending/todo test not matched by `allowedSkips`, OR any allow-list rule exceeding its `maxCount`** (including unaccounted `numPendingTests + numTodoTests` from top-level `describe.skip` suites). Wildcard rules with zero matchers and invalid `maxCount` values (`< 1` or non-integer) are rejected at load time.
7. **Unlisted or unexecuted Playwright specs**: for `e2e-local`, verifies two-way parity between `tests/e2e/*.spec.ts` and `playwright.config.ts` `testMatch` via the shared `parsePlaywrightTestMatch` parser AND asserts every listed spec appeared in `report.json`.

### How to Add a Legitimate Skip

1. Add a skip annotation (Playwright `test.skip(cond, "reason")`) or explicit test title (Vitest).
2. Add the narrowest possible entry to `scripts/ci/skip-allowlist.json` under the specific tier with `file` + `title`/`titlePattern` or `annotation`/`annotationPattern`, an explicit `maxCount`, and a clear `reason` explaining why the skip is permanent or capability-gated.
3. Run `node scripts/ci/check-test-results.mjs` locally against the generated JSON report and include the allow-list diff in the PR for review.

### Verification on Real Reports + Injected Defects

At E4b (`e4b-04-checker-floors-and-l1.log`, plus E4 `e4-09-defect-injection.log`), `check-test-results.mjs` exited `0` on all 10 real reports (`vectors`: 49, `unit`: 3016+1 at measurement / 3017+1 at tip, `do`: 296, `integration`: 160+1, `property`: 102, `ledger-stress`: 25, `fault`: 63, `soak-load`: 10, `e2e-local`: 134+15, `vpcsc-transcript`: 15) and exited `1` on every injected defect:

| Injected Defect | Exit Code | Diagnostic |
|---|---|---|
| Missing report file | `1` | `[unit] report file missing: ...` |
| Zero tests (`total=0, passed=0`) | `1` | `[unit] zero tests executed or passed` + floor breach |
| Unexpected skip in real `unit.json` copy | `1` | `[unit] unexpected skipped test (skipped): ... :: probe unexpected skip probe` |
| Extra copied-annotation skip in real `e2e-local.json` copy (L1 defeat test) | `1` | `[e2e-local] allowedSkips[3] matched 5 skipped test(s), exceeding maxCount=4 (hardware-lifecycle.spec.ts)` |
| Passed count below floor | `1` | `[unit] passed test count ... dropped below committed floor ...` |
| Flaky Playwright test (`flaky=1`) | `1` | `[e2e-local] 1 flaky Playwright test(s) exceeded maxFlaky=0` |
| Truncated / failing `vpcsc-transcript` (unit-tested in `checkTestResults.test.ts`) | `1` | `[vpcsc-transcript] passed phase count 6 dropped below committed floor 15` / `failed phase` / `duplicate phase name` |

---

## 3. Itemized Changes vs. Old Workflows (Reviewable / Vetoable Individually)

1. **Removed `smoke-only` from pull requests (`ci.yml`)**:
   - *Why*: `smoke-only` issued 5 HTTP GET requests against **live production** (`https://boltcardpoc.psbt.me`) on every PR, testing already-deployed production rather than the PR's code. Unrelated production hiccups could fail PRs, while broken PRs passed `smoke-only`.
   - *Where production health is checked instead*: `deploy-production` runs `Production revision read-back` (`scripts/ci/check-deploy-version.sh`) right after `Deploy to production` to verify `/status` reports `$REV` over HTTPS, and then runs `Production smoke test` (`node scripts/live-smoke-test.mjs https://boltcardpoc.psbt.me`) — if the read-back fails, the smoke test is skipped and the job fails red; `posture-watch.yml` asserts production health and default-OFF invariants daily at `05:37 UTC`; `publish-evidence.yml` runs live E2E against production on every push to `main`.
   - *Replacement on PRs*: `e2e-local` runs the full 134-test Playwright suite against an isolated throwaway local Worker with zero remote traffic.
   - *Posture note*: requires explicit owner sign-off before merge to `main` (Section 6, Owner Action #2).
2. **Added Tier 0 (`ci-fast.yml`), Tier 2 (`ci-extended.yml`), Tier 3 (`ci-soak.yml`), Tier 4 (`ci-hardware.yml`)**:
   - *Why*: Separates fast PR/trunk feedback from full PR verification, nightly deep suites (property/model/fault/vpcd), weekly soak runs, and manually triggered hardware runs. None of the new workflows trigger on `push` to `main`.
3. **Removed dead `../ntag424-crypto` clone & build steps (`ci.yml` ×3 jobs, `publish-evidence.yml` ×1 job)**:
   - *Why*: Verified by unit E3 (`DEPENDENCY-REVIEW.md`): zero source or test files import `../ntag424-crypto`; the Worker uses the lockfile-pinned `@ntag424/crypto` tarball (`v1.4.0`). Removes an unpinned `main`-branch clone and unverified `npm install` from deploy jobs.
4. **Removed redundant `node scripts/sync-js-exports.mjs` from `publish-evidence.yml` (E1 carry-over)**:
   - *Why*: Unit E1 made `exports.ts` content-hashed and clean-checkout-ready; `publish-evidence.yml` no longer needs to mutate files before running Playwright. Kept idempotently in `ci-fast.yml`, `ci.yml` (`test`, `e2e-local`), and `ci-extended.yml`.
5. **Single source of truth for pnpm (`package.json` `"packageManager": "pnpm@11.29.0"` + dropped `version: 11` in workflows)**:
   - *Why*: Live CI run `48730382705` (job `149797984125`) installed `pnpm v11.29.0`. Declaring it once in `package.json` removes drift across workflows while keeping `pnpm/action-setup` from erroring on duplicate version declarations.
   - *Coexistence with host pnpm 12*: On this host `/bin/pnpm` is Corepack (default fallback `12.23.0` outside the checkout). With `"packageManager": "pnpm@11.29.0"` in `package.json`, Corepack selects `pnpm 11.29.0` inside this repository (`e4-04-tier0-fast.log`: `pnpm_version=11.29.0`). Lockfile version is `9.0` (only the pnpm 11.29.0 install path was logged locally).
6. **Least-privilege `permissions: contents: read` on all repo-owned workflows and jobs**:
   - *Deploy job audit*: Both `deploy-staging` and `deploy-production` authenticate to Cloudflare exclusively via `secrets.CLOUDFLARE_API_TOKEN` and do not use `GITHUB_TOKEN` write scopes, `id-token`, or `packages`. Setting `contents: read` explicitly removes implicit default write tokens.
7. **`concurrency:` groups (updated in E4b for L2)**:
   - `ci.yml`: `group: ci-${{ github.event.pull_request.number || github.ref }}` with `cancel-in-progress: ${{ github.event_name == 'pull_request' }}` — prevents fork PRs sharing a branch name from cancelling each other, cancels superseded PR pushes immediately, and **serializes** pushes to `main` under `ci-refs/heads/main` without cancelling an in-progress deploy (see Section 6, Owner Action #3).
   - `ci-fast.yml`: `group: ci-fast-${{ github.event.pull_request.number || github.ref }}`, `cancel-in-progress: true`.
   - `ci-extended.yml`, `ci-soak.yml`: `cancel-in-progress: true`.
   - `publish-evidence.yml`, `posture-watch.yml`, `ci-hardware.yml`: `cancel-in-progress: false`.
8. **Pinned third-party Actions by 40-hex commit SHA with full semver tag comments (updated in E4b for I4)**:
   - `actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1`
   - `pnpm/action-setup@73e46992e05b19abd31f2f3c20e0e7370d762115 # v6.1.1`
   - `actions/setup-node@8fccf151e3ba8038c300f83b40c8fd1e94f9c5ce # v7.2.0`
   - `actions/setup-python@6d4fd22b20465ccc0f7354476588e8df7c9ca0e0 # v7.1.0`
   - `actions/upload-artifact@cf430e030ddbb5b0abf93d22962f4752f3646cd9 # v7.0.2`
   - All five SHAs were verified against their exact semver tags via GitHub API on 2026-12-12.
   - *Org reusable workflows (untouched)*: `.github/workflows/gitleaks.yml` and `.github/workflows/conflict-sentinel.yml` reference `Amperstrand/.github/...@main`. Left untouched per scope; `tests/ci/workflows.test.ts` iterates every file in `.github/workflows/` and exempts only those two by name (and asserts they call `Amperstrand/.github/...`).
9. **Timeouts & test report artifacts (updated in E4b for M2)**:
   - `ci.yml`: `test` = `30m`, `e2e-local` = `30m`; **`deploy-staging` and `deploy-production` have no `timeout-minutes`** (matching `main`, adding no new way to cancel a deploy).
   - `ci-extended.yml`: `vitest-core` = `30m`, `e2e-local` = `30m`, `property-and-fault` = `20m`, `vpcsc-roundtrip` = `15m`.
   - `ci-soak.yml`: `soak-load` = `15m`.
   - `ci-fast.yml`: `fast` = `10m`; `ci-hardware.yml`: `hardware` = `10m`; `posture-watch.yml`: `posture` = `10m`; `publish-evidence.yml`: `publish` = `15m`.
   - Added `actions/upload-artifact` with `if: always()` and 5–7 day retention on all test jobs.
10. **`deploy-staging` gating (`needs: [test, e2e-local]` as of PR #142; originally `needs: test` in E4/E4b)**:
    - E4/E4b originally kept `deploy-staging` at `needs: test` so deploy triggers/gating diff stayed minimal while `e2e-local` ran in parallel as a PR check, noting that `test` itself runs full `npm run typecheck`, `vectors:check`, and `check-test-results.mjs` (Section 6, Owner Action #3).
    - **Changed by PR #142 (`1a8a1e0`, unit A10)**: `deploy-staging` now sets `needs: [test, e2e-local]`, so both the Vitest verification tier and the local browser E2E tier must pass before staging or production deploys on `push` to `main`. The literal tier list and the missing guards (`if` and `continue-on-error`) in `tests/ci/workflows.test.ts` were closed by unit A10b (PR #147), which guards that `deploy-staging.needs` includes the browser tier and equals every non-deploy job in `ci.yml`, with no job-level `if` on needed jobs and no `continue-on-error` neutralizing the gate.
11. **`playwright.config.ts:8-9` `ProcessEnv` typing fix (PR #113 unblock)**:
    - Replaced `resolvePlaywrightTarget(process.env)` / `resolveResultsDir(process.env)` with explicit picked properties (`PLAYWRIGHT_BASE_URL`, `PLAYWRIGHT_ALLOW_REMOTE`, `PLAYWRIGHT_PORT`, `PLAYWRIGHT_WEB_SERVER`, `PLAYWRIGHT_RESULTS_DIR`). Avoids TS2559 weak-type mismatch with hoisted `@types/node@18` `NodeJS.ProcessEnv` without any `as any` cast (`e4-01-playwright-typecheck.log`).
12. **E1c & E4b review follow-ups (`tests/buildProvenance.test.ts`, `tests/ci/workflows.test.ts`, `ci.yml`, `ci-extended.yml`)**:
    - Network-guard self-test (M3): targets `https://example.com/` (returns HTTP 200 on an open network) and asserts `exitCode === 7` AND connection-failure stderr (`/Failed to connect|Couldn't connect|Network is unreachable/i`) AND `curlCalls === 0`. Verified in a scratch copy with `unshare` and proxy vars removed that the test fails RED (`expected +0 to be 7`, `e4b-01-m3-guard-scratch-RED.log`).
    - Tightened the `Staging health check` `jq` filter from `contains("\n") | not` to `explode | all(. >= 32 and . != 127)` so all ASCII control characters (`0x00–0x1f`, `0x7f`), including trailing NUL bytes, are rejected immediately on attempt 1.
    - Explicit PyYAML check/install step (L7): every job running the unit tier (`ci.yml:test`, `ci.yml:deploy-production`, `ci-extended.yml:vitest-core`) checks `python3 -c "import yaml"` before running unit tests and installs `python3-yaml` via `apt-get` only if missing.
    - Dynamic workflow policy checks (L4): `tests/ci/workflows.test.ts` scans all files in `.github/workflows/`, exempting only `conflict-sentinel.yml` and `gitleaks.yml`, rejects unrestricted `push:`/`push: {}` and any `push` targeting `main` or `*` outside `ci.yml` and `publish-evidence.yml`, and forbids `secrets.` and `environment: production` in all tier workflows.
    - **Developer notes (documented, intentionally not changed)**: the revision read-back steps (`Staging revision read-back`, `Production revision read-back`, both sourcing `scripts/ci/check-deploy-version.sh`) are bash-only (`for ((...))` fails closed with exit 2 under POSIX `sh -e`); running the unit tier (`npm test`) requires `bash`, `curl`, `jq`, and `python3` with `PyYAML` on `PATH`.

---

## 4. Deploy Job Diff Audit (`ci.yml`)

Between `main` and E4b tip:
- `deploy-staging` and `deploy-production` triggers (`if: github.event_name == 'push' && github.ref == 'refs/heads/main'`), `needs:` chain, `environment: production`, absence of `timeout-minutes`, `CLOUDFLARE_API_TOKEN` secret wiring, `wrangler deploy --define` commands, and `Production smoke test` command are **unchanged** (except the `--define "__BUILD_REVISION__:\"$REV\""` provenance injection from E1).
- The **only** changes inside deploy jobs are:
  1. Removed unused `Clone ntag424-crypto` and `Build ntag424-crypto` steps (per E3).
  2. Pinned `actions/checkout`, `pnpm/action-setup`, `actions/setup-node` by commit SHA with full semver tag comments and removed `version: 11`.
  3. Added explicit `permissions: contents: read`.
  4. Added conditional `Ensure PyYAML for workflow YAML tests` check (`python3 -c "import yaml"`, installing `python3-yaml` only if missing) before `npm test` in `deploy-production` (per E4b L7).
  5. Tightened the `Staging health check` `jq` filter line to reject all ASCII control characters (per E1c follow-up).

---

## 5. Local Reproduction Commands & Observed Results

Commands executed locally under the campaign host gate during E4b (`e4b-01` through `e4b-06` in `/root/handoffs/boltcard-campaign-2026-12/evidence/E/`):

```bash
# Tier 0 (Fast) — observed vectors 1s (49/49)
node scripts/sync-js-exports.mjs
npm run typecheck
npm run lint
npx vitest run tests/ntag424Vectors.test.ts --reporter=default --reporter=json --outputFile=/tmp/vectors.json
node scripts/ci/check-test-results.mjs --report vectors=/tmp/vectors.json

# Tier 1a (PR Verify: Vitest) — observed unit 27s (3016+1 at bf5d152; 3017+1 at tip), do 22s (296), integration 68s (160+1)
npx vitest run --maxWorkers=2 --reporter=default --reporter=json --outputFile=/tmp/unit.json
npm run test:do -- --maxWorkers=2 --reporter=default --reporter=json --outputFile=/tmp/do.json
npm run test:integration -- --maxWorkers=2 --reporter=default --reporter=json --outputFile=/tmp/integration.json
node scripts/ci/check-test-results.mjs \
  --report vectors=/tmp/vectors.json --report unit=/tmp/unit.json \
  --report do=/tmp/do.json --report integration=/tmp/integration.json

# Tier 1b (PR Verify: Local Browser E2E) — observed 142s (134 pass, 15 skip, 0 flaky on port 8895)
DEV_PORTS=8895 npm run test:e2e:local
node scripts/ci/check-test-results.mjs --report e2e-local=test-results/e2e-local/report.json

# Tier 2 (Extended: Property, Ledger Stress, Fault) — observed 2s (102), 78s (25), 24s (63)
npx vitest run tests/property-based.test.ts tests/property/cardLifecycle.property.test.ts tests/property/validation.property.test.ts \
  --maxWorkers=2 --reporter=default --reporter=json --outputFile=/tmp/property.json
LEDGER_STRESS=1 bash tests/ledger/run-ledger-model.sh \
  --reporter=default --reporter=json --outputFile=/tmp/ledger-stress.json
npx vitest run --config tests/fault/vitest.fault.config.js --maxWorkers=2 \
  --reporter=default --reporter=json --outputFile=/tmp/fault.json
node scripts/ci/check-test-results.mjs \
  --report property=/tmp/property.json --report ledger-stress=/tmp/ledger-stress.json --report fault=/tmp/fault.json

# Tier 3 (Soak: repeated load.test.ts) — observed 6s/iter (10/10)
npx vitest run --config vitest.integration.config.js tests/integration/load.test.ts \
  --maxWorkers=2 --reporter=default --reporter=json --outputFile=/tmp/load-iter-1.json
node scripts/ci/check-test-results.mjs --report soak-load=/tmp/load-iter-1.json

# Tier 2 virtual PC/SC transcript checker check (against evidence/F/transcript.json — 15/15 phases)
node scripts/ci/check-test-results.mjs --report vpcsc-transcript=/root/handoffs/boltcard-campaign-2026-12/evidence/F/transcript.json

# Tier 4 (H0 Read-Only Discovery) — observed rc=0, 95 lines (E4 e4-07-tier3-soak-and-h0.log)
bash tools/hw/discover.sh
```

---

## 6. Owner Actions Before Merge to `main` & What Could NOT Be Validated Without a GitHub Runner

### Owner Actions Required Before Merge to `main`

1. **Create the `hardware-lab` GitHub Environment with a required reviewer BEFORE labeling any runner `nfc-hardware-lab` (M1)**: `.github/workflows/ci-hardware.yml` only *references* `environment: hardware-lab`. GitHub auto-creates a referenced environment with **no protection rules**, so manual approval is **not in force** until a repository administrator creates `hardware-lab` and configures required reviewers in GitHub repository settings. (Pre-existing observation from the E4 review: the `production` environment currently has no required reviewers either.)
2. **Approve or revert removal of the read-only production smoke check from pull requests (I1)**: `smoke-only` (which contacted live `https://boltcardpoc.psbt.me` on every PR) was removed from `.github/workflows/ci.yml` and replaced on PRs by `e2e-local` against an isolated local Worker. Production health remains checked after every deploy (`deploy-production`), daily (`posture-watch.yml`), and on every push to `main` (`publish-evidence.yml`), but PRs no longer probe live production. Confirm this posture change or restore `smoke-only` before merging to `main`.
3. **Acknowledge serialized `main` pushes and expanded deploy-gating `test` job (I2, I3)**:
   - Pushes to `main` now serialize under concurrency group `ci-refs/heads/main` with `cancel-in-progress: false`, so a second push queues behind the first (including any wait at `environment: production`).
   - The `test` job that gates `deploy-staging` and `deploy-production` now runs full `npm run typecheck` (instead of `typecheck:src`), `vectors:check`, and `scripts/ci/check-test-results.mjs` (fail-closed on floor breaches, unexpected/excess skips, or Vitest JSON schema changes).

4. **Approve or revert two more deploy-path changes (found by the short review of the orchestrator's change, L4)**:
   - `.github/workflows/ci.yml`, job `deploy-production`: a conditional step, before its unit tests, that runs `sudo apt-get update`
     and installs `python3-yaml` when the module is missing (`ce127e1`). A no-op on today's `ubuntu-latest` image, but a package
     install inside the production deploy job.
   - The concurrency groups of `ci.yml` and `ci-fast.yml` are keyed on `github.event.pull_request.number || github.ref`
     (`fd3540f`): equivalent to the old expression for push and pull request; a push to `main` is never cancelled.

### What Could NOT Be Validated Without a GitHub Runner

State plainly — the following were **not** executed against GitHub Actions:
- **Job timeouts on GitHub-hosted runners (M2)**: no timeout has been exercised on an actual GitHub runner. `test` and `e2e-local` (and Tier 2 `vitest-core` / `e2e-local`) are set provisionally to `30` minutes based on local warm measurements; measure actual cold-runner durations on the first real CI run and ratchet down afterward.
- **Unit-tier runner prerequisites (`python3` (Python 3.11 or later) + `PyYAML`, `bash`, `jq`, `curl`) (L7)**: running the unit tier (`npm test`) requires `python3` (Python 3.11 or later for `tomllib` in `tests/ci/wranglerConfig.test.ts`) with `PyYAML` (`tests/ci/workflows.test.ts`, `tests/ci/deployReadback.test.ts`, `tests/buildProvenance.test.ts` via `tests/ci/buildProvenanceHarness.ts`), `bash`, `jq`, and `curl` (`tests/buildProvenance.test.ts`, `tests/ci/deployReadback.test.ts`). The three unit-tier jobs (`ci.yml:test`, `ci.yml:deploy-production`, `ci-extended.yml:vitest-core`) include a conditional step that checks `python3 -c "import yaml"` and installs `python3-yaml` via `apt-get` only if missing; that `apt-get` fallback path has not been executed on `ubuntu-latest`.
- Actual GitHub Actions trigger dispatch (`pull_request`, `push`, `schedule`, `workflow_dispatch`), concurrency queueing/cancellation, or artifact upload/retention in GitHub's runner environment.
- `actions/setup-node` pnpm cache restore/save and `pnpm/action-setup` reading `"packageManager": "pnpm@11.29.0"` on an `ubuntu-latest` runner image.
- `sudo apt-get install pcscd libpcsclite-dev swig python3-venv vsmartcard-vpcd` on `ubuntu-latest` (on this host `pcscd` and `libifdvpcd.so` were checked read-only; no system packages were installed and no daemons were touched). On the runner since 2026-12-18: first as two lines, the second `vsmartcard-vpcd || true` (runs 50220172017, 50220797821, 50221365440), then as one requirement, `sudo apt-get install -y --no-install-recommends pcscd libpcsclite-dev swig python3-venv python3-pycryptodome python3-virtualsmartcard vsmartcard-vpcd` (run 50226942576).
- GitHub Environment manual approval UI for `hardware-lab` and runner label matching for `[self-hosted, linux, nfc-hardware-lab]`.
- Live deploy jobs (`deploy-staging`, `deploy-production`), `publish-evidence.yml`, and `posture-watch.yml` (forbidden by campaign rules).

All workflow files were validated via PyYAML parsing (`tests/ci/workflows.test.ts`), structural/safety assertions, `bash -n` syntax checks on extracted shell steps, isolated bash execution of extracted guardrail/health-check steps, and local execution of the test commands under the campaign host gate.
