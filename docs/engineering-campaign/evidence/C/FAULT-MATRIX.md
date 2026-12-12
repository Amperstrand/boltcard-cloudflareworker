# C - Fault-injection matrix (unit C3)

Scope: failure injection at the service boundaries of this Worker - the Durable
Object (per-card ledger, replay state, card state), KV (card index, shift
summaries, rate limits), the four outbound payment adapters (CLN REST, proxy,
Cashu, LNURL-pay) - and recovery after the process hosting the Worker and its
Durable Objects goes away.

Suite: `tests/fault/**` (15 files, **63 tests** after adding `fault-1-c` in unit C3b).
Unit C3 base: `ba48f25` (`campaign/integration`). Unit C3b updates: FINDING-1 (`95d3cfd`),
FINDING-5 (`c10425b`), DIV-1 (`48fc7de`), DIV-2 decision (`0935a96`); full-pipeline
regression for FINDING-5: `tests/integration/cashuRouting.test.ts` (`f59dd7c`, `cea97e2`).
Unit C3d review follow-ups: 503 on config-read failure in `handleLnurlw` and `cardAuth` (`5af59ef`),
Cashu unit case + replay-counter assertion (`f6e3dd6`), fail-closed unit tests (`cf19f70`),
`doStrictGet` helper (`ddf289f`).
Raw logs: `/root/handoffs/boltcard-campaign-2026-12/evidence/C/` (`c3d-low2-red.log`,
`c3d-low2-green.log`, `c3d-low3-teeth-red.log`, `c3d-low3-green.log`, `c3d-low4-green.log`,
`c3d-info1-before.log`, `c3d-info1-after.log`, plus C3b logs `c3b-*`).

| Mode | Command | Result |
|---|---|---|
| default | `npx vitest run --config tests/fault/vitest.fault.config.js --maxWorkers=2` | **63 / 63 pass** (FINDING-1, FINDING-5, DIV-1 now asserted as fixed behaviour), ~24 s |
| strict | `FAULT_STRICT=1 npx vitest run --config tests/fault/vitest.fault.config.js --maxWorkers=2` | **10 fail / 53 pass** - only open findings (2, 3, 4, 6) and accepted DIV-2 (`F-KV-08`) |
| unit | `npm test -- --maxWorkers=2` | **2718 pass / 1 skipped** (121 files pass, 1 skipped) |
| DO | `npm run test:do -- --maxWorkers=2` | **250 / 250 pass** |
| integration | `npm run test:integration -- --maxWorkers=2` | **95 / 95 pass** (10 files; includes the 4 `cashuRouting.test.ts` tests) |

All five rows were produced at commit `cea97e2`, the last code change of unit
C3b; later commits on the branch touch documentation only.

Status words: **green** = the expected durable outcome holds under the fault.
**FINDING-n** = wrong financial or durable outcome; the default run pins the
observed behaviour and `FAULT_STRICT=1` asserts the expected outcome instead
(red while open). **DIV-n** = non-financial divergence from the documented
design.

## 1. How the harness works

- Every scenario is seeded (`seed` in the title), synthesises its own card
  UIDs (`04b3..`), and asserts on **durable** state read straight from the DO
  (`/export-state`) plus the externally settled count - not on log lines.
- Faults are injected by wrapping the Worker's own bindings: DO calls go
  through a per-call rule engine (`pause`, `unavailable`, `dropResponse`,
  `duplicateDelivery`, `staleRead`, `failWriteOnly`, `delay`), KV through an
  equivalent controller. Outbound payment calls go to an in-process fake
  service that records whether each call was actually **transmitted** and
  whether it **settled externally**. Any call to an unregistered host throws
  (fail closed, `F-EXT-10`).
- Single repro: `npx vitest run --config tests/fault/vitest.fault.config.js -t "<scenario-id>"`.
- `tests/fault/restart.fault.ts` is different by design: it runs in Node, boots
  the real bundled Worker in a separate workerd process (Miniflare) with
  persisted DO + KV, and a "crash" is `dispose()`.

## 2. External outcome taxonomy - what the Worker can tell apart

