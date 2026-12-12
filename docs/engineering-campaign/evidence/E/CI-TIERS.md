# CI Tiers, Anti-Silent-Skip Gate, and Workflow Hygiene (Unit E4)

Final evidence report for unit **E4 (`ci-tiers`)** on branch `campaign/E4-ci-tiers` (based on campaign trunk `34d50ec`).

---

## 1. CI Tier Matrix

| Tier | Workflow | Triggers | Jobs | What Runs | Expected CI Duration | Locally Measured Duration (warm `node_modules`) | Artifacts (retention) |
|---|---|---|---|---|---|---|---|
| **Tier 0: Fast** | `.github/workflows/ci-fast.yml` | `pull_request` (all), `push` to `campaign/integration` ONLY (never `main` or lane branches) | `fast` | `sync-js-exports`, `npm run typecheck`, `npm run lint`, `vectors:check` (49 tests), `check-test-results.mjs` | < 2 min (~30–45s cached) | **2s** (`e4-04-tier0-fast.log`) | `ci-fast-reports` (`test-results/fast/`, 5d, `if: always()`) |
| **Tier 1: PR Verify & Main Deploy** | `.github/workflows/ci.yml` | `push` to `main`, `pull_request` to `main` (deploy jobs strictly gated on `push` + `refs/heads/main`) | `test`, `e2e-local`, `deploy-staging`, `deploy-production` | `test`: `typecheck`, `lint`, `vectors`, `unit` (2918+1), `do` (257), `integration` (152+1), `check-test-results.mjs`. `e2e-local`: Chromium install + `npm run test:e2e:local` (130+15 against isolated local Worker) + `check-test-results.mjs`. Deploys unchanged on `push` to `main`. | `test`: ~2–3 min; `e2e-local`: ~3–4 min (parallel) | `unit` 26s, `do` 77s, `integration` 81s (`e4-05-tier1-vitest.log`); `e2e-local` 130s (`e4-08-tier1-e2e-local.log`) | `ci-vitest-reports` (5d), `ci-e2e-local-report` (5d), `if: always()` |
| **Tier 2: Extended** | `.github/workflows/ci-extended.yml` | Nightly `03:17 UTC` (`17 3 * * *`) + `workflow_dispatch` | `vitest-core`, `e2e-local`, `property-and-fault`, `vpcsc-roundtrip` | All Tier 1 suites + explicit property suites (102 tests) + `LEDGER_STRESS=1` ledger model (25 tests, 1000-op stress batch) + C3 fault suite (63 tests) + `TODO(A3)` coverage ratchet placeholder + F1 virtual PC/SC roundtrip (capability-gated with loud warning when `libifdvpcd.so` absent) | ~4–6 min per parallel job | `property` 2s, `ledger-stress` 102s, `fault` 55s (`e4-06-tier2-extended.log`) | `extended-vitest-core-reports`, `extended-e2e-local-report`, `extended-property-fault-reports`, `extended-vpcsc-reports` (7d, `if: always()`) |
| **Tier 3: Soak** | `.github/workflows/ci-soak.yml` | Weekly Sunday `04:23 UTC` (`23 4 * * 0`) + `workflow_dispatch` (`duration_seconds`, `max_iterations`) | `soak-load` | Repeated `tests/integration/load.test.ts` (10 tests/iter) inside wall-clock budget (default 180s, max 10 iters), each verified by `check-test-results.mjs`; `TODO(C)` placeholder for lane C event simulation | 3–7 min (bounded by 10 min timeout) | 2 iterations: **81s** (`e4-07-tier3-soak-and-h0.log`, 4.3s vitest/iter + gate/miniflare startup) | `soak-load-reports` (`test-results/soak/`, 7d, `if: always()`) |
| **Tier 4: Hardware Lab** | `.github/workflows/ci-hardware.yml` | `workflow_dispatch` ONLY | `hardware` (`environment: hardware-lab`, `runs-on: [self-hosted, linux, nfc-hardware-lab]`) | Input guardrail + H0 `tools/hw/discover.sh` (read-only); H1–H3 fail-closed guarded placeholders requiring `I_AUTHORIZE_CARD_WRITES=YES` AND a write tier for H2/H3 | < 2 min (H0) | H0 `discover.sh`: rc=0, 95 lines (`e4-07-tier3-soak-and-h0.log`) | `hardware-<tier>-logs` (`test-results/hw/`, 7d, `if: always()`) |
| **Evidence Publish** (existing) | `.github/workflows/publish-evidence.yml` | `push` to `main`, `workflow_dispatch` | `publish` | Unchanged publishing logic (live E2E + dashboard + Nostr/Blossom); hygiene applied only | ~4–5 min | Not run (touches production) | `playwright-report` (30d) |
| **Posture Watch** (existing) | `.github/workflows/posture-watch.yml` | Daily `05:37 UTC`, `workflow_dispatch` | `posture` | Unchanged production default-OFF check; hygiene applied only | ~30s | Not run (touches production) | None (by design) |

