# FINAL-REPORT — Boltcard Cloudflare Worker engineering campaign (2026-12-10 to 2026-12-12)

## Executive summary

The repository was taken from `main@f6c4cbe` to `campaign/integration@1e98f76`: a branch that passed the full
integration gate at every known-good commit on its way, and that was never deployed. Nothing on `main` was touched
by the campaign, because a push there auto-deploys; every change waits on the owner.

The test suite grew from 2637 Vitest tests and 129 browser tests to 3516
Vitest tests and 134 browser tests, and six test layers were added: a fault suite that injects Durable
Object, KV, payment-service and restart failures; a model-based ledger suite checked against an independent
reference; cryptographic conformance against NXP vectors and three outside BOLT 11 decoders; adapter contract tests
with in-process fakes of the four external payment services; an opt-in real-node lane on regtest; and a virtual
reader rig inside the repository.

On the money and key paths, the registers hold 9 ledger findings, 6 fault findings and 34 rows in the
security findings table: 24 fixed, 10 kept open as low items with a suggested change. Of the ledger findings only one is open, and it is the owner's decision: what a refund means (the code
credits the card, the guides describe cash back). Among the fixed defects: several ways a card could be debited twice or a terminated card could still pay; a key
leak on a public login path that exists on `main` today; an upgrade step that would have re-opened a settled
withdrawal for cards re-provisioned before a deploy; and a Cashu tap that answered 500 on every healthy card. Every
payment, authentication and deploy-adjacent change has an independent review or has one recorded as open.

What is not done is stated as plainly. No physical card was read or written, so nothing here is a hardware result.
Thirteen owner rows in `SECURITY-FINDINGS.md` are open; the largest are whether key-material endpoints should require
an operator session, whether `/card/info` may be read without a CMAC, and whether to approve the CI posture changes
before this branch is merged to `main`.

## 1. Starting and final Git commits