Five outcomes are tracked for an outbound payment. "Distinguishable" means the
Worker's durable record differs between the rows.

| # | External outcome | Wallet reply | Tap status (durable) | Externally settled |
|---|---|---|---|---|
| 1 | Not transmitted | 500 `Payment request failed` | `failed` | 0 |
| 2 | Rejected by the node (auth, insufficient funds, invalid, expired) | upstream status propagated | `failed` | 0 |
| 3 | Accepted, outcome unknown - pending | 202 `Payment not completed` | **`failed`** | 0 |
| 3 | Accepted, outcome unknown - response lost | 500 `Payment request failed` | **`failed`** | **1** |
| 3 | Accepted, outcome unknown - 201, body not JSON | 500 `Payment request failed` | **`failed`** | **1** |
| 4 | Accepted and settled (immediately or delayed) | 200 `{status:"OK"}` | `completed` | 1 |
| 5 | Settled, local status write fails | 200 | `pending` | 1 |

(Adapters: rows 1-5 as observed on CLN REST, the only adapter where the Worker
performs the payment itself. Step-1 relay adapters - proxy and Cashu - have no
ledger on this Worker: they pass the upstream status through and keep a DO
ledger of 0.)

**Outcome 3 is not distinguishable from outcome 1**: in all three of its forms
the tap carries the same terminal `failed` as a request that never left. That
is FINDING-3. After a crash the same class of ambiguity exists with a
different, truthful status: the tap stays `pending` whether the node had
settled or not (`F-RST-02` vs `F-RST-03`).

## 3. Scenario matrix

### Harness and restart

| ID | Seed | Fault -> durable outcome | Status |
|---|---|---|---|
| `F-SMOKE-01` | 1001 | proxied env routes real DO/KV and intercepts outbound fetch deterministically | green |
| `F-RST-01` | 7001 | full Worker + DO restart: committed ops and LNURL claims survive exactly once (600 -> replay 409 -> 400) | green |
| `F-RST-02` | 7002 | Worker dies while CLN REST `/v1/pay` is in flight, node had NOT settled: tap `pending`, retry 409, CLN called once | green |
| `F-RST-03` | 7003 | same crash, node HAD settled: Worker-visible state identical - no double pay, paid tap needs manual resolution | green |

### Durable Object (`do-faults.fault.ts`)

| ID | Seed | Fault -> durable outcome | Status |
|---|---|---|---|
| `F-DO-01` | 2001 | DO unavailable during top-up then recovery | green |
| `F-DO-02` | 2002 | DO unavailable during POS charge then recovery | green |
| `F-DO-03` | 2003 | DO unavailable during refund then recovery | green |
| `F-DO-04` | 2004 | DO unavailable during void then recovery | green |
| `F-DO-05a` | 2005 | DO unavailable at tap claim during LNURL callback then recovery | green |
| `F-DO-05b` | 2006 | DO unavailable at /debit during LNURL callback after tap claim committed | green |
| `F-DO-06` | 2007 | DO unavailable during lifecycle terminate then recovery | green |
| `F-DO-07` | 2008 | DO slow across financial sequence preserves exact ledger integrity | green |
| `F-DO-08` | 2009 | DO commits and its response is lost on credit, debit, and void: each mutation is atomic and the ledger whole | green |
| `F-DO-09` | 2010 | DO failWriteOnly rejects mutations while reads still serve cleanly | green |
| `F-DO-10` | 2011 | DO write failure on /update-tap-status after fakewallet debit committed | green |
| `F-DO-13` | 2014 | DO staleRead on /balance during fullRefund does not corrupt ledger wholeness | green |

`F-DO-08` is the atomicity half of FINDING-2: each single mutation is atomic,
and the retry consequence is pinned in `fault-2`.

### KV (`kv-faults.fault.ts`)