### In-Flight Lane Integration Points

- **Unit A3 (`coverage:check`)**: `package.json` does not yet define `coverage:check` on trunk `34d50ec`. A commented `# TODO(A3)` step is placed in `.github/workflows/ci-extended.yml` (`property-and-fault` job).
- **Unit A5 (`tests/e2e/scenarios.spec.ts`)**: Placed with a `# TODO(A5)` marker in `ci.yml` (`e2e-local`) and `ci-extended.yml` (`e2e-local`). Because `check-test-results.mjs` enforces two-way `tests/e2e/*.spec.ts` ↔ `playwright.config.ts` `testMatch` ↔ JSON report parity, adding the spec to `testMatch` automatically activates it in Tier 1 and Tier 2.
- **Unit C3 (`tests/fault/vitest.fault.config.js`)**: Already wired and running in Tier 2 (`property-and-fault`, floor 60, observed 63/63 pass).
- **Lane C event simulation**: Marked with `# TODO(C)` in Tier 3 (`.github/workflows/ci-soak.yml`).
- **Unit F1 (`tests/vpcsc/vitest.vpcsc.config.js`)**: Wired in Tier 2 (`vpcsc-roundtrip`). Checks `/usr/sbin/pcscd` and `/usr/lib/pcsc/drivers/serial/libifdvpcd.so`; when `libifdvpcd.so` is absent on stock `ubuntu-latest`, emits an explicit `::warning::` and writes `test-results/vpcsc/capability.json` rather than failing or skipping silently.
- **Hardware runner label**: Tier 4 requires `runs-on: [self-hosted, linux, nfc-hardware-lab]` (does not exist yet) AND GitHub Environment `hardware-lab` approval.

---

## 2. Anti-Silent-Skip and Floor Detection

- **Script**: `scripts/ci/check-test-results.mjs` (pure ESM, zero added npm dependencies, unit-tested in `tests/ci/checkTestResults.test.ts`).
- **Allow-list & floors**: `scripts/ci/skip-allowlist.json`.

### What Fails the Gate

1. **Missing, unreadable, or malformed report file**, or an unknown tier name (fail-closed).
2. **Zero tests executed or passed** (`total === 0` or `passed === 0`).
3. **Any test or suite failure** (`numFailedTests > 0`, `numFailedTestSuites > 0`, `success === false`, Playwright `stats.unexpected > 0` or `errors.length > 0`).
4. **Flaky Playwright tests** (`stats.flaky > maxFlaky`, default `maxFlaky = 0`).
5. **Passed count below committed floor** (`passed < minPassed`) so a deleted or misfiltered test file cannot pass silently:
   - `vectors`: 49 · `unit`: 2800 · `do`: 250 · `integration`: 150 · `fault`: 60 · `property`: 100 · `ledger-stress`: 25 · `soak-load`: 10 · `e2e-local`: 125.
6. **Any skipped/pending/todo test not matched by `allowedSkips`** (including unaccounted `numPendingTests + numTodoTests` from top-level `describe.skip` suites). Wildcard rules with zero matchers are rejected at load time.
7. **Unlisted or unexecuted Playwright specs**: for `e2e-local`, verifies two-way parity between `tests/e2e/*.spec.ts` and `playwright.config.ts` `testMatch` (same rule as `scripts/check-playwright-testmatch.js`) AND asserts every listed spec appeared in `report.json`.

### How to Add a Legitimate Skip

1. Add a skip annotation (Playwright `test.skip(cond, "reason")`) or explicit test title (Vitest).
2. Add the narrowest possible entry to `scripts/ci/skip-allowlist.json` under the specific tier with `file` + `title`/`titlePattern` or `annotation`/`annotationPattern`, plus a clear `reason` field explaining why the skip is permanent or gated on a specific capability/tier.
3. Run `node scripts/ci/check-test-results.mjs` locally against the generated JSON report and include the allow-list diff in the PR for review.

### Verification on Real Reports + Injected Defects (`e4-09-defect-injection.log`)