| | Commit | Note |
|---|---|---|
| Start | `f6c4cbe` (`main` at the campaign start) | baseline measured in `BASELINE.md` |
| Final known-good | `campaign/integration@1e98f76` | pushed; passed typecheck, lint, unit, Durable Object, integration, vectors, fault and browser tiers |
| `main` | `79e372b` | moved three commits, none by the campaign: two Dependabot merges (#114, #115) and one documentation pull request by the owner (#116). `campaign/integration` contains all three, so they do not conflict on the way back |

`campaign/integration` carries only gated commits and documentation commits on top of a gated commit. Three
gate runs failed; none of those commits was pushed as known-good. The chain of known-good commits is under `known_good`
in `tasks.json` and in the campaign ledger.

## 2. Elapsed campaign duration

The baseline run started 2026-12-10T18:02Z. The campaign closed at 2026-12-12T05:15Z: 35.2 hours of wall time in two
stretches. Two session-lease failures stopped the orchestrator, one for 4 h 21 m and one for 13 h 30 m; the lanes
kept running or were relaunched and the state survived each time in the handoff directory. That leaves about
17.4 hours of active orchestration.

## 3. Workstreams completed

| Lane | Units | State |
|---|---|---|
| A — developer tooling | A1 (one-command local environment; the browser suite against an isolated local Worker), A1b | integrated |
| B — conformance | B1/B2 (NTAG 424 and BOLT 11 against outside oracles), B2b (hex gates), B3 (adapter contracts, real-node regtest lane, outbound timeout) | integrated; B3's one production commit is covered by the review of C3f |
| C — money and state | C1 (ledger model), C2 (withdrawal lifecycle), C2b (ledger fixes F5 to F8), C2c (claims lifecycle), C2d (activation form), C3 (fault injection), C3b (routing), C3d, C3c (payment intents), C3e (claims carry their key version), C3g (operator pages), C3f (settlement fix-ups), C3h (void rule and reference model) | integrated; the review of C3f approved it with follow-ups, all fixed or recorded; three settlement follow-ups were then fixed by the orchestrator and passed their own short review. the review of C3h approved it with follow-ups; two ledger gaps were closed by two more probes and three low items stay open |
| E — build, security, dependencies, CI | E1/E1b/E1c (build provenance and the deploy gate), E2/E2b (security review fix-ups), E3 (dependency review), E4 (CI tiers), E4b (CI review fix-ups) | E1 to E4b integrated and reviewed |
| F — hardware readiness | F1 (a virtual PC/SC rig in the repository), the tier design and the acceptance procedure | integrated |
| Orchestrator | ORCH-1 (a public login path returned key material), the follow-ups of the C2b and E2b reviews, the backfill fix of the C3e review, two fault retargets, the Cashu balance error status | on the trunk, each with its own test |

Planned and not run in this window: A2 (createTestHarness pilot and parallel Playwright shards on isolated Workers); A3 (Coverage via @vitest/coverage-istanbul and ratchet; evaluate migration to @cloudflare/vitest-plugin); A4 (Local evidence manifests and dashboard); A5 (Scenario framework with provider capabilities); A6 (Virtual-card provider hardening); B6 (Level-1 protocol tap simulator CLI); B4 (Cross-language parity and vector drift job); B5 (Vectors LOCK provenance correction); C4 (Event simulation with independent reconciliation); C5 (Issue #35 accounting audit export); C6 (Issue #34 operator shift handoff); C7 (Idempotency and reconciliation design review ; dropped before it started); D1 (Issue #33 USB keyboard-wedge POS input; fix FLAKY-1); D2 (UX and accessibility workstream); D4 (Issue #37 QR payment links); D5 (Issue #14 fiat rail display on POS); D6 (Issue #15 cardholder PWA caching review); E5 (Architecture review and incremental refactor); E6 (StrykerJS mutation-testing pilot on the Node unit suite); F2 (Hardware tiers, labgrid, Robot Framework); F3 (Physical provider parity and lab runbook). A3 was started and paused: its one commit sits on its own
branch, `campaign/A3-coverage`, and is not on the integration branch.

### Independent reviews

| Unit | Subject | Verdict | What came of it |
|---|---|---|---|
| B2 | BOLT 11 and SUN conformance | APPROVE WITH FOLLOW-UPS | follow-ups fixed in unit B2b (hex gates); B2b is pinned by the conformance tier itself |
| C2 | withdrawal lifecycle | APPROVE WITH FOLLOW-UPS | found C2R-1 to C2R-3; fixed in unit C2c |
| C2b | ledger fixes F5 to F8 | APPROVE WITH FOLLOW-UPS | approved; two follow-ups (a bound top-up limit that cannot be read, a listing that stops silently) fixed by the orchestrator in 403fd0a |
| C2c | claims lifecycle | APPROVE WITH FOLLOW-UPS | found C2R-4 (the activation form undoes a key rotation); fixed in unit C2d |
| C2d | activation form | APPROVE WITH FOLLOW-UPS | found the double-settlement window that became unit C3e |
| C3b | routing follow-ups | APPROVE WITH FOLLOW-UPS | follow-ups fixed in unit C3d and by the orchestrator |
| C3c | payment intents | APPROVE WITH FOLLOW-UPS | follow-ups fixed in units C3f and C3g |
| C3e | claims carry their key version | APPROVE WITH FOLLOW-UPS | M1 and M2 fixed by the orchestrator in d51c1d8; the reference model became unit C3h |
| C3f | settlement fix-ups (with the B3 timeout commit and C3g) | APPROVE WITH FOLLOW-UPS | approved with follow-ups: three fixed by the orchestrator (3d4c303), five recorded open (C3FR-4 to C3FR-8); its M1 did not hold (D-028) |
| C3h | void rule and reference model | APPROVE WITH FOLLOW-UPS | M1 and L3 closed by two more probes in the ledger scenario; L1 was the test fixed at the merge; three items open (C3HR-3 to C3HR-5) |
| E1 | build provenance | APPROVE WITH FOLLOW-UPS | found the manual-deploy version regression; fixed in unit E1b |
| E1b | deploy revision injection | APPROVE WITH FOLLOW-UPS | follow-ups fixed in unit E1c |
| E1c | stylesheet hash | APPROVE WITH FOLLOW-UPS | short review, accepted; two follow-ups fixed in unit E4 |
| E2 | security review fix-ups | APPROVE WITH FOLLOW-UPS | follow-ups fixed in unit E2b |
| E2b | security review follow-ups | APPROVE WITH FOLLOW-UPS | two test gaps closed by the orchestrator; the key-recovery residual (OWNER-12) was later closed by PR #139 on the standing instruction to fix defects (refuses with 403; confirmation requested on issue #133) |
| E4 | CI tiers | APPROVE WITH FOLLOW-UPS | CI follow-ups are unit E4b; the hardware approval and the CI posture are OWNER-13 |
| ORCH-C3F | the orchestrator's settlement follow-ups and the E4b merge | APPROVE WITH FOLLOW-UPS | M1 (the first host check accepted any scheme), L1 and L3 fixed by the orchestrator in 3b7954a and e69ad67; L2 answered by stamped logs and D-030; L4 named for the owner in CI-TIERS.md section 6 |
| ORCH-URL | the node address fix and the index pin | APPROVE WITH FOLLOW-UPS | its M1, L2, L3 and M2 were fixed by the orchestrator in 3133700; L1 stays open as C3FR-11 |
| ORCH-REQ | the request-URL fix | APPROVE WITH FOLLOW-UPS | its M1, L1, L2 and L3 were fixed by the orchestrator in 495937b, with a red log, a green log and two injections |
| ORCH-PAY | the pay-path fix | APPROVE WITH FOLLOW-UPS | no critical, high or medium finding and no fourth gap over 128 address shapes; its two low follow-ups (a wording, a missing test) were closed by the orchestrator in 1e98f76 and in the records |

B1 and B2b were not separately reviewed: their output is pinned by the conformance tier against outside oracles, and
mutants were killed in the reviews of B2 and E2b. F1 was merged without an independent review (developer tooling
only). Not separately reviewed either: the two ledger probes added after the C3h verdict (`a77a067`, test-only; each
fails under the defect it was written for) and the documentation commits. The code changes the orchestrator made itself
(`3d4c303`; `3b7954a` and `e69ad67`; `3133700`; `495937b`) each had their own short review (ORCH-C3F, ORCH-URL,
ORCH-REQ, ORCH-PAY).

## 4. Substantive changes

**Money and settlement**
- Withdrawal claims are never deleted. A claim is filed under the key version that authenticated the tap and each key
  version has its own counter mark, so no activation, termination or re-key can let a recorded callback pay twice,
  and a card written with new keys is not blocked by the claims of its old ones (C3e). The review found, and the
  orchestrator fixed, an upgrade step that misfiled the rows of a re-provisioned card.
- Operator top-up and POS charge are idempotent when the request carries a key; the operator pages generate one per
  submission and keep it across failed attempts (C3c, C3g).
- A lost or still-pending external outcome is recorded `unknown`, never `failed`; a "transmitted" marker is written
  before the node is called and fails closed (C3c, C3f).
- An invoice the card already settled answers like a replay and is not recorded a second time (C3f; found by B3 on a
  real node).
- A Lightning node address must be an http(s) URL without credentials and without a query or a fragment; the pay
  call is built from that parsed address, and the log that names the node carries its origin only.
- The lifecycle allow-list is enforced inside the Durable Object where the balance is written: a terminated or
  wipe-pending card cannot be credited or debited, whichever handler asks (C2, C2c, C3c).
- Only POS charges can be voided, and the reversal cannot push a card past the balance cap (C2b, C3h).
- Amounts are strict positive integers, a bound top-up limit that cannot be read fails closed, and a state restore
  refuses a balance or amount outside the numeric contract (C2b and the orchestrator).
- Shift totals are appended records derived on read, and a listing that stops at its page bound says so (C2b).

**Keys and authentication**
- The UID-only login no longer returns key material when the key-endpoint gate is on (ORCH-1; on `main` it does).
- The operator activation form can no longer hand a re-keyed card its old keys (C2d).
- A failed configuration read fails closed instead of silently turning a card into a fakewallet card (C3b).
- A Cashu card tap reaches its backend; on `main` every healthy Cashu tap answers 500 (C3b).
- Posture flags are read from bindings only, never from query parameters or headers (E2b).

**Build, deploy and CI**
- A manual deploy ships a real version stamp and content-hashed asset keys; the staging health check fails unless the
  deployed version equals the built commit (E1, E1b, E1c).
- Tiered workflows with SHA-pinned actions, least-privilege permissions and a checker that fails when a tier is
  silently skipped (E4, E4b).

**Tooling**
- `npm run dev` starts an isolated local Worker; `npm run test:e2e:local` runs the browser suite against it and never
  needs the production address (A1).
- `tools/vpcsc`: a virtual NTAG 424 behind a lane-private `pcscd`, with a round trip of 15 phases including nine error
  models (F1). `tools/hw/discover.sh` enumerates readers without touching a card.
- `tests/adapters/fakes`: in-process fakes of the four external payment services; `tests/regtest`: Core Lightning in
  Docker on regtest, opt-in (B3).

## 5. Issues resolved

No GitHub issue was closed by the campaign: closing is the owner's action. What now exists on the branch, per issue,
is in `ISSUE-STATUS.md`. In short: the local-rig contract (#64) and the vertical test rig (#65) are in the repository
and verified without hardware; the known-good stamp (#69) is superseded by this campaign's record; PRs #114 and #115
and the documentation PR #116 were merged upstream by the owner and are contained in this branch; PR #113 is
deferred until the `playwright.config.ts` typing fix on this branch reaches `main`.

## 6. Issues remaining

The fourteen open issues, by disposition in `ISSUE-STATUS.md`: five are open and not started (#3, #15, #33, #35,
#37); four are in progress (#14, #34, #64, #65); three wait on an owner decision (#36, #50, #52); one is postponed as
a product decision (#16); one is superseded (#69).

## 7. Defects discovered and fixed

| Register | Fixed | Open |
|---|---|---|
| Ledger findings (`evidence/C/FINDING-n.md`) | 2, 3, 5, 6, 7, 8, 9; 4 was retired before the ledger model landed | 1: what a refund means (owner decision) |
| Fault findings (`evidence/C/FAULT-FINDING-n.md`) | 1 to 6, all parts | none; the accepted F-KV-08 stays pinned |
| Security rows (`SECURITY-FINDINGS.md`, findings table) | E2-1, E2-2, E2-3, E2-4, E2-5, OBS-7 / B-F10, OBS-4, OBS-6, C2R-1, C2R-2, C2R-3, C2R-4, ORCH-1, B3-1, C3C-1, C3C-2, C3ER-1, C3FR-1, C3FR-2, C3FR-3, C3FR-10, C3FR-9, C3HR-1, C3HR-2 | C3FR-4, C3FR-5, C3FR-6, C3FR-7, C3FR-8, C3FR-11, C3FR-12, C3HR-3, C3HR-4, C3HR-5: low, each with its suggested change |
| Needs the owner (same file) | none can be closed by the campaign | OWNER-1, OWNER-2, OWNER-3, OWNER-4 (mitigated by PR #141, the demo fallback stays available behind a flag that is off by default), OWNER-5, OWNER-7, OWNER-8, OWNER-9, OWNER-10, OWNER-11, OWNER-12, OWNER-13, OWNER-6 |
| Found by the orchestrator | the UID-only login key leak; an unreadable top-up limit; a silent listing truncation; the upgrade backfill; a Cashu error status shown as a balance of zero | |

## 8. Test results before and after

| Layer | Before (`f6c4cbe`) | After (`1e98f76`) |
|---|---|---|
| Unit | 2296 pass, 101 files | 3042 pass + 1 explicit skip, 140 files |
| Durable Object (real SQLite) | 250 pass, 2 files | 308 pass, 4 files |
| Integration (real router and Durable Object) | 91 pass, 9 files | 166 pass + 1 explicit skip, 20 files |
| Fault injection | did not exist | 63 scenarios, 15 files |
| Ledger model (per seed) | did not exist | 28 pass + 1 skip; the strict run fails only for FINDING-1 |
| Cryptographic conformance | 49 vectors | 49 vectors + 328 conformance tests + 1 skip |
| Adapter contracts | did not exist | 42 |
| Real node (opt-in, not in the gate) | did not exist | 9 scenarios |
| Browser (local Worker only) | 129 pass / 15 skip | 134 pass / 0 fail / 15 skip / 0 flaky |
| Lint | failed on the build stamp | passes |
| Whole gate | about 2 min 48 s | median 286 s over 41 passing runs |

## 9. Performance before and after

From `PERFORMANCE.md`. The developer loop got faster where it was hand-assembled: a cold start to a healthy Worker
went from 2.19 s to 1.82 s, and the steps a developer must get right from five to two. The gate got slower because
it does more and runs with two workers on a memory-constrained host: the unit tier from 5.5 s for 2296 tests to
about 25 s for 3042, the integration tier from 12.7 s for 91 tests to about
70 s for 166; the browser suite stayed at about
124 to 174 s. No runtime path of the deployed Worker was profiled: that is unmeasured.

## 10. Dependency changes

- Merged upstream by the owner and verified by the full gate: `valibot` 1.6.0 and `@noble/hashes` 2.5.0 (PRs #114
  and #115).
- Added to the runtime dependencies by the campaign: none. Declared: `engines` and `packageManager`.
- Audit at the close: 0 runtime advisories, 2 dev-only high (`zod` through the test pool, `ws` through miniflare and
  wrangler). Detail in `DEPENDENCY-REVIEW.md`.

## 11. Security findings and remediation

Every row is in `SECURITY-FINDINGS.md` with its test and its review state. The high ones, all fixed: a terminated card
could still be debited through a race and through the payment callback; a retried operator request applied twice; the
operator form handed a re-keyed card its old keys; a failed configuration read turned a card into a fakewallet card;
any truthy test-session binding authorised every operator route outside production; the UID-only login returned the
whole key set outside the gate. Still open for the owner, with the default posture unchanged: key-material endpoints
are open unless a binding is set (OWNER-5); unverified `p`/`c` key recovery on `POST /login` was closed by PR #139 on the standing instruction to fix defects (OWNER-12, confirmation requested on issue #133); `/card/info` reads a
balance without a CMAC unless a flag is set (OWNER-7); development defaults fail open unless `WORKER_ENV` is supplied
(OWNER-2); no rate limit is bound in the repository's deploy config (OWNER-1).

## 12. Simulator fidelity and limitations

`SIMULATOR-FIDELITY.md` lists four levels and how each fact is known. In one paragraph: the cryptography is checked
against NXP vectors and three outside BOLT 11 decoders; the ledger against an independent reference model; the
Durable Object against real SQLite; the payment adapters against fakes and, opt-in, a real node on regtest; the
reader stack against a virtual NTAG 424 behind a real `pcscd`. None of it says anything about a physical card, a real
Cashu mint, real Web NFC, or the deployed configuration.

## 13. Hardware compatibility

Documented compatibility is unchanged and unverified on hardware in this campaign: NTAG 424 DNA cards, read through
a PC/SC reader (ACS ACR1252 class); the procedure in `docs/HARDWARE-TESTING.md`.
The virtual reader answers SELECT and READ BINARY only, so key change and personalization were not exercised even in
simulation. Detail in `HARDWARE-READINESS.md`.

## 14. Hardware acceptance instructions

`HARDWARE-READINESS.md` holds the procedure. In short: check out `1e98f76` and run the gate; run the virtual reader round
trip first; enumerate the hardware with `tools/hw/discover.sh`; acquire the reader through labgrid by identity; run H1
on a card the owner named with `TEST_PROVIDER=usb`; record commit, provider, reader identity, scenario and results;
never report a simulated result as a physical one. The owner must first name and authorize the cards, and an
administrator must create the `hardware-lab` environment with a required reviewer before any runner gets its label.

## 15. Remaining owner decisions

1. What a refund means: a cash-out debit, or a credit to the card (`evidence/C/REFUND-SEMANTICS-DECISION.md`).
2. Whether key-material endpoints require an operator session (OWNER-5), and confirmation on issue #133 of PR #139's
   refusal of unverified `p`/`c` taps on `POST /login` (OWNER-12, closed on the standing instruction to fix defects).
3. Whether `/card/info` must require a CMAC, and when the flag may be flipped relative to re-programming cards
   (OWNER-7).
4. The fiat fallback rate (OWNER-8), the missing rate limit (OWNER-1), and development defaults that fail open without
   `WORKER_ENV` (OWNER-2). The retry bound: accept a lower success rate on slow routes, raise the Worker timeout, or
   send no `retry_for` (C3FR-6).
5. Approve or revert the CI posture changes before the merge to `main`, and create the hardware environment
   (OWNER-13).
6. The demo features that sign or answer with caller-chosen data (OWNER-3; OWNER-4 mitigated by PR #141, the demo fallback stays available behind a flag that is off by default); the lifecycle rule of the design
   document, whose text now matches the code (OWNER-9); the corrected `AGENTS.md`, to be reviewed at the merge
   (OWNER-10); the `card_config` rows that carry both a proxy and a Cashu
   destination (OWNER-11); PR #113 and issue #50; whether to retire the proxy relay (#52); whether to delete the
   unserved `public/` tree.
7. Whether to keep sending `retry_for` with the Lightning call, and how long an `unknown` tap may stay open before an
   operator reconciles it.

## 16. Suggested follow-up work

1. The first laboratory session (H1), then H2 and H3 on expendable cards; measure what a physical card's counter does
   after reprovisioning.
2. A coverage ratchet and a shared scenario framework across providers (briefs A3 and A5).
3. The six routes with no test reference (`ROUTE-INVENTORY.md`), and the audit export and shift report behind issues
   #35 and #34.
4. The adapter paths C3f did not cover (C3FR-7): the proxy and Cashu adapters have no marker, no settled-invoice
   lookup, no retry bound and no timeout; the same invoice through another card is still sent.
5. Reconciliation of `unknown` taps (an operator view and an action), and the migration from CLN `pay` to `xpay`
   before v27.03 removes it.
6. The Python shell-out in the workflow tests: replace it with the `yaml` package (one devDependency).
7. A 5xx with an unreadable body from a reverse proxy stays `failed` (C3FR-4); a node that sends headers and then
   stalls is outside the timeout, and no run in workerd drives the abort (C3FR-5); per-line POS prices never reach
   the handler (C3FR-8); the settlement call follows redirects with its rune header (C3FR-12); the dead `public/` tree.

## 17. Commands to reproduce all important results

From a clean checkout of `1e98f76`:

```bash
pnpm install --frozen-lockfile
npm run typecheck && npm run lint
npm test                                   # unit, including conformance, adapters and CI tooling
npm run test:do                            # Durable Object on real SQLite
npm run test:integration                   # full pipeline, including the ledger model
npm run vectors:check
npx vitest run --config tests/fault/vitest.fault.config.js
npm run test:e2e:local                     # browser suite against an isolated local Worker
bash tests/ledger/run-ledger-model.sh      # LEDGER_SEED=<n> for other seeds
LEDGER_STRICT=1 bash tests/ledger/run-ledger-model.sh -t FINDING     # fails only for FINDING-1
FAULT_STRICT=1 npx vitest run --config tests/fault/vitest.fault.config.js   # fails only for the accepted F-KV-08
npm run dev && npm run dev:status && npm run dev:stop
bash tools/vpcsc/setup-venv.sh && bash tools/vpcsc/up.sh
.wrangler/vpcsc-venv/bin/python3 tools/vpcsc/roundtrip.py --worker-port 8896 --vpcd-port 35990
bash tools/vpcsc/down.sh
bash tools/hw/discover.sh
```

Never run `npm run deploy`, `npx wrangler deploy`, `npm run live:smoke` or anything under `scripts/publish/` from a
campaign checkout, and never run the bare `npx playwright test` without an explicit loopback base URL: its default
target is production.

## 18. Exact location of evidence and reports

In the repository, under `docs/engineering-campaign/`: this report, `BASELINE.md`, `CAMPAIGN-PLAN.md`, `TASKS.md` and
`tasks.json`, `STATUS.md`, `ARCHITECTURE.md`, `TEST-MATRIX.md`, `ROUTE-INVENTORY.md`, `SIMULATOR-FIDELITY.md`,
`ISSUE-STATUS.md`, `SECURITY-FINDINGS.md`, `DEPENDENCY-REVIEW.md`, `DECISIONS.md`, `PERFORMANCE.md`,
`HARDWARE-READINESS.md`, and `evidence/` (per lane: findings, the payment-intent and claims designs, the adapter
contracts, the CI tiers, the clean-checkout proof).

Outside the repository, on the campaign host only: `/root/handoffs/boltcard-campaign-2026-12/` holds the raw gate
evidence (`evidence/integ-<sha>/` for every gate run), the lane logs, the 20 review verdicts
(`reviews/`), the briefs and the orchestration scripts (`bin/`), and the append-only `LEDGER.md` and `STATUS.md`.

## Readiness assessments

Each is a judgement from evidence, not a percentage.

- **Local development: ready.** A clean clone installs, builds and passes the whole gate (`evidence/CLEAN-CHECKOUT.md`);
  `npm run dev` and `npm run test:e2e:local` work without the production address. Not verified: Windows.
- **Protocol conformance: ready for the lab, with a known gap.** NTAG 424 against NXP vectors and BOLT 11 against
  three outside decoders pass. Not verified: anything a physical card does that the vectors do not cover.
- **Closed-loop accounting: ready in simulation.** The ledger model holds over random sequences on several seeds and
  the strict run fails only for the owner's refund decision. Not verified: the refund decision itself, and KV
  behaviour at production scale.
- **Lightning backend adapters: contract-tested, one real node.** Forty-two contract tests with fakes; nine scenarios
  against Core Lightning v26.06 on regtest. Not verified: mainnet, other node versions, `xpay`, a real proxy relay or
  Cashu mint.
- **Operator experience: improved, not finished.** Idempotent top-up and charge, an honest answer to a void, a
  reconciliation that says when it is truncated. Not built: reconciliation of `unknown` taps; the audit export and
  the shift report are untested routes.
- **Cardholder experience: unchanged in intent, safer in fact.** A terminated card is refused everywhere, a replayed
  callback pays once, a Cashu tap reaches its backend. Not reviewed as a design: the `/card/info` balance is readable
  without a CMAC unless the owner flips a flag.
- **Security: reviewed on the money and key paths, owner decisions open.** Every payment and authentication change
  has an independent review or one recorded as open; 13 owner rows remain the owner's.
- **Virtual PC/SC testing: reproducible from the repository.** Fifteen phases including nine error models pass against
  a local Worker; the suite skips with a reason where the venv or the driver is absent. It proves NDEF reading and
  nothing about key change.
- **Physical hardware acceptance: prepared, not started.** Tiers, rules, procedure and CI lane exist; no card was
  named, no reader opened. The hardware approval is not in force until the environment is created.
- **Production deployment: not ready, by design.** Nothing was deployed; the owner must merge, decide the open posture
  items, and run the first deploy with the staging health check watching the version.