| ID | Seed | Fault -> durable outcome | Status |
|---|---|---|---|
| `F-KV-01` | 3001 | KV completely unavailable does not block DO financial ops or lifecycle transitions | green |
| `F-KV-02` | 3002 | KV write failure leaves a stale card index; /operator/cards/repair restores parity with DO | green |
| `F-KV-03` | 3003 | requestWipe refreshes the KV card index to wipe_requested | **green (DIV-1 fixed in `48fc7de`)** |
| `F-KV-04` | 3004 | a stale KV index entry never overrides DO balance or replay truth | green |
| `F-KV-06` | 3006 | KV delayed writes and dropped put responses leave the DO ledger whole and the KV write landed | green |
| `F-KV-07` | 3007 | RATE_LIMITS KV unavailable: request refused before any DO access (fail closed) | green |
| `F-KV-08` | 3008 | a card first provisioned while KV is unavailable is durable in DO but never enters the card index | **DIV-2 (accepted — [DECISION-REINDEX.md](DECISION-REINDEX.md))** |

### External payment boundary (`external-faults.fault.ts`)

| ID | Seed | Fault -> durable outcome | Status |
|---|---|---|---|
| `F-EXT-01` | 5001 | CLN REST delayed settlement (outcome 4: accepted + settled) completes once and blocks replay | green |
| `F-EXT-02` | 5002 | CLN REST network error before transmission (outcome 1: not transmitted) | green |
| `F-EXT-03` | 5003 | CLN REST upstream rejections (outcome 2: auth, insufficient_funds, invalid_invoice, expired_invoice) | green |
| `F-EXT-04` | 5004 | CLN REST settled externally but local tap status persist fails (outcome 5: settled-local-persist-failed) | green |
| `F-EXT-05` | 5005 | CLN REST held in-flight: no outbound timeout signal, yet concurrent duplicate callback is blocked before egress | green |
| `F-EXT-06` | 5006 | CLN REST malformed body when upstream did NOT settle (502 gateway garbage) | green |
| `F-EXT-07` | 5007 | Proxy adapter faults (network_error, auth_failure, invalid, expired, malformed, delayed) + idempotent retry | green |
| `F-EXT-08` | 5008 | Cashu balance-check adapter faults (network_error, malformed_body, insufficient_funds, delayed) keep zero DO ledger | green |
| `F-EXT-09` | 5009 | LNURL-pay adapter faults across metadata and callback steps + explicit AbortSignal + status-persist failure | green |
| `F-EXT-10` | 5010 | Fail-closed egress guard blocks unexpected external hosts with zero network escape | green |

### Duplicate delivery (`duplicate-delivery.fault.ts`)

| ID | Seed | Fault -> durable outcome | Status |
|---|---|---|---|
| `F-DUP-01` | 6001 | 5 concurrent identical LNURL-withdraw callbacks (fakewallet): strictly 1 debit, 4 rejected with 409 | green |
| `F-DUP-02` | 6002 | 4 concurrent identical LNURL-withdraw callbacks (CLN REST): strictly 1 outbound payment, 3 blocked with 409 | green |
| `F-DUP-03` | 6003 | DO RPC duplicateDelivery on /record-tap and /claim-tap: at most one debit in every branch (status racy by construction) | green |
| `F-DUP-04` | 6004 | 4 concurrent void requests for the same POS charge: strictly 1 succeeds, no double-void credit | green |
| `F-DUP-05` | 6005 | DO RPC duplicateDelivery on /void: DO idempotently rejects the second execution inside SQLite (status racy by construction) | green |
| `F-DUP-06` | 6006 | 5 concurrent identical step-1 taps (GET /?p=...&c=...) stay idempotent and subsequent callback debits once | green |

### Aborted client, concurrency, mitigations