At commit `e83f752`, `check-test-results.mjs` exited `0` on all real local reports (`vectors`: 49, `unit`: 2918+1, `do`: 257, `integration`: 152+1, `property`: 102, `ledger-stress`: 25, `fault`: 63, `soak-load`: 10×2, `e2e-local`: 130+15) and exited `1` on every injected defect:

| Injected Defect | Exit Code | Diagnostic |
|---|---|---|
| Missing report file | `1` | `[unit] report file missing: ...` |
| Zero tests (`total=0, passed=0`) | `1` | `[unit] zero tests executed or passed` + floor breach |
| Unexpected skip in real `unit.json` copy | `1` | `[unit] unexpected skipped test (skipped): ... :: probe unexpected skip probe` |
| Passed count below floor (`100 < 2800`) | `1` | `[unit] passed test count 100 dropped below committed floor 2800` |
| Flaky Playwright test (`flaky=1`) | `1` | `[e2e-local] 1 flaky Playwright test(s) exceeded maxFlaky=0` |

---

## 3. Itemized Changes vs. Old Workflows (Reviewable / Vetoable Individually)

1. **Removed `smoke-only` from pull requests (`ci.yml`)**:
   - *Why*: `smoke-only` issued 5 HTTP GET requests against **live production** (`https://boltcardpoc.psbt.me`) on every PR, testing already-deployed production rather than the PR's code. Unrelated production hiccups could fail PRs, while broken PRs passed `smoke-only`.
   - *Where production health is checked instead*: `deploy-production` runs `node scripts/live-smoke-test.mjs https://boltcardpoc.psbt.me` immediately after every production deploy; `posture-watch.yml` asserts production health and default-OFF invariants daily at `05:37 UTC`; `publish-evidence.yml` runs live E2E against production on every push to `main`.
   - *Replacement on PRs*: `e2e-local` runs the full 130-test Playwright suite against an isolated throwaway local Worker with zero remote traffic.
2. **Added Tier 0 (`ci-fast.yml`), Tier 2 (`ci-extended.yml`), Tier 3 (`ci-soak.yml`), Tier 4 (`ci-hardware.yml`)**:
   - *Why*: Separates <2 min PR/trunk fast feedback from full PR verification, nightly deep suites (property/model/fault/vpcd), weekly soak runs, and manually approved hardware runs. None of the new workflows trigger on `push` to `main`.
3. **Removed dead `../ntag424-crypto` clone & build steps (`ci.yml` ×3 jobs, `publish-evidence.yml` ×1 job)**:
   - *Why*: Verified by unit E3 (`DEPENDENCY-REVIEW.md`): zero source or test files import `../ntag424-crypto`; the Worker uses the lockfile-pinned `@ntag424/crypto` tarball (`v1.4.0`). Removes an unpinned `main`-branch clone and unverified `npm install` from deploy jobs.
4. **Removed redundant `node scripts/sync-js-exports.mjs` from `publish-evidence.yml` (E1 carry-over)**:
   - *Why*: Unit E1 made `exports.ts` content-hashed and clean-checkout-ready; `publish-evidence.yml` no longer needs to mutate files before running Playwright. Kept idempotently in `ci-fast.yml` and `ci.yml` (`test`, `e2e-local`) as requested so those workflows remain valid with or without E1.
5. **Single source of truth for pnpm (`package.json` `"packageManager": "pnpm@11.29.0"` + dropped `version: 11` in workflows)**:
   - *Why*: Live CI run `48730382705` (job `149797984125`) installed `pnpm v11.29.0`. Declaring it once in `package.json` removes drift across workflows while keeping `pnpm/action-setup` from erroring on duplicate version declarations.
   - *Coexistence with host pnpm 12*: On this host `/bin/pnpm` is Corepack (default fallback `12.23.0`). With `"packageManager": "pnpm@11.29.0"` in `package.json`, Corepack transparently selects `pnpm 11.29.0` inside this repository (`e4-04-tier0-fast.log`: `pnpm_version=11.29.0`). Both pnpm 11 and pnpm 12 read `lockfileVersion: '9.0'`, share `/root/.local/share/pnpm/store/v11`, and execute `pnpm install --frozen-lockfile` without modifying `pnpm-lock.yaml`.
6. **Least-privilege `permissions: contents: read` on all repo-owned workflows and jobs**:
   - *Deploy job audit*: Both `deploy-staging` and `deploy-production` authenticate to Cloudflare exclusively via `secrets.CLOUDFLARE_API_TOKEN` and do not use `GITHUB_TOKEN` write scopes, `id-token`, or `packages`. Setting `contents: read` explicitly removes implicit default write tokens.
