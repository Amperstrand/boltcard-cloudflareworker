# Documentation index

Every file under `docs/`, grouped by topic. Links are relative to this file.
Agent-facing rules and conventions live in [`AGENTS.md`](../AGENTS.md); how to install,
run and test the Worker lives in the [README](../README.md).

## Start here

| Document | What it holds |
|---|---|
| [`ARCHITECTURE.md`](ARCHITECTURE.md) | Architecture derived from the code: trust boundaries, routing and authentication, card identity, lifecycle, state ownership, financial operations, browser code, simulators, the deploy path and known limitations |
| [`DESIGN.md`](DESIGN.md) | The design in one shape per area (purpose, requirements, non-goals, authoritative state, invariants, failure modes and recovery, verification, open decisions) with a traceability table from each statement to its code entry point and test |
| [`OPERATOR-GUIDE.md`](OPERATOR-GUIDE.md) | Operator quick start: the day-of-event workflows for the top-up, POS and refund stations |
| [`LOCAL-DEVELOPMENT.md`](LOCAL-DEVELOPMENT.md) | How to run the Worker on your machine and how to point the Playwright suite at it |
| [`USER-STORIES.md`](USER-STORIES.md) | The user stories (operator, auditor/accountant, integrator), each with its acceptance criteria and the test that proves it, plus the stories that have no test |
| [`VENUE-DEPLOYMENT.md`](VENUE-DEPLOYMENT.md) | Venue deployment guide for a closed-loop event payment system |

## Card, keys and protocol

| Document | What it holds |
|---|---|
| [`boltcard-protocol.md`](boltcard-protocol.md) | Standalone protocol reference: NTAG 424 DNA, AES-CMAC, the `p` and `c` URL parameters, key derivation, LNURL-withdraw and replay protection |
| [`card-lifecycle-design.md`](card-lifecycle-design.md) | Card lifecycle design: key versioning, the multi-version CMAC scan and the activation flow |
| [`percard-fallback.md`](percard-fallback.md) | The opt-in per-card K1/K2 fallback, where it applies and its trade-offs (retired in production on 2026-08-26) |
| [`lightning-nfc-boltcard-summary.md`](lightning-nfc-boltcard-summary.md) | Notes comparing LNURL tags, Bolt Cards and HTTPS landing pages |
| [`lnbits-integration.md`](lnbits-integration.md) | The four ways the Worker can integrate with LNBits for BoltCard payments, and their trade-offs |
| [`nfc-reader-hold.md`](nfc-reader-hold.md) | Operator rule for Web NFC: keep the page in the foreground while cards are presented |
| [`ntag424_llm_context.md`](ntag424_llm_context.md) | Implementation-oriented context for building an NTAG 424 DNA reader/writer stack |
| [`ntag424_prompt_brief.md`](ntag424_prompt_brief.md) | Condensed, prompt-ready brief for an NTAG 424 DNA reader/writer: EV2 provisioning and SDM/SUN verification |
| [`KEY-RECOVERY.md`](KEY-RECOVERY.md) | Recovering card keys from a decommissioned service (only for services that are permanently shut down) |
| [`troublesome-cards.md`](troublesome-cards.md) | Cards that are stuck, half-wiped or have unknown keys, recorded for future recovery attempts |

## Hardware and simulators

| Document | What it holds |
|---|---|
| [`HARDWARE-TESTING.md`](HARDWARE-TESTING.md) | End-to-end testing with physical NTAG424 cards through a USB reader |
| [`PHYSICAL-CARD-TESTING.md`](PHYSICAL-CARD-TESTING.md) | Record of a completed physical card test session (all 9 endpoints) |
| [`VIRTUAL-NTAG424-MODEL.md`](VIRTUAL-NTAG424-MODEL.md) | The pure-APDU TypeScript model of the NTAG 424 DNA in `tools/ntag424/`, and its static tap renderer `tools/ntag424/render-taps.mjs` |
| [`BOLTY-RS-INTEROP.md`](BOLTY-RS-INTEROP.md) | Software-only `bolty-rs` (`bolty-cli`) interoperability over `tools/vpcsc/`: verified lifecycle, version-rotation behavior and CLI quirks |
| [`PROGRAMMER-APP-ON-EMULATOR.md`](PROGRAMMER-APP-ON-EMULATOR.md) | A plan, never run: what it takes to run the Bolt Card programmer app on an Android emulator with no phone and no card |

## Across the projects (ecosystem)