| ID | Seed | Fault -> durable outcome | Status |
|---|---|---|---|
| `F-ABORT-01` | 6101 | client aborts signal while DO /credit is paused mid-flight: DO commit stays atomic and ledger whole | green |
| `F-ABORT-02` | 6102 | client aborts mid-LNURL-callback while DO /debit is paused: atomic debit and replay blocked with 409 | green |
| `F-ABORT-03` | 6103 | client aborts mid-CLN-REST callback while upstream /v1/pay is in-flight: at-most-once external settlement | green |
| `F-ABORT-04` | 6104 | step-1 background recordTapRead delayed/dropped: callback still claims, debits once, and blocks replay | green |
| `F-CONC-01` | 6201 | concurrent POS charges competing for limited balance: no overdraft, exact sum matches accepted charges | green |
| `F-CONC-02` | 6202 | concurrent top-up (+500) and POS charge (-300) serialized by DO: both succeed, exact balance 1200 | green |
| `F-CONC-03` | 6203 | concurrent LNURL-withdraw callbacks on DISTINCT counters competing for limited balance: no overdraft | green |
| `F-CONC-04` | 6204 | terminated card rejects subsequent operator ops (top-up, charge, refund, void) and step-1 tap | green |
| `F-CONC-05` | 6205 | wipe_requested followed by re-provisioning (UpdateVersion) preserves DO ledger balance and advances version | green |
| `F-MIT-01` | 6301 | REPLAY_ENFORCE=1 blocks FINDING-2 retry double-apply after DO /credit and /debit dropResponse | green |
| `F-MIT-02` | 6302 | K1_FRESH=1 under DO /k1-issue and /k1-verify failures + concurrent duplicate callbacks | green |

### Finding repros

| ID | Seed | Fault -> durable outcome | Status |
|---|---|---|---|
| `fault-1-a` | 4101 | operator top-up on a Cashu card fails closed (5xx) without crediting DO or advancing counter while /get-config is unavailable | **green (FINDING-1 fixed in `95d3cfd`)** |
| `fault-1-b` | 4102 | LNURL callback on a CLN REST card fails closed (5xx) without burning the tap while /get-config is unavailable | **green (FINDING-1 fixed in `95d3cfd`)** |
| `fault-1-c` | 4103 | DO /get-config HTTP 500 also fails closed on step-1 tap and top-up without advancing the counter | **green (FINDING-1 fixed in `95d3cfd`)** |
| `fault-2-a` | 4201 | top-up committed but response lost, operator retries the same submission: card is credited exactly once | **green (FINDING-2 fixed in `0bbc4a5`)** |
| `fault-2-b` | 4202 | POS charge committed but response lost, operator retries the same submission: cardholder is debited exactly once | **green (FINDING-2 fixed in `0bbc4a5`)** |
| `fault-3-a` | 4301 | node paid the invoice but the response was lost: tap recorded unknown (transmitted), wallet reply unchanged | **green (FINDING-3 fixed in `2e98fc2`)** |
| `fault-3-b` | 4302 | node paid the invoice but returned an unreadable body: tap recorded unknown (transmitted) | **green (FINDING-3 fixed in `2e98fc2`)** |
| `fault-3-c` | 4303 | node accepted the payment but it is still pending: tap recorded unknown (transmitted), not a terminal failed | **green (FINDING-3 fixed in `2e98fc2`)** |
| `fault-4` | 4401 | second top-up meets a stale read of the old summary key and is still counted | fixed in `3706639` (asserted in default mode) |
| `fault-5` | 4501 | Cashu card tap proxies to config.cashu.backend_url and returns 200 withdrawRequest with zero DO ledger | **green (FINDING-5 fixed in `c10425b`)** |
| `fault-6-a` | 4601 | TOCTOU: POS charge passes /card-state, card is terminated before /debit runs: charge still debits terminated card | fixed in `d835700` (asserted in default mode) |
| `fault-6-b` | 4602 | after terminate, the LNURL callback refuses a terminated card even when an already-spent tap is re-presented | fixed in `1e63ea2` (asserted in default mode) |
| `fault-6-c` | 4603 | sequential bypass: /lnurlp/cb ignores terminated card state and resolves a fresh invoice | fixed in `d835700` (asserted in default mode) |

## 4. Findings

