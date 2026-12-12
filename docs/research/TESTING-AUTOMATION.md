# Testing Automation Research Digest

Date: 2026-12-12
Target repository: `Amperstrand/boltcard-cloudflareworker` (branch `w2/E1-research`, base commit `ec301c1`, forked from `campaign/integration`)
Scope: Research-only survey of testing automation across 17 sibling Amperstrand repositories, the `pr-triage` repository, and external TypeScript / Cloudflare Workers / Playwright testing state of the art, to inform Wave 2 engineering units. No Worker runtime code was modified.

---

## 1. Method and Limits

### 1.1 Sources inspected

All local sibling repositories under `/root/src/` were inspected read-only on 2026-12-12. GitHub default-branch heads and repositories without a local checkout (`specte-rs`, `cashu-nfc-matrix`, and `clboss` default branch) were queried read-only via `gh api` on 2026-12-12. Package versions and publish dates were queried read-only via `npm view` on 2026-12-12. External documentation was fetched on 2026-12-12 from primary vendor sites (`developers.cloudflare.com`, `vitest.dev`, `playwright.dev`, `stryker-mutator.io`, `valibot.dev`, `fast-check.dev`).

Raw survey captures are preserved in the campaign evidence directory under `/root/handoffs/boltcard-campaign-2026-12/evidence/E1/` (`sibling-survey.txt`, `gh-default-heads.txt`, `ts-siblings.txt`, `lnforward-mcpoda.txt`, `conwrt-ccid.txt`, `audit-micronuts-tollgate.txt`, `remaining-siblings.txt`, `gh-only-siblings.txt`, `deep-dive-1.txt`, `deep-dive-2.txt`, `npm-versions-2026-12-12.txt`).

### 1.2 Exact commits read