| Document | What it holds |
|---|---|
| [`engineering-campaign/ecosystem/ECOSYSTEM-MAP.md`](engineering-campaign/ecosystem/ECOSYSTEM-MAP.md) | The boltcard projects on record (the canon, the phone and bench projects, the rig; those left out are named): each one's role in a card's journey, licence, hardware and bench assets, test assets and what each can and cannot prove, each statement cited |
| [`engineering-campaign/ecosystem/USER-STORIES-ECOSYSTEM.md`](engineering-campaign/ecosystem/USER-STORIES-ECOSYSTEM.md) | The stories that cross a project boundary (`ECO-`), each with its executor and status; the executable ones are the legs of `tests/journeys/ecosystem.json` |
| [`engineering-campaign/ecosystem/E2E-MATRIX.md`](engineering-campaign/ecosystem/E2E-MATRIX.md) | Story × executor: node tier, pipeline tier, browser with the virtual card, virtual reader, bench, CI — what exists, what is missing |

## Security

| Document | What it holds |
|---|---|
| [`security-audit-2026-11-13.md`](security-audit-2026-11-13.md) | Security and spec-conformance audit of the tap/withdraw crypto and LNURL flow (the audit of record for that surface) |
| [`engineering-campaign/SECURITY-FINDINGS.md`](engineering-campaign/SECURITY-FINDINGS.md) | Campaign security log: findings, severity, root cause, fix, review status |
| [`engineering-campaign/evidence/E/THREAT-MODEL.md`](engineering-campaign/evidence/E/THREAT-MODEL.md) | Threat model of the Worker (lane E2) |
| [`engineering-campaign/evidence/E/SECURITY-REVIEW.md`](engineering-campaign/evidence/E/SECURITY-REVIEW.md) | The lane E2 security review of the files in its scope |
| [`engineering-campaign/evidence/E/MIGRATION-WORKER-ENV.md`](engineering-campaign/evidence/E/MIGRATION-WORKER-ENV.md) | Making the production guards fire: the `WORKER_ENV` migration |
| [`engineering-campaign/evidence/E/BUILD-PROVENANCE.md`](engineering-campaign/evidence/E/BUILD-PROVENANCE.md) | Build provenance and content-addressed cache busting for the static assets |

## Quality

| Document | What it holds |
|---|---|
| [`qa/BUG-HUNT-2026-12-12.md`](qa/BUG-HUNT-2026-12-12.md) | Bug hunt report of 2026-12-12, re-verified against a local Worker |

## Engineering campaign (2026-12)

The [`engineering-campaign/`](engineering-campaign/README.md) directory holds the campaign's
overview documents and its lane evidence.

### Overview

| Document | What it holds |
|---|---|
| [`engineering-campaign/README.md`](engineering-campaign/README.md) | The campaign's own index |
| [`engineering-campaign/CAMPAIGN-PLAN.md`](engineering-campaign/CAMPAIGN-PLAN.md) | Charter, window, boundaries, lanes, ownership and how work flows |
| [`engineering-campaign/FINAL-REPORT.md`](engineering-campaign/FINAL-REPORT.md) | Executive summary, evidence index, readiness assessments and the decisions left to the owner |
| [`engineering-campaign/STATUS.md`](engineering-campaign/STATUS.md) | Append-only status log with the known-good commit at each checkpoint |
| [`engineering-campaign/TASKS.md`](engineering-campaign/TASKS.md) | Campaign backlog with status and acceptance criteria |
| [`engineering-campaign/tasks.json`](engineering-campaign/tasks.json) | The same backlog, machine readable |
| [`engineering-campaign/BASELINE.md`](engineering-campaign/BASELINE.md) | Measured test results, toolchain, debt and gaps at the starting commit |
| [`engineering-campaign/DECISIONS.md`](engineering-campaign/DECISIONS.md) | Engineering decisions with rationale and status |
| [`engineering-campaign/ISSUE-STATUS.md`](engineering-campaign/ISSUE-STATUS.md) | Disposition of every open issue and pull request |
| [`engineering-campaign/ARCHITECTURE.md`](engineering-campaign/ARCHITECTURE.md) | Architecture map derived from the code: request lifecycles, Durable Object, state ownership, routes, toolchain, CI |
| [`engineering-campaign/ROUTE-INVENTORY.md`](engineering-campaign/ROUTE-INVENTORY.md) | Every registered route, its guard, its card authentication and the tests that refer to it |
| [`engineering-campaign/TEST-MATRIX.md`](engineering-campaign/TEST-MATRIX.md) | Every test layer, what it proves and what it cannot prove |
| [`engineering-campaign/SIMULATOR-FIDELITY.md`](engineering-campaign/SIMULATOR-FIDELITY.md) | What each simulator level implements, what it does not, and how that is known |
| [`engineering-campaign/PERFORMANCE.md`](engineering-campaign/PERFORMANCE.md) | Measured timings before and after optimizations |
| [`engineering-campaign/HARDWARE-READINESS.md`](engineering-campaign/HARDWARE-READINESS.md) | What the repository contains for hardware tests, the test tiers H0–H3 and the lab procedure |
| [`engineering-campaign/DEPENDENCY-REVIEW.md`](engineering-campaign/DEPENDENCY-REVIEW.md) | Dependency and supply-chain review |