| ID | One line | Severity | Status | Repro file |
|---|---|---|---|---|
| [FINDING-1](FAULT-FINDING-1.md) | a failed DO config read silently turns a card into a fakewallet card | High | **fixed in `95d3cfd`** | `fault-1-config-read-failover.fault.ts` |
| [FINDING-2](FAULT-FINDING-2.md) | after an ambiguous 500, retrying the same operator request applies it twice | High | **fixed in `0bbc4a5`** for requests that carry an idempotency key (the operator pages generate one per submission); a retry without a key still applies twice | `fault-2-ambiguous-retry.fault.ts` |
| [FINDING-3](FAULT-FINDING-3.md) | a payment that settled at the node is recorded `failed`, like one never sent | High | **fixed in `2e98fc2`** | `fault-3-external-outcome-unknown.fault.ts` |
| [FINDING-4](FAULT-FINDING-4.md) | concurrent top-ups lose a shift-summary update and duplicate the shift index | Medium | **fixed in `3706639`** | `fault-4-shift-summary-lost-update.fault.ts` |
| [FINDING-5](FAULT-FINDING-5.md) | every healthy Cashu card tap returns 500 and never reaches the Cashu backend | High | **fixed in `c10425b`** | `fault-5-cashu-tap-crash.fault.ts` |
| [FINDING-6](FAULT-FINDING-6.md) | a terminated card can still be debited | High | **fixed**: `fault-6-b` in `1e63ea2`; `fault-6-a` and `fault-6-c` in `d835700` | `fault-6-terminate-toctou.fault.ts` |

Severities are the author's assessment; they were not reviewed by the owner.

## 5. Divergences (non-financial)

<a id="div-1"></a>
**DIV-1 - FIXED in `48fc7de` (`requestWipe` now refreshes the KV card index)**
(`F-KV-03`, seed 3003). `card/lifecycle.ts:75-80` now passes
`indexMetadata: { state: CARD_STATE.WIPE_REQUESTED }` to `doStateTransition()`,
matching `deliverKeys`, `activateCard`, and `terminateCard`. `F-KV-03` asserts
`card_idx:<uid>` reads `wipe_requested` in default mode.

<a id="div-2"></a>
**DIV-2 - ACCEPTED ([DECISION-REINDEX.md](DECISION-REINDEX.md)) - a card first
provisioned while KV is unavailable never enters the card index** (`F-KV-08`,
seed 3008). The provisioning swallows the KV error (by design: KV must not
block financial operations, `F-KV-01`), so the card is durable in the DO but
has no `card_idx` key. `/operator/cards/repair` cannot fix it:
`repairCardIndex()` (`utils/cardIndex.ts:76-136`) only walks keys that already
exist under `card_idx:`. Accepted under Option C in
[DECISION-REINDEX.md](DECISION-REINDEX.md): DOs are non-enumerable, the gap is
non-financial, `indexCard()` logs a structured warning on failure (not
retained while Workers Logs observability is off), and a durable registry
(Option B) is deferred until multi-tenant fleet enumeration is
required.

## 6. Deliberate behaviours that the faults confirmed (not findings)

- **First callback wins, and a refused callback still consumes the tap.** The
  claim commits before the balance check (`F-DUP-01/02`, `F-CONC-03`,
  `F-DO-05b`). A cardholder who is refused for insufficient balance gets 409 on
  retry and must tap again. This is the documented order
  (`tests/integration/claimOrder.test.ts`) and prevents double spends.
- **A tap is claimed before the external call.** `F-EXT-05`, `F-ABORT-03`,
  `F-RST-02/03`: a duplicate callback is refused with 409 before anything
  leaves the Worker, even while the first payment is still in flight or after
  a crash. At-most-once holds in every observed case.
- **Rate limiting fails closed.** With `RATE_LIMITS` bound and KV unavailable,
  the request is refused before any DO access (`F-KV-07`): a KV outage is a
  full outage, by design.
- **KV never overrides the DO.** A stale index entry changes what the registry
  page shows, never a balance or a replay decision (`F-KV-04`).
- **Existing mitigations work as documented.** `REPLAY_ENFORCE=1` turns the
  FINDING-2 retry into a 409 (`F-MIT-01`); `K1_FRESH=1` never falls back to
  `k1 = c` when the challenge store fails, and a fresh k1 is single-use under
  concurrency (`F-MIT-02`: 4 identical callbacks -> `[200, 400, 400, 400]`).
  Both flags are default-off.

## 7. Racy by construction

