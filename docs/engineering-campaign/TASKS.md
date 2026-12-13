# TASKS — campaign backlog

Status values: `todo` · `queued` · `running` · `review` (done, awaiting independent review) ·
`integrated` (merged into `campaign/integration` and green on the integration gate) · `blocked` ·
`owner` (needs an owner decision) · `dropped` (with reason).

The machine-readable mirror is `tasks.json`. Units are small enough to finish in one lane run.

## Lane A — simulator infrastructure and developer tooling

| ID | Unit | Status | Acceptance / note |
|---|---|---|---|
| A1 | dev-env: one-command local environment, fail-closed Playwright, `test:e2e:local` | integrated (6fd6ba1); review = REQUEST CHANGES (11 findings, 1 high) → fix-up A1b | `npm run dev` non-interactive with port/storage isolation and concurrent envs; `npx playwright test` without a base URL runs zero tests; local suite green; benchmark recorded in `evidence/A/benchmark.md` |
| A1b | Fix-up for the independent review of A1: `dev:status` ignores `DEV_ENV` (high), orphaned Worker after launcher death, swallowed Ctrl-C during start, hard-killed runner, `*.localhost`, explicit default port, raw env reads in four specs, CONTRIBUTING URL, CLI wiring tests | integrated (b9988f7, gate PASS) | Every finding fixed with a regression test; the two surviving mutants killed; details in `evidence/REVIEWS.md` |
| A2 | Isolated Workers per Playwright worker via wrangler `createTestHarness()` (pilot), then parallel shards | todo | Research shows `createTestHarness()` is already exported by the installed wrangler and is the documented replacement for a shared `wrangler dev`; `workers: 1` stays the default until memory is measured on this host |
| A3 | Coverage tooling and ratchet | todo | Research: `@vitest/coverage-istanbul` 4.1.12 is the provider that works with the installed pool (V8 is listed as unsupported in Cloudflare's known issues). Also evaluate migrating the deprecated `@cloudflare/vitest-pool-workers` 0.23.0 to `@cloudflare/vitest-plugin` as an isolated change |
| A4 | Local evidence manifests and dashboard (extends `scripts/render-test-dashboard.mjs`) | todo | Every run writes a manifest with commit, runtime, lockfile hash, profile, provider, seed; dashboard separates pass / fail / skip / not-implemented / simulator-only / physical |
| A5 | Scenario framework: transport-independent scenarios with provider capability declarations and a generated test matrix | todo | One scenario runs through API client and browser virtual provider; skips are explicit and reported |
| A6 | Virtual-card provider hardening: multiple issuers, key versions, lifecycle transitions, malformed input fixtures | todo | Fixtures reproducible from a seed; synthetic cards clearly labelled |

## Lane B — cryptographic and protocol conformance

| ID | Unit | Status | Acceptance / note |
|---|---|---|---|
| B1 | Oracle matrix and independent conformance tests (RFC 4493, AN12196, DETERMINISTIC vectors, cross-language fixtures) | integrated (6c2ec7f); review = APPROVE WITH FOLLOW-UPS | 240 new conformance tests in 7 files; oracles verified independent by the reviewer (549 values recomputed with a separate implementation, 0 unexplained mismatches); vendored vectors byte-identical; mutant script made hard-link-safe on the trunk; follow-ups = B2 |
| B2 | Conformance follow-ups from the review — tests: regenerate the even-byte negative, add a missing-`c` fail-open negative and an ISSUER_KEY-only K1 case, tighten lenient assertions, generator hygiene. Production fixes with regression tests and independent review: BOLT 11 double hashing and padding (B-F10), non-hex `c=` answering 500 on the tap path (B-F1), exact status assertions in `tests/crypto-fuzz.test.ts` (B-F2) | integrated (eaf32e5, gate PASS) — independent review APPROVE WITH FOLLOW-UPS; follow-ups are B2b | Each production fix flips its KNOWN DEFECT pin; regression test fails before the fix |
| B6 | Level-1 protocol tap simulator CLI: deterministic taps for many cards, issuers, key versions, counters, malformed fixtures | todo | Callable from CLI, integration tests and browser tests; output verified by the independent oracle |
| B3 | Payment-adapter contract tests with fake external services; opt-in regtest lane for `clnrest` | reviewed (gate PASS at db886ab; the timeout commit reviewed with C3f) — adapter fakes and 40 contract tests; opt-in regtest lane (9 scenarios on real CLN v26.06); outbound timeout on the CLN REST pay call recorded as unknown | Research: `Amperstrand/lightning-playground` already has a regtest compose stack with `clnrest` enabled and its images are on this host. The adapter makes one call: `POST {host}/v1/pay` with a `Rune` header |
| B2b | Fix-ups from the independent review of B2 | integrated (b8a8b14, gate PASS) — shared hex guards at the four c gates, long tag-9 fallback addresses decode, feature-bit oracle fixtures from three outside decoders | Each follow-up red-first; odd-length hex `c` no longer 500; decoder never throws; feature bits pinned to an independent oracle or labelled |
| B4 | Cross-language parity job against bolty-rs fixtures and drift check against ntag424-vectors | todo | Parity runs in CI without network egress |
| B5 | Vectors provenance: `tests/conformance/ntag424-vectors/LOCK` names an older commit than tag `vectors-v1` (content identical) | todo | Provenance-only correction; vendored bytes unchanged |

## Lane C — financial correctness and distributed state

| ID | Unit | Status | Acceptance / note |
|---|---|---|---|
| C1 | Independent reference ledger + fast-check model-based tests against the real Durable Object | integrated (1e63ea2, with the C2 merge; gate PASS at 75a6d1a) | Model tests green or every violation is a written finding with a reproduction and seed |
| C2b | Fix F5 F6 F7 F8; refund-semantics decision package (F1) | reviewed (gate PASS at 403fd0a, clean re-run at d421989) — strict amounts, voids of POS charges only, append-only shift records, numeric contract on restore; void cap and Durable Object rule with C3e | Each fix red-first; strict reproductions green; F1 = owner decision document |
| C2 | C1 finding documents; seed-robust model; fix F2 and F3 (withdrawal lifecycle) | reviewed — APPROVE WITH FOLLOW-UPS (merged at 1e63ea2, gate PASS at 75a6d1a); follow-ups = C2c: double settlement after the operator activation form (pre-existing), stale claims blocking a reprogrammed card (introduced by the F3 fix), deny-list gates | Strict reproductions for F2/F3 green after the fix; at least 3 seeds and a 200-run pass green
| C2c | Replay claims across activation and reprovisioning: ledger finding 9 (activation form), stale claims after reprovisioning, allow-list gates, post-fix seed evidence, document proposals | reviewed — APPROVE WITH FOLLOW-UPS (merged at 2603ab3, gate PASS at 44498f6); follow-ups = C2d (programming-flow reset, activation-form downgrade, stale-snapshot clear, operator-tap activation) | Strict ledger run passes F2, F3 and F9; a same-keys reactivation replay is refused; a reprogrammed card's first taps are accepted |
| C2d | The operator activation form gives a re-keyed card its old keys back and replaces its payment method (C2R-4); operator-tap activation clears stale claims; activate page reports success as an error | reviewed — APPROVE WITH FOLLOW-UPS (merged at e12c960, gate PASS at 6d7d7d4); follow-ups: claims must carry the key version (open double-settlement window, from reading) and contract clean-up (C3e) | After the form, an old-key callback is still refused and the config is unchanged |
| C3 | Fault-injection harness at service boundaries (DO/KV unavailable, stale reads, restart, reset connections, lost external responses, duplicate callbacks) | integrated (dfef199, gate PASS) — six findings documented, fixes in C3b, C4, C2, C2b | Each injected failure has a deterministic reproduction and a documented recovery outcome |
| C3b | Fix the Cashu tap routing defect (pre-existing on main), fail closed on a DO config read error, index metadata on wipe; re-index design decision | reviewed — APPROVE WITH FOLLOW-UPS (merged at 545878c, gate PASS at 30207b8); no high or medium finding; follow-ups = C3d | FAULT-FINDING-5 and -1 asserted fixed in default mode; full-pipeline Cashu regression test |
| C3d | C3b review follow-ups: 503 on two config-failure paths, a Cashu routing test that asserts the replay bookkeeping, three fail-closed call-site tests, one strict-GET helper | integrated (6a32a10, gate PASS with the fault suite as a gate step) — 503 on two config-failure paths, Cashu routing test with a replay assertion, three call-site tests, one strict-GET helper | Deleting the Cashu replay call fails a test; the three call sites are guarded |
| C3c | Idempotency keys for operator top-up and POS charge; honest settlement outcome model | reviewed (gate PASS at aecb616) — lifecycle gate inside the Durable Object and on the LNURL-pay callback; idempotent top-up and POS charge; transmitted marker and unknown instead of failed; follow-ups with C3g and C3f | A retried request applies once; five outcomes distinguishable in durable state |
| C3e | Withdrawal claims and counter marks carry their key version (C2d review M1, residual 8) | reviewed (gate PASS at d51c1d8) — claims and counter marks carry their key version; nothing deletes a claim; /reset retired; the backfill finding of the review fixed red first; the reference model with C3h | Red first for the interleavings (a), (b) and (e); nothing deletes a claim or a mark; /reset retired. Not done by the lane: the void rule and cap inside the Durable Object, and the reference model's claim rule (unit C3h) |
| C3g | Operator pages keep one idempotency key per submission, work on an insecure origin, and both facts are tested (C3c review M2, L3) | reviewed (gate PASS at 3a4a35d; reviewed with C3f) — insecure-origin key derivation, browser idempotency cases, concurrent same-key test; free-amount POS charge fixed | To be reviewed together with C3f |
| C3f | Settlement fix-ups: every non-201 2xx unknown, marker fails closed, restore keeps the marker, a settled invoice is not recorded a second time (C3c review M1, L1, L2, L4, L5; B3 open risks) | reviewed (merged at 9cd6d11, gate PASS at 1a00daf) — every non-201 2xx and every lost answer is unknown; the marker fails closed; a restore keeps the marker; a settled invoice is not recorded a second time; independent review: APPROVE WITH FOLLOW-UPS; open rows C3FR-4 to C3FR-8 | Red first per deliverable |
| C3h | The Durable Object enforces the void rule and caps the reversal; the reference ledger model follows the versioned claims (C2b review 1 and 4; C3e not-done) | reviewed (merged at e7a6796, gate PASS at 55ca427) — the Durable Object voids only a POS charge, never one already voided, and never past the balance ceiling; the reference model follows the versioned claims (28 ledger tests per seed); independent review: APPROVE WITH FOLLOW-UPS; open rows C3HR-3 to C3HR-5 | Red first per deliverable; ledger seeds green; strict fails only for FINDING-1 |
| C4 | Event simulation (multi-operator venue, hundreds to thousands of cards, busy periods, shift changes, outages) with independent reconciliation | landed on campaign/rc-completion (`48cd851`) — `tests/integration/eventSimulation.test.ts` (smoke/medium/stress profiles, seeded RNG, `04C0..` UIDs, independent reconciler, pins FINDING-1 refund sign; the absorbed-retry overcount is fixed and asserted at zero, D-039); smoke (2 seeds) + medium (40 cards, 5 shifts, 338 ops) green with 0 discrepancies; defect-injection mutant killed | Seeded runs reconcile to zero discrepancy; any discrepancy becomes a regression |
| C5 | Issue #35: accounting audit export with a consistent snapshot and CSV formula-injection protection | todo | Exported totals equal the ledger at a stated snapshot; regression tests |
| C6 | Issue #34: operator shift handoff report that can be independently reconciled | todo | Per-shift totals reconcile against transactions |
| C7 | Idempotency and reconciliation design review (intent state, outbox) | dropped (absorbed by C3c, which implements it) | Written recommendation; no new architecture unless justified — the design review is the written outcome table and adopt/reject record of unit C3c |

## Lane D — browser experience and feature completion

| ID | Unit | Status | Acceptance / note |
|---|---|---|---|
| D1 | Issue #33: USB keyboard-wedge POS input reusing the shared tap input path (+ fix FLAKY-1) | todo | Works without NFC; Playwright coverage; no second parser |
| D2 | UX and accessibility workstream: axe-core, device profiles, screenshots, keyboard-only, double-submit, slow network, session expiry | todo | Findings triaged; confirmed usability defects fixed with tests |
| D3 | Issue #36: card expiry / age-out policy (flag-gated, default off, no silent balance loss) | owner (policy) | Design + reversible default; auditable transitions |
| D4 | Issue #37: QR payment links (authorization, expiration, operation-specific) | todo | Safe semantics documented and tested |
| D5 | Issue #14: fiat rail display on POS | todo | Advertised behaviour implemented and tested, or gap documented |
| D6 | Issue #15: cardholder PWA — caching review | todo | No financial operation appears successful offline; tests |

### Known flaky browser test

| ID | Test | Observed | Cause | Owner |
|---|---|---|---|---|
| FLAKY-1 | `tests/e2e/operator-ui.spec.ts` "Card Audit Page - renders filter buttons and table area" | Integration gate on 6fd6ba1 under host load: failed in 615 ms, passed on retry (the only retry in the run; 128 passed first time + 1 flaky + 15 skipped) | The assertion samples visibility once (`hasTable \|\| hasEmpty \|\| hasLoading`) instead of waiting for the async registry render; the page shows none of the three for a moment | D1 — replace with an auto-retrying expectation; do not raise retries |

## Lane E — security, architecture and ecosystem alignment

| ID | Unit | Status | Acceptance / note |
|---|---|---|---|
| E1 | Reproducible build provenance: replace the self-referential `BUILD_REVISION` stamp; evaluate content-hash cache busting | reviewed — APPROVE WITH FOLLOW-UPS (8 mutants: 7 killed; 1 killed only by the unit tier); follow-ups = E1b | Clean checkout passes lint without interleaved sync commits; deployed revision stays knowable |
| E1b | Build-provenance review follow-ups: revision define on the manual deploy path, content-hash keys for two shell scripts and the stylesheet, tighter audits, fail-closed staging check | reviewed — APPROVE WITH FOLLOW-UPS (merged at 30207b8); follow-ups = E1c | A test pins the define in the deploy script; the audits reject a reverted key and an annotated constant; the staging step fails on a version mismatch. Until this lands, `npm run deploy` from the trunk would ship version "dev" with constant one-year cache keys |
| E1c | E1b review follow-ups: the staging-step test executes the step with stubs, one source of truth for the stylesheet hash, audit false negatives, bounded retry | reviewed — APPROVE WITH FOLLOW-UPS (merged at bcfbe48, gate PASS at 6d7d7d4); nine mutants killed; follow-up: a real network guard for the executed-step test (E4) | A removed exit or a fail-open guard in the staging step fails a test; build:css leaves a clean checkout clean |
| E2 | Threat model and security review (sessions, CSRF, CSP, validation, redirects, outbound requests, secrets, logging, rate limiting, debug/virtual endpoints, dev defaults) | integrated (ed17c64, gate PASS) — independent review APPROVE WITH FOLLOW-UPS; follow-ups are E2b | `SECURITY-FINDINGS.md`; each confirmed defect has a regression test, severity, root cause, fix and independent review |
| E3 | Dependency and supply-chain review: Dependabot #113 #114 #115 individually, lockfile integrity, lifecycle scripts, Actions pinning, SBOM | integrated (gate PASS at 34d50ec) — per-dependency table, PR #113 deferred (typecheck fails with the hoisted node types), 0 runtime and 2 dev-only audit advisories, SBOM, engines declared | `DEPENDENCY-REVIEW.md` with a decision per update |
| E4 | CI test tiers 0–4: PR speed, caching, skip and empty-suite detection, browser tests against a local Worker, least-privilege permissions | reviewed (gate PASS at 6a34a05) — independent review: APPROVE WITH FOLLOW-UPS; follow-ups are unit E4b — tiered workflows, anti-silent-skip gate, SHA-pinned actions, least privilege, packageManager, playwright.config.ts typing fix; the read-only production smoke left pull requests | No silent test loss; normal PR feedback fast |
| E4b | CI review follow-ups: passing floors and skip caps per tier, workflow hygiene over every workflow file, the virtual reader results checked when the capability is present, python3-yaml before the workflow tests, release tags on the pinned actions (E4 review) | reviewed (merged at 9cb66fb, gate PASS at 30707cf) — the short review of the orchestrator's change read it by diff: triggers, needs, environment, secrets and wrangler commands unchanged; two deploy-path changes are named for the owner in CI-TIERS.md section 6 — passing floors and skip caps per tier, workflow hygiene over every workflow file, release tags on the pinned actions; deploy path unchanged (read by diff) | No tier can pass with fewer tests than its floor or more skips than its cap; every workflow file is held to the same hygiene |
| E2b | Fix-ups from the independent review of E2 | reviewed (gate PASS at a637f4a) — posture flags default off with tests for both; ORCH-1 residual documented as OWNER-12 | Threat model accurate per route; `/card/info` CMAC flag default OFF with tests for both; mirror parity; no-store on four routes; flaky tests fixed |
| E5 | Architecture review and incremental refactor (duplicate logic, NFC handling, authorization checks, error handling, dead code, oversized files) | todo | Characterization tests first; mechanical and behavioural changes separated |
| E6 | Mutation-testing pilot on financial and authorization code | todo | Research found no Vitest-built-in mutation testing; trial StrykerJS on the Node unit suite only (workerd suites undocumented). Report surviving mutants and the assertions added |
| E7 | `publish-evidence.yml` and `test:evidence` name their production target explicitly (pair of A1) | integrated (6fd6ba1); reviewed with A1 | Owner pipeline unchanged in effect; no deploy trigger or credential touched |

## Lane F — hardware readiness and laboratory integration

| ID | Unit | Status | Acceptance / note |
|---|---|---|---|
| F1 | Virtual PC/SC reader in-repo: virtual NTAG424 behind a lane-private pcscd, real `pcscd-bridge.py`, error models, H0 discovery | integrated (00cdf50, gate PASS) | Reproducible from a clean checkout; contract test passes against a local Worker; fidelity documented |
| F2 | Hardware test tiers, labgrid acquisition, Robot Framework keywords and orchestration | todo | Suite prepared for H1–H3 with explicit skips; manual steps have instructions and timeouts |
| F3 | Physical provider parity and capability declarations; lab runbook | todo | Same scenarios run on virtual and physical providers where supported |

## Orchestrator

| ID | Unit | Status | Acceptance / note |
|---|---|---|---|
| O1 | Campaign docs, baseline, research, H0 inventory | integrated (rolling) | This directory complete and truthful. `ARCHITECTURE.md` and `TEST-MATRIX.md` are produced by a lane unit (the subagent attempt was rate-limited) |
| O2 | Integration gate and draft rollup PR (do-not-merge) | integrated — the report documents and the AGENTS.md update (f293742) are on the branch; FINAL-REPORT is on the branch | Integration branch green on every tier (first gate PASS on 6fd6ba1) |
| O3 | Independent reviews of security-critical and safety-relevant changes | integrated — twenty independent reviews, each read and adjudicated; every follow-up fixed, closed by a unit or recorded as an open row | Review recorded per change |
| O4 | Final report, `AGENTS.md` proposal, cleanup | integrated (docs at 871aaec) — final report, readiness assessments, the AGENTS.md update (f293742) and the cleanup of the campaign host | `AGENTS.md` itself is approval-gated: proposed text is in `evidence/AGENTS-PROPOSED-CHANGES.md` for the owner |
