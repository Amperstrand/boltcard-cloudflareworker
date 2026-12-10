# TASKS — campaign backlog

Status values: `todo` · `running` · `review` (done, awaiting independent review) · `integrated` ·
`blocked` · `owner` (needs an owner decision) · `dropped` (with reason).

The machine-readable mirror is `tasks.json`. Units are small enough to finish in one lane run.

## Lane A — simulator infrastructure and developer tooling

| ID | Unit | Status | Acceptance |
|---|---|---|---|
| A1 | dev-env: one-command local environment, fail-closed Playwright, `test:e2e:local` | running | `npm run dev` is non-interactive with port/storage isolation and concurrent envs; `npx playwright test` without a base URL runs zero tests; local suite green; benchmark before/after recorded |
| A2 | Parallel shards: N isolated Workers each with its own storage run a Playwright shard; merged results | todo | Local full suite faster than the 145 s baseline with zero flaky results; no shared-Worker parallelism |
| A3 | Coverage tooling and thresholds (evaluate `@vitest/coverage-v8` matching vitest 4.1.12) | todo | Coverage measured per tier and recorded in `PERFORMANCE.md`; a ratchet prevents silent loss |
| A4 | Local evidence manifests and dashboard (extends `scripts/render-test-dashboard.mjs`) | todo | Every run writes a manifest with commit, runtime, lockfile hash, profile, provider, seed; dashboard separates pass / fail / skip / not-implemented / simulator-only / physical |
| A5 | Scenario framework: transport-independent scenarios with provider capability declarations and a generated test matrix | todo | One scenario runs through API client and browser virtual provider; skips are explicit and reported |
| A6 | Virtual-card provider hardening: multiple issuers, key versions, lifecycle transitions, malformed input fixtures | todo | Fixtures reproducible from a seed; synthetic cards clearly labelled |

## Lane B — cryptographic and protocol conformance

| ID | Unit | Status | Acceptance |
|---|---|---|---|
| B1 | Oracle matrix and independent conformance tests (RFC 4493, AN12196, DETERMINISTIC vectors, cross-language fixtures) | queued | `ORACLE-MATRIX.md` complete; new tests kill injected mutants; vendored vectors unchanged |
| B2 | Level-1 protocol tap simulator CLI: deterministic taps for many cards, issuers, key versions, counters, malformed fixtures | todo | Callable from CLI, integration tests and browser tests; output verified by the independent oracle |
| B3 | Payment-adapter contract tests with fake external services (fakewallet, clnrest, proxy, lnurlpay, cashu) | todo | Every adapter has local tests for success, auth failure, insufficient funds, invalid/expired invoice, failure, delay, network error, duplicate, malformed and unknown outcome |
| B4 | Cross-language parity job against bolty-rs fixtures and drift check against ntag424-vectors | todo | Parity runs in CI without network egress |

## Lane C — financial correctness and distributed state

| ID | Unit | Status | Acceptance |
|---|---|---|---|
| C1 | Independent reference ledger + fast-check model-based tests against the real Durable Object | running | Model tests green or every violation is a written finding with a reproduction and seed |
| C2 | Fix findings from C1 (each with independent review) | todo | Regression test fails before the fix and passes after |
| C3 | Fault-injection harness at service boundaries (DO/KV unavailable, stale reads, restart, reset connections, lost external responses, duplicate callbacks) | todo | Each injected failure has a deterministic reproduction and a documented recovery outcome |
| C4 | Event simulation (multi-operator venue, hundreds to thousands of cards, busy periods, shift changes, outages) with independent reconciliation | todo | Seeded runs reconcile to zero discrepancy; any discrepancy becomes a regression |
| C5 | Issue #35: accounting audit export with a consistent snapshot and CSV formula-injection protection | todo | Exported totals equal the ledger at a stated snapshot; regression tests |
| C6 | Issue #34: operator shift handoff report that can be independently reconciled | todo | Per-shift totals reconcile against transactions |
| C7 | Idempotency and reconciliation design review (intent state, outbox) | todo | Written recommendation; no new architecture unless justified |