7. **`concurrency:` groups**:
   - `ci.yml`: `cancel-in-progress: ${{ github.event_name == 'pull_request' }}` — cancels superseded PR pushes immediately while **never** canceling an in-progress `main` deploy.
   - `ci-fast.yml`, `ci-extended.yml`, `ci-soak.yml`: `cancel-in-progress: true`.
   - `publish-evidence.yml`, `posture-watch.yml`, `ci-hardware.yml`: `cancel-in-progress: false`.
8. **Pinned third-party Actions by 40-hex commit SHA** (resolved via `gh api` on 2026-12-11):
   - `actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1` (`v7`)
   - `pnpm/action-setup@73e46992e05b19abd31f2f3c20e0e7370d762115` (`v6`)
   - `actions/setup-node@8fccf151e3ba8038c300f83b40c8fd1e94f9c5ce` (`v7`)
   - `actions/setup-python@6d4fd22b20465ccc0f7354476588e8df7c9ca0e0` (`v7`)
   - `actions/upload-artifact@cf430e030ddbb5b0abf93d22962f4752f3646cd9` (`v7`)
   - *Org reusable workflows (untouched)*: `.github/workflows/gitleaks.yml` and `.github/workflows/conflict-sentinel.yml` reference `Amperstrand/.github/...@main`. Left untouched per scope; recommendation: pin both to commit SHAs or immutable release tags once `Amperstrand/.github` adopts tagged releases.
9. **Timeouts & test report artifacts**:
   - Added `timeout-minutes: 10` on all test jobs (`15` on deploy and `publish-evidence` jobs).
   - Added `actions/upload-artifact` with `if: always()` and 5–7 day retention on all test jobs.
10. **`deploy-staging` gating (`needs: test`)**:
    - Kept `deploy-staging` `needs: test` unchanged so deploy triggers/gating diff stays minimal while `e2e-local` runs in parallel as a required PR check. Owner may change to `needs: [test, e2e-local]` if browser E2E should also gate staging deploys on `main`.