### Reviews and cross-cutting evidence

| Document | What it holds |
|---|---|
| [`engineering-campaign/evidence/REVIEWS.md`](engineering-campaign/evidence/REVIEWS.md) | Independent review log: a unit counts as reviewed only with an entry here |
| [`engineering-campaign/evidence/AGENTS-PROPOSED-CHANGES.md`](engineering-campaign/evidence/AGENTS-PROPOSED-CHANGES.md) | Changes to `AGENTS.md` the campaign proposed but could not apply itself |
| [`engineering-campaign/evidence/RESEARCH-tooling-and-regtest.md`](engineering-campaign/evidence/RESEARCH-tooling-and-regtest.md) | Research digest on Cloudflare testing tooling and a local Lightning regtest |

### Lane A — development environment, coverage, tooling

| Document | What it holds |
|---|---|
| [`engineering-campaign/evidence/A/benchmark.md`](engineering-campaign/evidence/A/benchmark.md) | Before/after benchmark of the local Worker tooling |
| [`engineering-campaign/evidence/A/COVERAGE.md`](engineering-campaign/evidence/A/COVERAGE.md) | Coverage tooling, baseline, ratchet and what it costs |
| [`engineering-campaign/evidence/A/POOL-MIGRATION.md`](engineering-campaign/evidence/A/POOL-MIGRATION.md) | Evaluation of migrating off the deprecated Cloudflare Vitest pool plugin |

### Lane B — conformance and payment adapters

| Document | What it holds |
|---|---|
| [`engineering-campaign/evidence/B/ORACLE-MATRIX.md`](engineering-campaign/evidence/B/ORACLE-MATRIX.md) | Conformance oracle matrix: each published vector and which implementation matches it |
| [`engineering-campaign/evidence/B/ADAPTER-CONTRACTS.md`](engineering-campaign/evidence/B/ADAPTER-CONTRACTS.md) | Payment adapter contracts and the local regtest evidence |
| [`engineering-campaign/evidence/B/defect-injection.json`](engineering-campaign/evidence/B/defect-injection.json) | Machine-readable record of the defect-injection runs |

### Lane C — financial correctness

Each finding page records the defect as found, its status and the test that pins it.
[`engineering-campaign/evidence/C/README.md`](engineering-campaign/evidence/C/README.md) introduces the lane.