## Lane D — browser experience and feature completion

| ID | Unit | Status | Acceptance |
|---|---|---|---|
| D1 | Issue #33: USB keyboard-wedge POS input reusing the shared tap input path | todo | Works without NFC; Playwright coverage; no second parser |
| D2 | UX and accessibility workstream: axe-core, device profiles, screenshots, keyboard-only, double-submit, slow network, session expiry | todo | Findings triaged; confirmed usability defects fixed with tests |
| D3 | Issue #36: card expiry / age-out policy (flag-gated, default off, no silent balance loss) | owner (policy) | Design + reversible default; auditable transitions |
| D4 | Issue #37: QR payment links (authorization, expiration, operation-specific) | todo | Safe semantics documented and tested |
| D5 | Issue #14: fiat rail display on POS | todo | Advertised behaviour implemented and tested, or gap documented |
| D6 | Issue #15: cardholder PWA — caching review | todo | No financial operation appears successful offline; tests |

## Lane E — security, architecture and ecosystem alignment

| ID | Unit | Status | Acceptance |
|---|---|---|---|
| E1 | Reproducible build provenance: replace the self-referential `BUILD_REVISION` stamp; evaluate content-hash cache busting | todo | Clean checkout passes lint without interleaved sync commits; deployed revision stays knowable |
| E2 | Threat model and security review (sessions, CSRF, CSP, validation, redirects, outbound requests, secrets, logging, rate limiting, debug/virtual endpoints, dev defaults) | todo | `SECURITY-FINDINGS.md`; each confirmed defect has a regression test, severity, root cause, fix and independent review |
| E3 | Dependency and supply-chain review: Dependabot #113 #114 #115 individually, lockfile integrity, lifecycle scripts, Actions pinning, SBOM | todo | `DEPENDENCY-REVIEW.md` with a decision per update |
| E4 | CI test tiers 0–4: PR speed, caching, skip and empty-suite detection, browser tests against a local Worker, least-privilege permissions | todo | No silent test loss; normal PR feedback fast |
| E5 | Architecture review and incremental refactor (duplicate logic, NFC handling, authorization checks, error handling, dead code, oversized files) | todo | Characterization tests first; mechanical and behavioural changes separated |
| E6 | Mutation-testing pilot on financial and authorization code (evaluate Vitest's built-in mutation testing) | todo | Report of surviving mutants and the assertions added |
| E7 | Update `publish-evidence.yml` for the fail-closed Playwright default (paired with A1) | todo | Owner pipeline unchanged in effect |

## Lane F — hardware readiness and laboratory integration

| ID | Unit | Status | Acceptance |
|---|---|---|---|
| F1 | Virtual PC/SC reader in-repo: virtual NTAG424 behind a lane-private pcscd, real `pcscd-bridge.py`, error models, H0 discovery | queued | Reproducible from a clean checkout; contract test passes against a local Worker; fidelity documented |
| F2 | Hardware test tiers, labgrid acquisition, Robot Framework keywords and orchestration | todo | Suite prepared for H1–H3 with explicit skips; manual steps have instructions and timeouts |
| F3 | Physical provider parity and capability declarations; lab runbook | todo | Same scenarios run on virtual and physical providers where supported |

## Orchestrator

| ID | Unit | Status | Acceptance |
|---|---|---|---|
| O1 | Campaign docs and baseline | running | This directory complete and truthful |
| O2 | Integration gate and draft rollup PR (do-not-merge) | todo | Integration branch green on every tier |
| O3 | Independent reviews of security-critical changes | todo | Review recorded per change |
| O4 | Final report, `AGENTS.md` update, cleanup | todo | `FINAL-REPORT.md`; no orphan processes, temp scripts or unexplained config |