11. **`playwright.config.ts:8-9` `ProcessEnv` typing fix (PR #113 unblock)**:
    - Replaced `resolvePlaywrightTarget(process.env)` / `resolveResultsDir(process.env)` with explicit picked properties (`PLAYWRIGHT_BASE_URL`, `PLAYWRIGHT_ALLOW_REMOTE`, `PLAYWRIGHT_PORT`, `PLAYWRIGHT_WEB_SERVER`, `PLAYWRIGHT_RESULTS_DIR`). Avoids TS2559 weak-type mismatch with hoisted `@types/node@18` `NodeJS.ProcessEnv` without any `as any` cast (`e4-01-playwright-typecheck.log`).
12. **E1c review follow-ups (`tests/buildProvenance.test.ts` & `ci.yml` `Staging health check`)**:
    - Enforced network isolation by construction in `runStagingHealthCheck`: sets `http_proxy`, `https_proxy`, `all_proxy` (and uppercase variants) to closed loopback `http://127.0.0.1:1` with empty `no_proxy`/`NO_PROXY`, AND runs under `unshare -rn` when available on Linux. Added a self-test executing `command curl https://example.com/status` to prove stub bypasses cannot reach the network (`e4-02-e1c-followups.log`).
    - Asserted exact staging URL (`https://boltcard-staging.psbt.me/status`) on every scenario and exercised `gitFail: true`.
    - Tightened the `Staging health check` `jq` filter from `contains("\n") | not` to `explode | all(. >= 32 and . != 127)` so all ASCII control characters (`0x00–0x1f`, `0x7f`), including trailing NUL bytes, are rejected immediately on attempt 1.
    - **Developer notes (documented, intentionally not changed)**: the `Staging health check` step is bash-only (`for ((...))` fails closed with exit 2 under POSIX `sh -e`); running the unit tier (`npm test`) requires both `bash` and `jq` on `PATH` because `tests/buildProvenance.test.ts` executes the extracted step with real `jq`.

---

## 4. Deploy Job Diff Audit (`ci.yml`)

Between trunk `34d50ec` and tip:
- `deploy-staging` and `deploy-production` triggers (`if: github.event_name == 'push' && github.ref == 'refs/heads/main'`), `needs:` chain, `environment: production`, `CLOUDFLARE_API_TOKEN` secret wiring, `wrangler deploy --define` commands, and `Production smoke test` command are **unchanged**.
- The **only** changes inside deploy jobs are:
  1. Removed unused `Clone ntag424-crypto` and `Build ntag424-crypto` steps (per E3).
  2. Pinned `actions/checkout`, `pnpm/action-setup`, `actions/setup-node` by commit SHA and removed `version: 11`.
  3. Added explicit `permissions: contents: read` and `timeout-minutes: 15`.
  4. Tightened the `Staging health check` `jq` filter line to reject all ASCII control characters (per E1c follow-up).

---

## 5. Local Reproduction Commands & Observed Results

All commands below were executed locally against commit `e83f752` (raw logs in `/root/handoffs/boltcard-campaign-2026-12/evidence/E/e4-*.log`):

```bash
# Tier 0 (Fast) — observed 2s, 49/49 vectors
node scripts/sync-js-exports.mjs
npm run typecheck
npm run lint
npx vitest run tests/ntag424Vectors.test.ts --reporter=default --reporter=json --outputFile=/tmp/vectors.json
node scripts/ci/check-test-results.mjs --report vectors=/tmp/vectors.json

# Tier 1a (PR Verify: Vitest) — observed unit 26s (2918+1), do 77s (257), integration 81s (152+1)
npx vitest run --maxWorkers=2 --reporter=default --reporter=json --outputFile=/tmp/unit.json
npm run test:do -- --maxWorkers=2 --reporter=default --reporter=json --outputFile=/tmp/do.json
npm run test:integration -- --maxWorkers=2 --reporter=default --reporter=json --outputFile=/tmp/integration.json
node scripts/ci/check-test-results.mjs \
  --report vectors=/tmp/vectors.json --report unit=/tmp/unit.json \
  --report do=/tmp/do.json --report integration=/tmp/integration.json

# Tier 1b (PR Verify: Local Browser E2E) — observed 130s (130 pass, 15 skip, 0 flaky on port 8895)
DEV_PORTS=8895 npm run test:e2e:local
node scripts/ci/check-test-results.mjs --report e2e-local=test-results/e2e-local/report.json

# Tier 2 (Extended: Property, Ledger Stress, Fault) — observed 2s (102), 102s (25), 55s (63)
npx vitest run tests/property-based.test.ts tests/property/cardLifecycle.property.test.ts tests/property/validation.property.test.ts \
  --maxWorkers=2 --reporter=default --reporter=json --outputFile=/tmp/property.json
LEDGER_STRESS=1 bash tests/ledger/run-ledger-model.sh \
  --reporter=default --reporter=json --outputFile=/tmp/ledger-stress.json
npx vitest run --config tests/fault/vitest.fault.config.js --maxWorkers=2 \
  --reporter=default --reporter=json --outputFile=/tmp/fault.json
node scripts/ci/check-test-results.mjs \
  --report property=/tmp/property.json --report ledger-stress=/tmp/ledger-stress.json --report fault=/tmp/fault.json

# Tier 3 (Soak: repeated load.test.ts) — observed 2 iterations in 81s (10/10 each)
npx vitest run --config vitest.integration.config.js tests/integration/load.test.ts \
  --maxWorkers=2 --reporter=default --reporter=json --outputFile=/tmp/load-iter-1.json
node scripts/ci/check-test-results.mjs --report soak-load=/tmp/load-iter-1.json

# Tier 4 (H0 Read-Only Discovery) — observed rc=0, 95 lines
bash tools/hw/discover.sh
```

---

## 6. What Could NOT Be Validated Without a GitHub Runner

State plainly — the following were **not** executed against GitHub Actions:
- Actual GitHub Actions trigger dispatch (`pull_request`, `push`, `schedule`, `workflow_dispatch`), concurrency cancellation, or artifact upload/retention in GitHub's runner environment.
- `actions/setup-node` pnpm cache restore/save and `pnpm/action-setup` reading `"packageManager": "pnpm@11.29.0"` on an `ubuntu-latest` runner image.
- `sudo apt-get install pcscd libpcsclite-dev swig python3-venv vsmartcard-vpcd` on `ubuntu-latest` (on this host `pcscd` and `libifdvpcd.so` were checked read-only; no system packages were installed and no daemons were touched).
- GitHub Environment manual approval UI for `hardware-lab` and runner label matching for `[self-hosted, linux, nfc-hardware-lab]`.
- Live deploy jobs (`deploy-staging`, `deploy-production`), `publish-evidence.yml`, and `posture-watch.yml` (forbidden by campaign rules).

All workflow files were validated via PyYAML parsing (`tests/ci/workflows.test.ts`), structural/safety assertions, isolated bash execution of extracted guardrail/health-check steps, and local execution of every test command under the campaign host gate.