With two truly concurrent executions of the same DO handler (`duplicateDelivery`
with `concurrent: true`) exactly one wins inside SQLite, but **which copy's
response reaches the Worker handler is not deterministic**. `F-DUP-03` and
`F-DUP-05` therefore pin the HTTP status together with its durable outcome for
both branches (200 = the handler saw the winner; 4xx = it saw the loser). This
was found by the determinism check itself: `F-DUP-05` passed on the first full
run and failed on the second with the handler receiving the losing copy's
400 `Transaction already voided`. No money assertion was relaxed; the ledger
outcome is identical in both branches for `/void`.

Practical consequence worth knowing: under duplicate DO delivery a withdrawal
can be consumed without being paid (fail closed), since the winning execution
claims the tap while the handler reports the loser's 409.

## 8. Limitations - what was not verified

- **Everything is in-process or single-host.** Nothing was run against the
  deployed Worker. External services are fakes; a real CLN REST node, a real
  proxy, a real Cashu mint and a real Lightning Address provider were not
  exercised.
- **The fake CLN REST service deduplicates by bolt11.** Whether a real node
  pays twice for a repeated `/v1/pay` with the same invoice was not tested.
- **Duplicate DO delivery in production was not verified.** The injector
  duplicates the RPC at the Worker -> DO boundary; whether the platform can do
  so is unknown. `F-DUP-03/05` say "if it happens, at most once is applied".
- **Restart means process loss, not power loss.** `F-RST-*` dispose the workerd
  process and reboot on the same persist directory. Durability of a SQLite
  commit across a machine power cut relies on the platform and was not tested.
  A crash *between two SQL statements of one transaction* cannot be injected
  with this harness.
- **KV TTL expiry was not exercised.** Card index entries carry a 90-day TTL
  (`CARD_INDEX_TTL`, `utils/constants.ts:11`; code reading only): a card with
  no state transition for 90 days disappears from `/operator/cards`, and
  repair cannot recover it for the same reason as DIV-2.
- **No timing claims.** The external-fetch timeout behaviour was observed as
  "still held after the scenario's wait"; no timeout value was measured. CLN
  REST, proxy and Cashu step-1 calls carry no explicit `AbortSignal` (code
  reading), LNURL-pay does.
- **Restart lane build.** `restart.fault.ts` bundles the Worker with the
  esbuild copy shipped next to the vitest pool, not with wrangler's bundler,
  and binds only the three bindings it needs.
- `F-EXT-08` covers the Cashu **balance-check** adapter only; the Cashu
  step-1 path is covered by `fault-5` and
  `tests/integration/cashuRouting.test.ts` since FINDING-5 was fixed.
- Refusals after termination were not checked for `proxy` or Cashu cards.

## 9. Follow-ups for unit C2

Status after unit C3b: FINDING-1 (`95d3cfd`) and FINDING-5 (`c10425b`) fixed;
DIV-1 fixed (`48fc7de`); DIV-2 decided (`0935a96`,
[DECISION-REINDEX.md](DECISION-REINDEX.md)). Still open: FINDING-2, FINDING-3,
FINDING-4, FINDING-6. The list below is the original unit C3 hand-over.

Status after unit C3c (`campaign/C3c-payment-intents`): FINDING-2 (`0bbc4a5`),
FINDING-3 (`2e98fc2`) and FINDING-6 a/c (`d835700`) fixed; FINDING-6 is now
closed. Still open: FINDING-4. Strict mode fails for `fault-4` and for the
accepted DIV-2 (`F-KV-08`) only. Three pins in other lanes' scenarios moved
with the settlement model, deliberately: `F-EXT-02` (`failed` → `unknown`:
the Worker cannot prove a rejected `fetch` never left), `F-EXT-04`,
`F-EXT-05`, `F-RST-02`, `F-RST-03` (`pending` → `paying` + `transmitted = 1`
for an in-flight tap) — see [PAYMENT-INTENTS.md](PAYMENT-INTENTS.md) §5.

1. FINDING-1, FINDING-2, FINDING-3, FINDING-5, FINDING-6 - see the "suggested
   direction" section of each finding document.
2. FINDING-4 and DIV-1 are small, self-contained changes.
3. DIV-2 needs a design decision (what re-indexes a card that has no index).
4. Each finding's observed pin fails as soon as behaviour changes in any way,
   so the fixes will surface in `tests/fault` and the pins can then be replaced
   by the strict expectations.