| Document | What it holds |
|---|---|
| [`engineering-campaign/evidence/C/FINDING-1.md`](engineering-campaign/evidence/C/FINDING-1.md) | Refund credits the card instead of cashing out |
| [`engineering-campaign/evidence/C/REFUND-SEMANTICS-DECISION.md`](engineering-campaign/evidence/C/REFUND-SEMANTICS-DECISION.md) | The owner decision package for `/operator/refund` semantics |
| [`engineering-campaign/evidence/C/FINDING-2.md`](engineering-campaign/evidence/C/FINDING-2.md) | The LNURL-withdraw path ignored the card lifecycle state |
| [`engineering-campaign/evidence/C/FINDING-3.md`](engineering-campaign/evidence/C/FINDING-3.md) | Terminate deleted tap claims and replay state, so settled withdrawals could settle again |
| [`engineering-campaign/evidence/C/FINDING-4.md`](engineering-campaign/evidence/C/FINDING-4.md) | Retired finding, kept as a record |
| [`engineering-campaign/evidence/C/FINDING-5.md`](engineering-campaign/evidence/C/FINDING-5.md) | Non-integer amount strings were silently truncated |
| [`engineering-campaign/evidence/C/FINDING-6.md`](engineering-campaign/evidence/C/FINDING-6.md) | The void endpoint listed and reversed LNURL withdrawals, not only POS charges |
| [`engineering-campaign/evidence/C/FINDING-7.md`](engineering-campaign/evidence/C/FINDING-7.md) | Shift summary read-modify-write lost concurrent increments |
| [`engineering-campaign/evidence/C/FINDING-8.md`](engineering-campaign/evidence/C/FINDING-8.md) | State restore bound financial columns verbatim |
| [`engineering-campaign/evidence/C/FINDING-9.md`](engineering-campaign/evidence/C/FINDING-9.md) | The operator activation form reset replay protection |
| [`engineering-campaign/evidence/C/NUMERIC-AUDIT.md`](engineering-campaign/evidence/C/NUMERIC-AUDIT.md) | Every monetary amount path from HTTP input to the SQL bind |
| [`engineering-campaign/evidence/C/FAULT-MATRIX.md`](engineering-campaign/evidence/C/FAULT-MATRIX.md) | Fault-injection matrix and its accepted divergences |
| [`engineering-campaign/evidence/C/FAULT-FINDING-1.md`](engineering-campaign/evidence/C/FAULT-FINDING-1.md) | A failed DO config read silently turned a card into a fakewallet card |
| [`engineering-campaign/evidence/C/FAULT-FINDING-2.md`](engineering-campaign/evidence/C/FAULT-FINDING-2.md) | After an ambiguous 500, a retried operator request applied twice |
| [`engineering-campaign/evidence/C/FAULT-FINDING-3.md`](engineering-campaign/evidence/C/FAULT-FINDING-3.md) | A payment settled at the node was recorded as failed |
| [`engineering-campaign/evidence/C/FAULT-FINDING-4.md`](engineering-campaign/evidence/C/FAULT-FINDING-4.md) | Concurrent top-ups lost a shift-summary update |
| [`engineering-campaign/evidence/C/FAULT-FINDING-5.md`](engineering-campaign/evidence/C/FAULT-FINDING-5.md) | Every healthy Cashu card tap answered 500 |
| [`engineering-campaign/evidence/C/FAULT-FINDING-6.md`](engineering-campaign/evidence/C/FAULT-FINDING-6.md) | A terminated card could still be debited |
| [`engineering-campaign/evidence/C/CLAIMS-LIFECYCLE.md`](engineering-campaign/evidence/C/CLAIMS-LIFECYCLE.md) | Which operations forget a card's withdrawal claims, which keep them, and why |
| [`engineering-campaign/evidence/C/ACTIVATION-FORM.md`](engineering-campaign/evidence/C/ACTIVATION-FORM.md) | The operator activation form and the claims of a card's previous keys |
| [`engineering-campaign/evidence/C/PAYMENT-INTENTS.md`](engineering-campaign/evidence/C/PAYMENT-INTENTS.md) | Idempotent operator mutations and the settlement outcome model |
| [`engineering-campaign/evidence/C/DECISION-REINDEX.md`](engineering-campaign/evidence/C/DECISION-REINDEX.md) | Accepted divergence: cards left unindexed after a KV outage |
| [`engineering-campaign/evidence/C/CLEAN-CHECKOUT.md`](engineering-campaign/evidence/CLEAN-CHECKOUT.md) | Clean-checkout reproduction of a known-good commit |
| [`engineering-campaign/evidence/C/DOC-PROPOSALS.md`](engineering-campaign/evidence/C/DOC-PROPOSALS.md) | Proposed text for files the lane may not edit, and items that needed an owner decision |

### Lane E — CI, build, threat model

| Document | What it holds |
|---|---|
| [`engineering-campaign/evidence/E/CI-TIERS.md`](engineering-campaign/evidence/E/CI-TIERS.md) | CI tiers, the anti-silent-skip gate and workflow hygiene |
| [`engineering-campaign/evidence/E/sbom.cdx.json`](engineering-campaign/evidence/E/sbom.cdx.json) | Software bill of materials in CycloneDX format |

### Lane F — hardware readiness

| Document | What it holds |
|---|---|
| [`engineering-campaign/evidence/F/H0-INVENTORY.md`](engineering-campaign/evidence/F/H0-INVENTORY.md) | Read-only inventory of the hardware and lab setup |
| [`engineering-campaign/evidence/F/SIMULATOR-FIDELITY-notes.md`](engineering-campaign/evidence/F/SIMULATOR-FIDELITY-notes.md) | Scope and limits of the virtual NTAG 424 simulator |

## Research

| Document | What it holds |
|---|---|
| [`research/PROXY-AND-LEGACY-CARDS.md`](research/PROXY-AND-LEGACY-CARDS.md) | The `proxy` payment method and the legacy per-card-keyed cards |
| [`research/TESTING-AUTOMATION.md`](research/TESTING-AUTOMATION.md) | Survey of testing automation across sibling repositories and the wider ecosystem |
| [`research/VIRTUALIZED-RIG.md`](research/VIRTUALIZED-RIG.md) | A phone in the loop without a phone in the hand |