| Repository | Local checkout HEAD (branch) | GitHub default-branch HEAD (2026-12-12) |
|---|---|---|
| `Amperstrand/boltcard-cloudflareworker` | `ec301c1` (`w2/E1-research`, campaign baseline measured at `1e98f76`) | `8411be9` (`main`; PR #117 merged 2026-12-12T08:11Z) |
| `pr-triage` (`/root/.hermes/cache/scratch/pr-triage`) | `2c98fc0` (2026-12-11) | Local scratch checkout only |
| `Amperstrand/cashu-cf` | `8f4ad9b2` (`sentinel-legion-vm`) | `364e17c3` (`main`) |
| `Amperstrand/conwrt` | `47ac916a` (`master`) | `441f0499` (`master`) |
| `Amperstrand/ccid-firmware-rs` | `65f6fc0d7` (`main`) | `f42d94ea` (`main`) |
| `Amperstrand/specte-rs` | Not checked out locally | `3fc1f682` (`main`) |
| `Amperstrand/cashu-audit` | `05573d9` (`main`) | `05573d9a` (`main`) |
| `Amperstrand/micronuts` | `1d42e1f` (`a2f-record-repair`) | `72587d25` (`main`) |
| `OpenTollGate/tollgate-module-basic-go` (`/root/src/tollgate`) | `226d079d` (`fix/wallet-backend-wiring`) | `959280db` (`main`; no `Amperstrand/tollgate` repo exists on GitHub) |
| `Amperstrand/tollgate-s3-rs` | `ce389a8` (`t7670-port`) | `d6342eb5` (`main`) |
| `Amperstrand/t-a7670g-tollgate` | `e0597f6` (`master`) | `e0597f60` (`master`) |
| `Amperstrand/mfrc522-rs` | `5e4929b` (`ai-experiments`) | `5fabb39e` (`ai-experiments`) |
| `Amperstrand/cashu-nfc-matrix` | Not checked out locally | `25ced2a2` (`main`) |
| `Amperstrand/microfips` | `5a61bb2` (detached `HEAD`) | `5a61bb2a` (`main`) |
| `Amperstrand/lightning-playground` | `e16d0b01` (`main`) | `e16d0b01` (`main`) |
| `Amperstrand/lnforward` | `cb01fac` (`mint-port-hygiene`) | `dbb93b24` (`master`) |
| `Amperstrand/mcp-oda` | `1883691` (`sentinel-legion-vm`) | `0c17ae5f` (`main`) |
| `Amperstrand/bidbook` | `8309fba` (detached `HEAD`) | `3407ce53` (`main`) |
| `Amperstrand/clboss` | `/root/src/clboss-0174-release` at `156c10a` | `9d1f55ec` (`master`) |

### 1.3 Limits

1. Several local sibling checkouts sit on feature or release branches behind GitHub default heads (table above). File paths cited from local checkouts are verified at the local HEAD; paths cited from `specte-rs`, `cashu-nfc-matrix`, and `clboss` are verified against GitHub default heads via `gh api`.
2. Sibling test suites were not executed. Claims about sibling scripts and workflows are verified by reading those files, not by running them.
3. External tool capabilities (Vitest 5.x, `@cloudflare/vitest-plugin`, StrykerJS 10.x, Playwright 1.66, `@valibot/to-json-schema`) were verified from primary vendor documentation and npm registry metadata on 2026-12-12, not by installing or executing them in this worktree.
4. GitHub Actions execution times for this repository's new `campaign/integration` tiered workflows (`ci-fast.yml`, `ci.yml`, `ci-extended.yml`, `ci-soak.yml`, `ci-hardware.yml`) were measured on GitHub runners on 2026-12-12 once PR #117 ran its checks (fast tier 19 to 37 s, pull-request verify tier 1 min 23 s, local browser suite 2 min 17 s at head `ec301c1`; the merge run on `main` at `8411be9` then deployed staging and production, both success). Those figures were read from the Actions run records; the figures in section 3.1 stay the local gate measurements. The scheduled and manual tiers (`ci-extended.yml`, `ci-soak.yml`, `ci-hardware.yml`) have not run on GitHub runners yet (`docs/engineering-campaign/evidence/E/CI-TIERS.md`).
5. No live Worker, staging host, production host, or physical NFC hardware was contacted.

---

## 2. Sibling Project Inventory

| # | Sibling repo | Lang / Runtime | Test stack | CI workflows | Notable testing automation patterns (with path citations) |
|---|---|---|---|---|---|
| 1 | `cashu-cf` | TypeScript / Cloudflare Workers | Vitest (6 configs: `vitest.config.ts`, `vitest.miniflare.config.ts`, `vitest.integration.config.ts`, `vitest.e2e.config.ts`, `vitest.live.config.ts`, `vitest.generated.config.ts`), Miniflare | 11 workflows (`unit-tests.yml`, `integration-tests.yml`, `logging-validation.yml`, `spec-quote-drift.yml`, `smoke-testnut.yml`, `mint-health-monitor.yml`, `nutshell-sync.yml`, `gitleaks.yml`, `conflict-sentinel.yml`, `export-diagrams.yml`, `deploy.yml`) | Adversarial Miniflare spend-matrix booting real wrangler bundles (`scripts/validation/spend-matrix.mjs`), automated logging compliance checker (`scripts/validation/check-logging-standards.sh`), local full-CI mirror hook stripping leaked `GIT_*` env vars (`scripts/local-ci.sh:305`), live tests gated by `RUN_LIVE_TESTS=1` (`vitest.live.config.ts`). |
| 2 | `conwrt` | Python + Rust / OpenWrt routers | pytest, `cargo test`, jsonschema, labgrid | 7 workflows (`ci.yml`, `rust.yml`, `deny.yml`, `device-matrix.yml`, `integration.yml`, `vm-lifecycle.yml`, `vpn-drift-watch.yml`) | Single `make ci` gate (`Makefile:190-196`), positive-only `dorny/paths-filter@v3` avoiding broken glob negations (`.github/workflows/ci.yml:65-106`), self-testing parity guards (`scripts/rust_nostd_parity.py --self-test`, `scripts/sdk_rust_version.py --self-test` in `Makefile:207-213`), cross-language positive + negative corpus parity (`Makefile:225-228`), hard 15-minute job cap against runner hangs (`.github/workflows/ci.yml:114`). |
| 3 | `ccid-firmware-rs` | Rust / STM32 + ESP32 firmware | `cargo test`, Renode USB sim, virtual card stack, fuzz, labgrid HIL | 10 workflows (`ci.yml`, `boot-smoke.yml`, `deny.yml`, `fuzz-nightly.yml`, `hil-bench.yml`, `release.yml`, `renode-usb.yml`, `spec-quote-drift.yml`, `union-matrix.yml`, `virtual-card.yml`) | Single-source-of-truth dynamic CI matrix generator with `check` and `selftest` modes (`tools/union_matrix.py:55-86`), path-filter safeguard that forces all families `true` on `schedule`/`workflow_dispatch` so filters never silence nightly runs (`.github/workflows/ci.yml:18-36`), opt-in `ci-run` label gate paired with an ungated `pr-family-touched` blind-merge check (`.github/workflows/ci.yml:9-30`), `specquotes.toml` drift gate. |
| 4 | `specte-rs` | Python + Rust / hardware wallet port | Spec model, legacy sim, Rust model, generated Robot Framework suites (`tests/robot/`) | None in `.github/workflows/` (local supervised gate) | Stories-as-data (`spec/stories/*.json`) replayed identically across every executor; generated project status strictly from artifacts (`tools/status.py:1-15`); single `tools/gate.sh` checking generated-file freshness (`compile_spec.py --check`, `gen_robot.py --check`, `legacy_map.py --check`, `obligations.py --check`), verifying Robot's last summary line and per-target cargo logs (`tools/gate.sh:10-49`), and sharded Robot execution (`tools/robot_shards.py`) with dedicated shell tests for each gate step (`tools/test_gate_*.sh`). |
| 5 | `cashu-audit` | Python + Node / Cashu conformance suite | Custom Python runners (`conformance/run_arm_lane.py`, `run_matrix.py`), Vitest vendored-corpus leg, Docker mints (`nutshell`, `cdk-cli`) | 6 workflows (`conformance-v2.yml`, `conformance.yml`, `nightly-corpus.yml`, `version-matrix.yml`, `no-private-paths.yml`, `conflict-sentinel.yml`) | Committed baseline divergence gating (`conformance/v2_diff.py`, `conformance/v2-baseline/` in `.github/workflows/conformance-v2.yml:565-568`), explicit per-version expected-fail manifests (`conformance/expected-fail-*.json`), nightly divergence deduped issue filing separating infra failures from verdict regressions (`.github/workflows/nightly-corpus.yml:122-140`), `no-private-paths.yml` hygiene gate. |
| 6 | `micronuts` | Rust / ESP32 + host Cashu | `cargo test`, fuzzing, Trezor-style screen hash fixtures, HIL | 7 workflows (`rust-ci.yml`, `boot-splash-preview.yml`, `conflict-sentinel.yml`, `fuzz-nightly.yml`, `gitleaks.yml`, `hil.yml`, `pages.yml`) | Deterministic UI/journey screen-hash regression checks comparing against committed `screens.fixtures.tsv` and uploading re-recorded fixtures + PNG diffs on drift (`.github/workflows/rust-ci.yml`), demo smoke check. |
| 7 | `tollgate` (`OpenTollGate/tollgate-module-basic-go`) | Go + JS / OpenWrt captive portal | `go test -race`, 26 contract scripts in `tests/contract/` | 8 workflows (`test.yml`, `happy-path.yml`, `router-test.yml`, `count-soak.yml`, `repro-check.yml`, `build-package.yml`, `gitleaks.yml`, `selfhosted-probe.yml`) | Root false-green fence (`guard_test.go` fails deliberately if someone runs `go test ./...` at repo root instead of multi-module runner), zero-dependency `$GITHUB_STEP_SUMMARY` Markdown table wrapper (`.github/scripts/go-test-summary.sh`), cross-file schema-to-struct contract lint (`tests/contract/js-schema-lint.mjs`), docs-facts and build-purity contract checks (`tests/contract/check-docs-facts.py`, `build-purity.sh`). |
| 8 | `tollgate-s3-rs` | Rust / ESP32-S3 | `cargo test`, `cargo clippy`, `cargo deny`, `cargo audit`, adversarial `mock-mint` | 4 workflows (`ci.yml`, `audit.yml`, `deny.yml`, `esp32-check.yml` — all targeting legacy `[self-hosted, legion-vm]`) | Mode-switchable adversarial Cashu mint (`apps/mock-mint`) with real secp256k1 signing and `/_mode` bypass (`valid`, `invalid-sig`, `already-spent`, `wrong-keyset`, `fee-gouge`, `502`, `timeout`, `garbage`) plus 8-case wallet conformance binary (`mint-conformance`). |
| 9 | `t-a7670g-tollgate` | C + Python / ESP32 GSM/WiFi PoC | pytest (`pytest.ini` markers `board`, `boards`, `slow`), `cyd-probe` WiFi STA test client | None | Hardware capability markers (`boards` skips when absent/locked), `specquotes.toml` for 7 internal specs (`TIP`, `HTTP`, `WIFI`, `GSM`, `DISPLAY`, `RESELLER`, `PROBE`), documented bench reset/single-use-fixture disciplines (`AGENTS.md:247-311`). |
| 10 | `mfrc522-rs` | Rust (`no_std` driver) | `cargo test` with `embedded-hal-mock` (`=0.10.0`) | None | Pure unit-testable hardware driver using trait mocks (`Cargo.toml:312`, `src/tests.rs`). No CI automation. |
| 11 | `cashu-nfc-matrix` | Python / Android ADB + NFC bench | pytest (`suites/`), `matrixctl` planner, `vpicc` virtual soak | 1 workflow (`hil.yml`, disabled per owner 2026-12-04 policy) | Bench-state-as-CI-input planner (`matrixctl plan --tier`, `matrixctl survey`), zero-silicon virtual-soak substitution mode (`bench/tap_soak.py --virtual`) with JSONL-to-JUnit wrapping, and a workflow-level failure-visibility self-check (`--inject-bad-read 1` must exit non-zero and classify `read_error_class=tool` in `.github/workflows/hil.yml:343-366`). |
| 12 | `microfips` | Rust / mesh protocol + ESP32 | `cargo test`, `cargo-nextest` (per-test process isolation + slow timeouts), golden vectors, loopback interop | 8 workflows (`ci.yml`, `fips-core-canary.yml`, `firmware-feature-matrix.yml`, `gitleaks.yml`, `m3-artifact-check.yml`, `protocol-drift.yml`, `shc-reaper.yml`, `xx-interop.yml`) | Pinned-commit upstream interop (`NEXT_REF` in `.github/workflows/xx-interop.yml:790`, warn+skip if upstream ref vanishes), expectation-matrix canary that fails on drift in either direction (`PASS`/`KNOWN-FAIL` vs `FAIL`/`IMPROVED` in `.github/workflows/fips-core-canary.yml:432-441`), vendored protocol-constant drift gate (`.github/workflows/protocol-drift.yml`), merge-base vs PR-head byte-identical artifact check (`.github/workflows/m3-artifact-check.yml`), leaked-VM reaper cron (`shc-reaper.yml`). |
| 13 | `lightning-playground` | Python + Bash + TLA+ / Lightning regtest & signet | pytest (`tests_pyln`, `tests_regtest`, `tests_docker`, `tests_relay`), `tla2tools.jar`, `invariants/check.py` | 1 workflow (`splice-ladder.yml`, manual dispatch) | Formal TLA+ state-machine specs (`formal/tla2tools.jar`, `splice-state-machines/*.yaml`), invariant JSON checking (`invariants/splice-invariants.json`), soak ladder recording exact upstream commit SHAs into `$GITHUB_STEP_SUMMARY` and a 90-day ledger artifact (`.github/workflows/splice-ladder.yml:985-1010`). |
| 14 | `lnforward` | TypeScript / Cloudflare Workers (Hono + D1) | Vitest (`@cloudflare/vitest-pool-workers ^0.8.0`), Playwright (`e2e/`) | 3 workflows (`ci.yml` on legacy `[self-hosted, legion-vm]`, `conflict-sentinel.yml`, `gitleaks.yml`) | Env-gated unit vs integration include split (`INTEGRATION_TEST=true` in `vitest.config.ts:41-47`), local `cdk-mintd` fakewallet replacing flaky public `testnut` in E2E (`.github/workflows/ci.yml:158-189`), explicit `.wrangler/state` wipe before D1 migration to guarantee clean state (`.github/workflows/ci.yml:147-156`), `start-server-and-test` script (`package.json:12`). |
| 15 | `mcp-oda` | TypeScript / Node MCP server | Vitest, ESLint, publication leak scanner | 8 workflows (`ci.yml`, `conflict-sentinel.yml`, `conventional-commit.yml`, `deploy.yml`, `gitleaks.yml`, `menu-drift.yml`, `release-please.yml`, `stale.yml`) | Zero-dependency publication leak scanner with Luhn PAN + epoch-ms disambiguation and justified allowlist (`scripts/leak-scan.mjs:150-190`), Vitest secret-hygiene tripwire failing on tracked non-example `.env*` files and hardcoded `process.env.X ?? "<40+ chars>"` fallbacks (`tests/secret-hygiene.test.ts:193-228`). |
| 16 | `bidbook` | Python / Nostr + Cashu prototype | Plain-assert Python suites (`prototype/tests/test_*.py`), Docker `strfry` relay, ruff | None | Single-command `prototype/gate.sh` with `--quick` mode, `flock` exclusion lock against concurrent Docker stack interference, treating unexpected `SKIP` output as `FAIL` so totals never shrink silently, mandatory post-run leftover-container check (`prototype/gate.sh:264-344`), and clause-by-clause `SPEC-MAP.md` distinguishing `REAL` / `SIMPLIFIED` / `DIVERGENT` / `NOT BUILT`. |
| 17 | `clboss` | C++ / CLN plugin | Autotools `make check-TESTS`, Nix flake check, `lcov` coverage | 2 workflows (`build.yml`, `release.yml`) | Hermetic `nix flake check` plus `lcov` HTML/info coverage artifacts uploaded to Codecov and Actions artifacts (`.github/workflows/build.yml:491-560`). |

---

## 3. What This Project Already Has

`Amperstrand/boltcard-cloudflareworker` completed a major testing and engineering campaign (merged by PR #117 on 2026-12-12 as `main` at `8411be9`; known-good stamp `1e98f76` in `docs/engineering-campaign/tasks.json`). Any Wave 2 proposal must build on this baseline rather than duplicate it.

### 3.1 Measured test layers (at `campaign/integration@1e98f76`)

Source: `docs/engineering-campaign/TEST-MATRIX.md:6-30` and `docs/engineering-campaign/evidence/E/CI-TIERS.md:9-18`.

- **Layer 1 — Unit (Vitest, Node env, in-memory DO mock `tests/replayNamespace.ts`)**: 140 files, 3,042 pass + 1 explicit skip (~27 s local). Includes:
  - Security (`tests/security`, 9 files, 102 pass)
  - Cryptographic conformance (`tests/conformance`, 9 files, 328 pass + 1 skip; `npm run vectors:check`, 49 NTAG 424 / NXP / BOLT 11 vectors checked against Core Lightning `bolt11-cli`, `python-bolt11`, and LDK)
  - Property-based (`fast-check` `^4.10.2` in `tests/property` and `tests/property-based.test.ts`, 3 files, 102 pass)
  - Adapter contracts (`tests/adapters` with in-process fakes for CLN REST, proxy, Cashu, LNURL-pay, 6 files, 42 pass)
  - Dev/CI tooling & provenance (`tests/dev` 5 files / 64 pass, `tests/ci` 2 files / 21 pass, `tests/buildProvenance.test.ts`)
- **Layer 2 — Durable Object (`@cloudflare/vitest-pool-workers` `^0.23.0`, real SQLite)**: `tests/do`, 4 files, 308 pass (~22 s local), including `mockConformanceCases.ts` parity against the mock DO.
- **Layer 3 — Integration (`vitest-pool-workers`, full Worker pipeline via `exports.default.fetch`)**: `tests/integration`, 20 files, 166 pass + 1 explicit skip (~68 s local).
- **Layer 4 — Independent reference ledger model (`tests/ledger/run-ledger-model.sh`)**: 28 pass + 1 skip per run (~78 s with `LEDGER_STRESS=1` 1,000-op batch); `LEDGER_STRICT=1` isolates the owner-gated refund decision (`FINDING-1`).
- **Layer 5 — Fault injection (`tests/fault/vitest.fault.config.js`)**: 15 files, 63 scenarios (~24 s local), with `FAULT_STRICT=1` documenting expected vs observed failure behaviour.
- **Layer 6 — Browser E2E (Playwright `^1.64.1`, Chromium, isolated loopback Worker via `npm run test:e2e:local`)**: 15 spec files, 134 pass / 0 fail / 15 skip / 0 flaky (~131–174 s local; `workers: 1` on loopback to avoid workerd DO deadlock per `playwright.config.ts:62-65`). Fail-closed target resolver (`scripts/dev/playwright-target.mjs`) blocks accidental runs against production unless `PLAYWRIGHT_ALLOW_REMOTE=1`.
- **Layer 7 — Real node regtest (opt-in local Docker CLN v26.06)**: `tests/regtest`, 9 scenarios (not in CI).
- **Layer 8 — Virtual PC/SC reader (`tools/vpcsc`, `tests/vpcsc`)**: vsmartcard `vpcd` + lane-private `pcscd`, 15 phases (6 positive + 9 error models), capability-gated in Tier 2 CI.
- **Total automated gate**: 3,516 Vitest tests + 134 Playwright browser tests, median 276 s across 31 passing local gate runs (`docs/engineering-campaign/TEST-MATRIX.md:28-30`).

### 3.2 Structural lint, CI tiers, and anti-silent-skip gate

- **Typecheck & lint (`package.json:46-52`)**: `tsc --noEmit` (`strict: true`, 0 source `any`, plus `tests/e2e` project), `lint:innerhtml` (zero `innerHTML`), `lint:static-script` (all `/static/js/` via `staticScript()` + registry completeness), `lint:build-info` (revision consistency), `lint:testmatch` (`tests/e2e/*.spec.ts` ↔ `playwright.config.ts` allowlist parity), and `tests/security/publicMirrorParity.test.ts`.
- **Pre-commit hook (`.husky/pre-commit`)**: runs `sync-js-exports.mjs`, lint, and typecheck.
- **Tiered GitHub Actions (`docs/engineering-campaign/evidence/E/CI-TIERS.md`)**:
  - Tier 0 (`ci-fast.yml`): PRs + `campaign/integration` push — typecheck, lint, vectors (49), `check-test-results.mjs`.
  - Tier 1 (`ci.yml`): `main` push + PRs to `main` — full Vitest + `e2e-local` + `check-test-results.mjs`; staging/production deploy on `main` push only.
  - Tier 2 (`ci-extended.yml`): nightly `03:17 UTC` + dispatch — Tier 1 + property + `LEDGER_STRESS=1` + fault + capability-gated `vpcsc-roundtrip` + `# TODO(A3)` coverage placeholder.
  - Tier 3 (`ci-soak.yml`): weekly Sunday `04:23 UTC` — repeated `load.test.ts` within wall-clock budget.
  - Tier 4 (`ci-hardware.yml`): `workflow_dispatch` only — H0 `tools/hw/discover.sh` + fail-closed H1–H3 placeholders.
  - Existing monitors: `posture-watch.yml` (daily production default-OFF check), `publish-evidence.yml`, `gitleaks.yml`, `conflict-sentinel.yml`.
- **Anti-silent-skip gate (`scripts/ci/check-test-results.mjs` + `scripts/ci/skip-allowlist.json`)**: enforces per-tier passing floors (`minPassed`, slack <= 20), per-rule skip caps (`maxCount`), `maxFlaky = 0` on Playwright, two-way `testMatch` parity, and `vpcsc-transcript` phase verification.

### 3.3 Already planned or researched (do not re-propose as new)

- **Already researched (`docs/engineering-campaign/evidence/RESEARCH-tooling-and-regtest.md`)**: `@cloudflare/vitest-pool-workers` deprecation in favor of `@cloudflare/vitest-plugin`; removal of `isolatedStorage`/`singleWorker` in pool `0.13.0`; experimental `@cloudflare/test-server`; Wrangler's exported `createTestHarness()`.
- **Already queued in `docs/engineering-campaign/tasks.json` as `todo`**: `A2` (`createTestHarness` pilot + parallel Playwright shards), `A3` (Istanbul coverage ratchet + `@cloudflare/vitest-plugin` migration evaluation), `A4` (local evidence manifests + dashboard), `A5` (scenario framework with provider capabilities), `A6` (virtual-card provider hardening), `B4` (cross-language parity + vector drift), `B5` (vectors LOCK provenance), `B6` (level-1 protocol tap simulator CLI), `C4` (event simulation), `E5` (architecture refactor), `E6` (StrykerJS pilot on Node unit suite), `F2`/`F3` (hardware labgrid/Robot/physical parity).
- **Known remaining gaps in `TEST-MATRIX.md:34-64`**: 6 routes in `ROUTE-INVENTORY.md` have zero test references (`GET /operator/audit/export`, `GET /operator/shift/report`, `POST /api/client-log`, `GET /nfc-uid`, `GET /test-error`, `GET /sw-clear`); `coverage:check` (`A3`) and multi-provider scenarios (`A5`) are unbuilt; CI workflows have no docs-only fast-skip; no `$GITHUB_STEP_SUMMARY` or generated status command exists; `TEST-MATRIX.md` still requires manual updates (evidenced by a duplicated clause at `TEST-MATRIX.md:17-22`).

---

## 4. Tools and Principles Worth Understanding

### 4.1 External ecosystem state of the art (verified 2026-12-12)

1. **`@cloudflare/vitest-plugin` (v1.11.3, published 2026-12-10) & Vitest Istanbul coverage (`@vitest/coverage-istanbul` v5.1.2, published 2026-11-25)**
   - *What*: Official replacement for the deprecated `@cloudflare/vitest-pool-workers` (`0.23.0`, 2026-10-07: *"renamed to `@cloudflare/vitest-plugin`. This package will not receive future updates"*); peers `vitest ^4.1.0 || ^5.0.0`. Cloudflare Workers docs explicitly state that native V8 coverage is **not supported** under the Workers integration and **Istanbul instrumentation is mandatory** (`https://developers.cloudflare.com/workers/testing/vitest-integration/known-issues/`, accessed 2026-12-12). Vitest coverage supports glob-scoped thresholds, object-form `perFile` minimums, `thresholds.autoUpdate` ratcheting, and `coverage.changed` (`https://vitest.dev/config/coverage`, accessed 2026-12-12).
   - *Where seen*: Cloudflare Workers docs, Vitest v5.1.2 docs, npm registry (`npm-versions-2026-12-12.txt`).
   - *Why it matters here*: Closes `# TODO(A3)` in `.github/workflows/ci-extended.yml:128` and unblocks upgrading off deprecated `vitest-pool-workers` without breaking DO/integration suites. Note also that Cloudflare docs flag `vitest` fake timers do not advance SQLite `CURRENT_TIMESTAMP` or KV TTLs — bind JS timestamps explicitly in SQL.
   - *Cost / constraints*: Adding `@vitest/coverage-istanbul` adds instrumentation overhead; run in Tier 2 nightly or scoped to `--coverage.changed` on PRs. Keep `@vitest/coverage-istanbul` version aligned with `vitest` (`4.1.12` today, or upgrade together to `5.1.2` with `@cloudflare/vitest-plugin`).
   - *Unit*: Existing `A3`.

2. **StrykerJS Vitest runner (`@stryker-mutator/core` & `@stryker-mutator/vitest-runner` v10.1.1, published 2026-10-23)**
   - *What*: Automated mutation testing over TypeScript/JS using Vitest as the runner (`vitest.related: true`, `"perTest"` coverage analysis, incremental mode, optional TypeScript checker). Supports Vitest `>=2.0.0`.
   - *Where seen*: Stryker docs (`https://stryker-mutator.io/docs/stryker-js/vitest-runner`, accessed 2026-12-12); npm registry (`npm-versions-2026-12-12.txt`).
   - *Why it matters here*: Every independent campaign review in `tasks.json` manually injected 4–11 mutants and caught real test survivors (e.g., E1b staging check, C3b Cashu replay call). Automating mutation testing on pure logic (`cryptoutils.ts`, `utils/cardAuth.ts`, `utils/validation.ts`, `utils/constants.ts`) turns an ad-hoc review step into a repeatable nightly metric.
   - *Cost / constraints*: Stryker documents hard limitations: `vitest` runner supports `threads: true` only and does **not** support Browser Mode (`https://stryker-mutator.io/docs/stryker-js/vitest-runner`, accessed 2026-12-12). It therefore applies strictly to the Node unit suite (`vitest.config.js`), never `vitest-pool-workers` or Playwright.
   - *Unit*: Existing `E6`.

3. **Playwright 1.64–1.66 failure triage & selection features (`@playwright/test` v1.66.0, published 2026-12-10)**
   - *What*: Built-in `--fail-on-flaky-tests`, `--only-changed [ref]`, `--last-failed`, `--shuffle [seed]`, conditional retries (`retries: [{ count, condition: /regex/ }]`), deferred/isolated `retryStrategy`, and trace retention (`trace: "retain-on-failure"`, already enabled in `playwright.config.ts:53`).
   - *Where seen*: Playwright CLI & Retries docs (`https://playwright.dev/docs/test-cli`, `https://playwright.dev/docs/test-retries`, accessed 2026-12-12).
   - *Why it matters here*: `playwright.config.ts:39` currently sets `retries: 1` on loopback while `check-test-results.mjs` fails on `flaky > 0`. Using `--fail-on-flaky-tests` directly (or conditional retries only for worker-crash messages) plus `--shuffle` in nightly Tier 2 surfaces hidden order-dependence between the 15 serialized specs.
   - *Cost / constraints*: Zero new dependencies; `playwright.config.ts` already uses `@playwright/test ^1.64.1`.
   - *Unit*: Existing `A2` / `W2-E4`.

4. **`@valibot/to-json-schema` (v1.8.1, published 2026-12-04; peer `valibot ^1.5.0`) + schema-driven negative fuzzing**
   - *What*: Converts existing Valibot schemas into standard JSON Schema (draft-07, draft-2020-12, OpenAPI 3.0) with `typeMode` (`input` vs `output`). Pairs with `fast-check` or OpenAPI fuzzers (e.g., Schemathesis) to generate boundary and malformed HTTP request corpora automatically.
   - *Where seen*: Valibot docs (`https://valibot.dev/blog/json-schema-package-upgrade`, accessed 2026-12-12), npm registry (`npm-versions-2026-12-12.txt`), and `conwrt` `make parity-check` (`Makefile:225-228`).
   - *Why it matters here*: This repository already depends on `valibot ^1.6.0` (`package.json:32`) and `fast-check ^4.10.2` (`package.json:17`). Generating schemas from `utils/schemas.ts` enables automated negative-corpus boundary tests asserting that every JSON endpoint rejects invalid inputs with `400` and never leaks `500` or DO exceptions.
   - *Cost / constraints*: One small devDependency (`@valibot/to-json-schema`); zero runtime bundle impact.
   - *Unit*: Proposed `W2-B7`.

5. **Controlled randomness & model-based testing in `fast-check` (`fast-check` v4.11.0, `@fast-check/vitest` v0.6.2 published 2026-12-08)**
   - *What*: Stateful command-sequence shrinking (`fc.modelRun` / `fc.asyncModelRun`) with deterministic seed replay and Vitest integration via `@fast-check/vitest` (peers `vitest ^4.1.0 || ^5.0.0`).
   - *Where seen*: fast-check docs (`https://fast-check.dev/docs/advanced/model-based-testing`, accessed 2026-12-12); already used manually in `tests/ledger/`.
   - *Why it matters here*: `@fast-check/vitest` integrates seed reporting directly into Vitest test titles/failure output, simplifying reproduction of nightly `LEDGER_STRESS=1` failures.
   - *Cost / constraints*: Optional quality-of-life wrapper; current `tests/ledger/` already works well without it.
   - *Unit*: Optional enhancement under `C4` / ledger maintenance.

### 4.2 High-leverage sibling principles

6. **Generated status & step summaries — never hand-transcribed counts**
   - *What*: Compute every count, pass rate, and artifact age programmatically from machine-readable reports; mirror a concise Markdown pass/fail/skip table into `$GITHUB_STEP_SUMMARY`.
   - *Where seen*: `specte-rs` (`tools/status.py:1-15`: *"Numbers come from here, never from a note"*), `bidbook` (`prototype/gate.sh:243-244`), `tollgate` (`.github/scripts/go-test-summary.sh:373-418`).
   - *Why it matters here*: `TEST-MATRIX.md` already suffered a copy-paste repetition bug (`lines 17-22`), and `ci.yml` uploads raw JSON without rendering a human summary in GitHub Actions. `check-test-results.mjs` already parses every tier report; emitting a `$GITHUB_STEP_SUMMARY` table and a local `npm run status` view costs ~80 lines of JS.
   - *Cost / constraints*: Zero dependencies; purely additive to `scripts/ci/check-test-results.mjs`.
   - *Unit*: Proposed `W2-E2`.

7. **Self-testing invariant guards (`--self-test` / seeded-drift checks)**
   - *What*: Every custom lint or CI verification script includes a self-test mode that feeds a synthetic defect and asserts the checker exits non-zero; CI runs the checker **and** its self-test.
   - *Where seen*: `conwrt` (`scripts/rust_nostd_parity.py --self-test`, `scripts/sdk_rust_version.py --self-test` in `Makefile:207-213`), `ccid-firmware-rs` (`tools/union_matrix.py selftest`), `cashu-nfc-matrix` (`tap_soak.py --inject-bad-read 1` in `.github/workflows/hil.yml:346-366`), `tollgate` (`guard_test.go`, `tests/contract/js-schema-lint.mjs`).
   - *Why it matters here*: `scripts/check-innerhtml.js`, `scripts/check-static-script.js`, `scripts/check-build-info.js`, and `ROUTE-INVENTORY.md` generation are critical structural fences; seeding negative fixtures into unit tests or `--self-test` prevents silent regex regressions (the exact bug class caught in E1b/E1c review).
   - *Cost / constraints*: Low — small Node test files, sub-second execution.
   - *Unit*: Proposed `W2-E5`.

8. **Positive-only path filtering that never silences scheduled runs**
   - *What*: Use `dorny/paths-filter` with explicit positive path lists (never `**` plus `!docs/**` negations, which `conwrt` empirically proved fail to exclude docs-only PRs) and force all filter outputs to `true` on `schedule` and `workflow_dispatch` so nightly/manual runs are never silenced.
   - *Where seen*: `conwrt` (`.github/workflows/ci.yml:65-106`), `ccid-firmware-rs` (`.github/workflows/ci.yml:18-36`).
   - *Why it matters here*: Docs-only PRs currently burn ~5–10 minutes of runner time across `ci-fast.yml` + `ci.yml` (`test` + `e2e-local` Chromium install). A positive-only `changes` job with a branch-protection-safe aggregator avoids wasting CI minutes while guaranteeing `main` pushes, nightly schedules, and code PRs always run the full gate.
   - *Cost / constraints*: Must be tested by `tests/ci/workflows.test.ts` and pinned by 40-hex commit SHA per E4b hygiene rules.
   - *Unit*: Proposed `W2-E4`.

9. **Secret-hygiene & publication-leak tripwires in the fast unit tier**
   - *What*: Fast, zero-dependency checks inside `npm test` asserting no tracked `.env*` files (except `.example`), no hardcoded secret fallback literals (`process.env.X ?? "<40+ chars>"`), and no Luhn-valid card numbers, phone numbers, or real IP addresses in tracked docs/tests.
   - *Where seen*: `mcp-oda` (`tests/secret-hygiene.test.ts:193-228`, `scripts/leak-scan.mjs:150-190`), `cashu-audit` (`.github/workflows/no-private-paths.yml`).
   - *Why it matters here*: Complements `gitleaks.yml` with instant pre-push local feedback on exact project policies (synthetic UIDs only, no IPs or phone numbers, no hardcoded `ISSUER_KEY` or `CLOUDFLARE_API_TOKEN` fallbacks).
   - *Cost / constraints*: Zero dependencies, <1 s runtime.
   - *Unit*: Proposed `W2-E3`.

10. **Stories-as-data multi-executor replay + capability-gated plan**
    - *What*: Declare user/card journeys once in structured JSON and execute the same scenarios across direct API, browser virtual card, virtual PC/SC reader, and physical hardware, declaring required capabilities per scenario and recording honest `skipped-missing-capability` verdicts when a tier lacks hardware.
    - *Where seen*: `specte-rs` (`spec/stories/*.json` replayed on spec model, legacy sim, Rust model, Robot), `cashu-nfc-matrix` (`matrixctl plan --tier`, `bench-state.yaml`).
    - *Why it matters here*: Directly implements planned unit `A5` (`TEST-MATRIX.md:54`), removing journey duplication between `tests/integration/`, `tests/e2e/`, and `tests/vpcsc/`.
    - *Cost / constraints*: Medium effort; start with 3 core financial journeys (provision+topup+charge, withdraw+replay claim, terminate+reprovision) before migrating older specs.
    - *Unit*: Existing `A5`.

---

## 5. Steal-List (Ranked by Value / Cost)

Maximum 8 items, ordered highest value-per-effort first. Items matching existing `tasks.json` TODO units cite those unit IDs; new Wave 2 units use `W2-*` IDs.

| Rank | Item | Stolen from | Gap addressed | Cost | Proposed unit | One-line acceptance criterion |
|---:|---|---|---|---|---|---|
| 1 | **Generated CI step summary & local status command** | `tollgate` (`.github/scripts/go-test-summary.sh`), `specte-rs` (`tools/status.py`), `bidbook` (`prototype/gate.sh`) | Eliminates hand-transcribed counts in docs (`TEST-MATRIX.md:17-22`) and adds readable per-tier pass/fail/skip/floor tables to GitHub Actions `$GITHUB_STEP_SUMMARY`. | Low (0.5d, 0 deps) | `W2-E2` | `check-test-results.mjs` writes a Markdown summary table to `$GITHUB_STEP_SUMMARY` (or stdout) for every tier, and `npm run status` prints current counts and artifact ages from JSON reports with unit tests covering missing/stale files. |
| 2 | **Secret-hygiene & leak-gate unit tripwire** | `mcp-oda` (`tests/secret-hygiene.test.ts`, `scripts/leak-scan.mjs`), `cashu-audit` (`no-private-paths.yml`) | Enforces owner leak policy (no tracked non-example `.env*`, no hardcoded secret fallbacks, no IPs/phones/private keys) locally in `npm test` before push. | Low (0.5d, 0 deps) | `W2-E3` | A Vitest file under `tests/security/` runs in <1 s, passes on clean HEAD, and fails on synthetic temp fixtures for each forbidden leak class with documented allowlist justifications. |
| 3 | **Istanbul coverage ratchet + `@cloudflare/vitest-plugin` evaluation** | Cloudflare Workers known-issues docs, Vitest v5 coverage docs, `clboss` (`build.yml` lcov artifacts) | Wires the commented `# TODO(A3)` step in `.github/workflows/ci-extended.yml:128` using Istanbul (required for `workerd`) and ratchets coverage on money/crypto/auth globs. | Medium (1–1.5d, 1 devDep) | `A3` (existing) | `npm run coverage:check` runs Istanbul coverage with glob thresholds on `cryptoutils.ts`, `durableObjects/`, `card/`, and `utils/cardAuth.ts`, fails if a seeded test deletion drops coverage below floor, and runs in Tier 2 CI. |
| 4 | **Positive-only `paths-filter` for docs-only PRs** | `conwrt` (`.github/workflows/ci.yml:65-106`), `ccid-firmware-rs` (`.github/workflows/ci.yml:18-36`) | Stops docs-only PRs from spending 10+ minutes installing Chromium and running 3,650 tests while preserving full runs on code PRs, `main` pushes, and scheduled runs. | Low (0.5d, 1 pinned Action) | `W2-E4` | A docs-only PR skips `test` and `e2e-local` while keeping a required aggregator job green, every code/workflow path triggers full verification, scheduled/dispatch runs force all filters `true`, and `tests/ci/workflows.test.ts` pins these invariants. |
| 5 | **Self-testing lint guards & untested-route drift gate** | `conwrt` (`rust_nostd_parity.py --self-test`), `ccid-firmware-rs` (`union_matrix.py selftest`), `tollgate` (`js-schema-lint.mjs`) | Prevents silent regex rot in the 4 custom `scripts/check-*.js` linters and stops new routes from landing untested (6 routes currently untested per `TEST-MATRIX.md:35-37`). | Low–Med (1d, 0 deps) | `W2-E5` | Every `scripts/check-*.js` script has unit tests injecting at least 2 seeded defects it must catch, and a route-coverage check in `npm run lint` fails if any route outside an explicit allowlist lacks a test reference. |
| 6 | **StrykerJS scoped mutation pilot on Node unit tier** | StrykerJS v10.1.1 Vitest runner docs; campaign manual mutant-injection reviews (`tasks.json`) | Automates the manual defect-injection proof that caught survivors in E1b, C2c, C3b, and C3h across pure crypto, validation, and auth modules. | Medium (1–2d, 2 devDeps) | `E6` (existing) | `npm run test:mutate` executes StrykerJS incremental mutation testing on `cryptoutils.ts`, `utils/validation.ts`, `utils/cardAuth.ts`, and `utils/constants.ts` under the Node Vitest config, reports mutation score to JSON/HTML, and kills >=85% of mutants on the pilot scope. |
| 7 | **Valibot JSON Schema export + negative-corpus API boundary fuzzer** | `@valibot/to-json-schema` v1.8.1, `conwrt` (`parity_negative_check.py`), `tollgate-s3-rs` (`mock-mint` adversarial matrix) | Uses existing `valibot` schemas (`utils/schemas.ts`) to automatically fuzz every JSON API route with boundary/malformed bodies and assert structured `400` responses (zero `500`s). | Medium (1–1.5d, 1 devDep) | `W2-B7` | Every schema in `utils/schemas.ts` exports to JSON Schema cleanly and a fast-check negative-corpus test verifies all JSON POST/PUT endpoints return `400` (never `500` or unhandled exceptions) across 500+ generated invalid payloads. |
| 8 | **Capability-gated stories-as-data scenario runner** | `specte-rs` (`spec/stories/*.json`), `cashu-nfc-matrix` (`matrixctl plan`) | Unifies duplicated card lifecycle journeys across API integration, Playwright browser, and `vpcsc` reader executors (`TEST-MATRIX.md:54`). | High (2–3d, 0 deps) | `A5` (existing) | At least 3 core card journeys are declared once in `tests/scenarios/*.json`, execute unchanged against both integration and browser (`tests/e2e/scenarios.spec.ts`) providers, and explicitly report capability skips when run without reader hardware. |

---

## 6. What Not to Adopt (and Why)

1. **Persistent self-hosted GitHub Actions runners (`[self-hosted, legion-vm]` / `[self-hosted, bench]`)**
   - *Seen in*: `lnforward`, `tollgate-s3-rs`, `cashu-nfc-matrix`, `ccid-firmware-rs`.
   - *Why not*: Removed and prohibited by host owner decision (2026-12-04). Keep Tier 0–3 on GitHub-hosted `ubuntu-latest`; any local-hardware CI run must remain manual and throwaway per host policy.
2. **Native V8 coverage (`@vitest/coverage-v8`) for Durable Object or integration suites**
   - *Seen in*: Vitest default configuration.
   - *Why not*: Cloudflare Workers Vitest integration explicitly documents V8 coverage as unsupported and requires Istanbul (`https://developers.cloudflare.com/workers/testing/vitest-integration/known-issues/`, accessed 2026-12-12). Using V8 only on Node unit tests would split coverage tooling across tiers.
3. **Playwright pixel-diff visual snapshots (`toHaveScreenshot()`) as a PR gate**
   - *Seen in*: Playwright docs (`https://playwright.dev/docs/test-snapshots`, accessed 2026-12-12) and `micronuts` (`screens.fixtures.tsv` in `rust-ci.yml`).
   - *Why not*: Playwright warns that screenshots vary across OS, browser builds, fonts, and headless modes. Maintaining CI-canonical golden PNGs for a responsive Tailwind web UI generates high review churn for low bug-catching power compared to functional DOM/API parity assertions and the existing evidence screenshot dashboard (`scripts/render-test-dashboard.mjs`).
4. **StrykerJS on `vitest-pool-workers` or Playwright suites**
   - *Seen in*: StrykerJS docs (`https://stryker-mutator.io/docs/stryker-js/vitest-runner`, accessed 2026-12-12).
   - *Why not*: `@stryker-mutator/vitest-runner` only supports `threads: true` and does not support Browser Mode; running mutants against Miniflare/workerd or Chromium would fail or take hours. Scope Stryker strictly to pure Node unit tests (`vitest.config.js`).
5. **Opt-in `ci-run` PR label gate**
   - *Seen in*: `ccid-firmware-rs` (`.github/workflows/ci.yml:9-30`).
   - *Why not*: Designed for heavy cross-compiled embedded firmware matrices with many WIP PRs. `boltcard-cloudflareworker` had two open pull requests on 2026-12-12 and a hosted gate whose longest job took 2 min 17 s on PR #117; an opt-in label adds friction and requires extra blind-merge machinery (`pr-family-touched`). Positive-only `paths-filter` for docs-only PRs (`W2-E4`) achieves the savings cleanly.
6. **Automated bot commits back to `main` from nightly workflows**
   - *Seen in*: `cashu-audit` (`.github/workflows/nightly-corpus.yml:597-607`).
   - *Why not*: Creates push-race conflicts when `main` moves during the nightly run (recorded in `cashu-audit` issue #49) and weakens least-privilege `permissions: contents: read` enforced across all workflows here (`CI-TIERS.md:100`). Publish nightly state via Actions artifacts or the existing external evidence pipeline instead.
7. **TLA+ formal specification (`tla2tools.jar`) and Nix flake builds**
   - *Seen in*: `lightning-playground` (`formal/tla2tools.jar`), `clboss` (`flake.nix`).
   - *Why not*: Each card maps to a single-threaded Durable Object (`AGENTS.md`), not a multi-party distributed Lightning splicing state machine. Fast-check model-based tests against the independent reference ledger (`tests/ledger/`) already verify accounting and versioned-claim invariants at a fraction of the maintenance cost.
8. **Live public Cashu mints or production URLs in PR CI**
   - *Seen in*: Historical `testnut` throttling documented in `lnforward` (`.github/workflows/ci.yml:160-164`) and removed `smoke-only` in this repo (`CI-TIERS.md:86-89`).
   - *Why not*: Shared external endpoints cause non-deterministic rate-limit flakes and test deployed code rather than the PR's diff. Keep PR CI 100% hermetic on loopback/in-process fakes (`tests/adapters/fakes/`).

---

## 7. The `pr-triage` Tool: Method, What Applies, and What Does Not

Source: `/root/.hermes/cache/scratch/pr-triage` at commit `2c98fc0` (2026-12-11) — `README.md`, `AGENTS.md`, `docs/disposition.md`, `docs/testing-resources.md`, `docs/fleet-testing-inventory.md`, and `docs/failure-catalogue.md`.

### 7.1 Method

- **Dispose before you review** (`README.md`): Classify PRs into Tier A (superseded — every hunk already on target), Tier B (partial — 70–99% already present), and Tier C/D (unique work) before investing review time. Across multi-agent repos, `pr-triage` observed a median of 87% of open PR lines already merged.
- **Cheapest decisive checks first** (`AGENTS.md`, `docs/disposition.md`): Use `git patch-id` first; require **exact equality** `on_master == added` (never rounded ratios — the `1552/1553` example shows 99.9% can still hide one unmerged line); use blob-level then line-level checks; compute conflict status via `git merge-tree --write-tree <target> <head>` with **no `--merge-base` flag**.
- **Failure catalogue & smallest-fixture reproduction** (`docs/failure-catalogue.md`): Documents real tool bugs — notably forcing `--merge-base` produced a `0/144` false-clean conflict report — and mandates reproducing every disagreement in the smallest standalone fixture before trusting a fix.
- **Testing-resource inventory & honest skip accounting** (`docs/testing-resources.md`, `docs/fleet-testing-inventory.md`): Classifies capabilities into Tier 0 (pure host), Tier 1 (emulated/container), and Tier 2 (physical hardware); every resource declares an explicit availability-check command and mandatory lock discipline. *"Not run: board locked"* is a complete, honest answer; *"never claim a test you did not run."*

### 7.2 What applies to `boltcard-cloudflareworker`

1. **Tiered resource inventory & capability-check contract**: Directly maps onto this repo's 8-layer simulator ladder (Node → workerd → Chromium → Docker CLN regtest → `vpcd`/`pcscd` → physical USB NFC reader). Adopting explicit availability-check commands and honest lock/capability verdicts strengthens `ci-hardware.yml` (Tier 4), `tools/vpcsc`, and planned unit `A5`.
2. **Exact-equality accounting (no rounded green)**: Matches and reinforces `scripts/ci/check-test-results.mjs` (integer floors and per-rule `maxCount` caps) and should govern the upcoming Istanbul coverage ratchet (`A3`) and route-coverage gate (`W2-E5`).
3. **Failure-catalogue discipline for test infrastructure**: Any defect found in `check-test-results.mjs`, `e2e-local.mjs`, or custom lint scripts should land with a minimal fixture test in `tests/ci/` or `tests/dev/` (`W2-E5`).
4. **Conflict pre-check on stacked Wave 2 lanes**: Using `git merge-tree --write-tree origin/main HEAD` (without `--merge-base`) before queuing a 5-minute `w2-gate.sh` run catches real merge conflicts immediately when multiple Wave 2 worktrees run in parallel.

### 7.3 What does not apply right now

- **Automated mass-triage of open PRs**: On 2026-12-12, at the time of the survey, `Amperstrand/boltcard-cloudflareworker` had **2 open PRs** (`#117` campaign rollup and `#113` Dependabot `dev-minor`, per `evidence/E1/sibling-survey.txt:5-7`); the roll-up merged the same morning and the Dependabot one was replaced by its successor. Installing scheduled PR-triage automation here would be unnecessary overhead; invoke `pr-triage` on demand only if an active multi-lane wave accumulates a backlog of overlapping PRs.

---

## 8. Verification Level per Claim

| Section / Claim group | Verification level | Evidence / Citation |
|---|---|---|
| Section 1: This repo HEAD (`ec301c1`), the open PRs at survey time (#117, #113), 14 open issues, sibling local HEADs and GitHub default heads | **verified by run** | `git rev-parse`, `gh api`, `gh pr list`, `gh issue list` captured in `/root/handoffs/boltcard-campaign-2026-12/evidence/E1/sibling-survey.txt` and `gh-default-heads.txt` (2026-12-12). |
| Section 2: Sibling repo workflows, scripts, Makefiles, `pytest.ini`, `vitest.config.ts`, `guard_test.go`, `tools/gate.sh`, `tools/status.py` | **verified by reading** | Read-only inspection of 15 local checkouts under `/root/src/` and 3 GitHub API fetches (`specte-rs`, `cashu-nfc-matrix`, `clboss`) recorded in `evidence/E1/*.txt` (2026-12-12). |
| Section 2: Runtime behavior of sibling scripts/workflows | **not verified** | Sibling repositories are read-only and their test suites were not executed. |
| Section 3: Existing test counts, local durations, route gaps, CI tier design, and `tasks.json` backlog | **verified by reading** (previously measured by campaign gate at `1e98f76`) | `docs/engineering-campaign/TEST-MATRIX.md`, `docs/engineering-campaign/evidence/E/CI-TIERS.md`, `docs/engineering-campaign/tasks.json`, `package.json`, `playwright.config.ts`, `.github/workflows/ci*.yml`, `scripts/ci/check-test-results.mjs`. |
| Section 3: Live GitHub Actions execution of the pull request and deploy tiers (`ci-fast.yml`, `ci.yml`) | **verified by reading the run records** | PR #117 at head `ec301c1` and the merge run on `main` at `8411be9`: fast tier, verify tier, local browser suite, secret scan, `deploy-staging` and `deploy-production` all success, 2026-12-12. |
| Section 3: Live GitHub Actions execution of the scheduled and manual tiers (`ci-extended.yml`, `ci-soak.yml`, `ci-hardware.yml`) | **not verified** | None of them has run on a GitHub runner yet. |
| Section 4: Latest npm package versions, publish dates, peer dependencies, and deprecation notice on `@cloudflare/vitest-pool-workers` | **verified by run** | `npm view` queries captured in `/root/handoffs/boltcard-campaign-2026-12/evidence/E1/npm-versions-2026-12-12.txt` (2026-12-12). |
| Section 4: Cloudflare Workers Istanbul requirement, Vitest coverage config options, StrykerJS Vitest `threads: true` limitation, Playwright CLI/retry/snapshot options, `@valibot/to-json-schema`, fast-check MBT | **verified by reading** | Fetched primary docs on 2026-12-12: `developers.cloudflare.com/workers/testing/vitest-integration/known-issues/`, `vitest.dev/config/coverage`, `stryker-mutator.io/docs/stryker-js/vitest-runner`, `playwright.dev/docs/test-retries`, `playwright.dev/docs/test-snapshots`, `playwright.dev/docs/test-cli`, `valibot.dev/blog/json-schema-package-upgrade`, `fast-check.dev/docs/advanced/model-based-testing`. |
| Section 4–5: Compatibility of installing `@cloudflare/vitest-plugin`, `@vitest/coverage-istanbul`, StrykerJS, or `@valibot/to-json-schema` in this repository | **not verified** | No dependencies were installed and no prototype was run in this research-only unit. |
| Section 6: Host policy banning persistent self-hosted CI runners | **verified by reading** | Host `AGENTS.md` (owner decisions 2026-12-04 and 2026-12-05) and `Amperstrand/cashu-nfc-matrix` `AGENTS.md` (`evidence/E1/gh-only-siblings.txt:403-410`). |
| Section 7: `pr-triage` method, failure catalogue, and resource inventory rules | **verified by reading** | `/root/.hermes/cache/scratch/pr-triage` at `2c98fc0` (`README.md`, `AGENTS.md`, `docs/disposition.md`, `docs/testing-resources.md`, `docs/fleet-testing-inventory.md`, `docs/failure-catalogue.md`). |
| This worktree's lint, typecheck, and full local gate after adding this document | **verified by run** | Verified via husky pre-commit hook and `w2-gate.sh E1 /root/src/worktrees/bcw-E1` prior to push (see PR verification section). |
