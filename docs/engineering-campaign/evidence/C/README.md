# Lane C — Financial Ledger Reference Model & Evidence

This directory holds the evidence, numeric audit, and finding reports for Lane C (financial correctness) of the Boltcard Cloudflare Worker engineering campaign.

## What the Ledger Model Is

The ledger model suite (`tests/integration/ledger/ledgerModel.test.ts`, backed by `tests/ledger/referenceLedger.ts`, `tests/ledger/ledgerCommands.ts`, `tests/ledger/ledgerWorker.ts`, and `tests/ledger/ledgerFindings.ts`) is a stateful property-based test harness built with `fast-check` and `@cloudflare/vitest-pool-workers`.

It drives the **real Worker** (full HTTP router → handlers → real SQLite Durable Object → KV) with randomized and scripted sequences of financial and lifecycle commands:
- `topup`, `charge` (free-amount and menu-based), `refund` (partial and full), `void`
- `withdrawTap` (LNURL-withdraw step 1) and `withdrawCallback` (LNURL-withdraw step 2)
- `lock`, `reactivate`, `terminate`, `wipe`, `activate`, `reprovision`, `reprogram`
- `export` and `restore`

Before each request, `ReferenceCardLedger` predicts acceptance, HTTP status class, and post-state from the **documented** semantics (not by transcribing SQL handlers). After every delivery, `LedgerWorld` asserts:
- `/card/info` balance and lifecycle state match the model
- Non-negative integer balance
- Ledger identity: `balance == sum(transactions)` and `balance == topups - withdrawals - charges - refunds + voids` (with `F1` sign adjustment while F1 is acknowledged)
- Transaction journal exact match (ids, amounts, voided flags)
- Rejected-operation atomicity (no financial mutation on non-2xx)
- Venue reconciliation delta and formulas (`outstandingBalance`, `netCashIn`)

## How to Run

Always run through `tests/ledger/run-ledger-model.sh` (it passes knobs to the Workers pool via a temporary `tests/ledger/ledgerEnv.local.ts` and cleans up on exit):

```bash
# Default mode (fresh seed, current-behaviour acknowledgements enabled):
bash tests/ledger/run-ledger-model.sh

# Replay a specific seed:
LEDGER_SEED=1528104734 bash tests/ledger/run-ledger-model.sh

# Increase property run count:
LEDGER_SEED=20261211 LEDGER_NUM_RUNS=200 bash tests/ledger/run-ledger-model.sh

# Include the opt-in 1000-operation stress batch:
LEDGER_STRESS=1 bash tests/ledger/run-ledger-model.sh

# Strict mode — assert DOCUMENTED behaviour on finding reproductions:
LEDGER_STRICT=1 bash tests/ledger/run-ledger-model.sh -t FINDING

# Filter to a single finding:
LEDGER_STRICT=1 bash tests/ledger/run-ledger-model.sh -t "FINDING-2"
```

### Knobs

| Environment variable | Meaning |
|---|---|
| `LEDGER_SEED` | Unsigned 31-bit integer seed for `fast-check` (unset = fresh seed). |
| `LEDGER_NUM_RUNS` | Number of `fast-check` runs for the randomized property test (unset = default). |
| `LEDGER_STRICT` | Non-empty and not `"0"` → finding reproductions assert **documented** behaviour and fail while the finding is open. |
| `LEDGER_STRESS` | Non-empty and not `"0"` → enables the 1000-operation stress batch (skipped by default). |

### Default Mode vs `LEDGER_STRICT=1`

- **Default mode**: Finding reproductions assert today's (divergent) behaviour for still-open findings, and the randomized model acknowledges those open findings via `ack`. If the Worker is fixed without removing the acknowledgement, default mode fails loudly with instructions to remove the acknowledgement.
- **`LEDGER_STRICT=1`**: Finding reproductions assert the **documented** behaviour. Open findings fail; fixed findings pass.

## Recorded Seeds & Robustness Runs

No seeds were recorded in the previous lane's (C1) commit messages (`6d81aa7`, `42d273e`, `23641fa`, `2df8868`).

Unit C2 replayed the trunk-gate failure seed (`1528104734`) and proved robustness across three distinct seeds plus a 200-run batch on commit `797ac26` (all 23 passed, 1 skipped):

| Seed | `LEDGER_NUM_RUNS` | Result | Duration | Raw log |
|---|---|---|---|---|
| `1528104734` | default | 23 passed, 1 skipped | 54.51s | `/root/handoffs/boltcard-campaign-2026-12/evidence/C/seed-1528104734-after.log` |
| `424242` | default | 23 passed, 1 skipped | 52.94s | `/root/handoffs/boltcard-campaign-2026-12/evidence/C/seed-424242.log` |
| `987654321` | default | 23 passed, 1 skipped | 56.36s | `/root/handoffs/boltcard-campaign-2026-12/evidence/C/seed-987654321.log` |
| `20261211` | `200` | 23 passed, 1 skipped | 589.79s | `/root/handoffs/boltcard-campaign-2026-12/evidence/C/seed-20261211-numruns200.log` |

### Unit record (C2 review MEDIUM-3)

What each unit actually ran, and where the seeds do and do not say something:

- **C1**: no seeds recorded in commit messages (`6d81aa7`, `42d273e`, `23641fa`, `2df8868`).
- **C2**: the ledger suite on `797ac26` (table above: all 23 passed, 1 skipped). The merge `1e63ea2` was not green on the whole tree by itself: tests in files outside the unit's list pinned the behaviour that FINDING-2 and FINDING-3 document as defects (eight tests in five files, then three more). The orchestrator updated them in `d428bac` and `75a6d1a`, and the gates went green on `545878c`. The C2 seed table therefore covers the ledger suite only, not the other tiers at the unit's own commit.
- **C2c** (C2 review follow-ups: HIGH-1, MEDIUM-1..4, LOW-1..3): code final at `ba84f0e`, last test pins at `677b679`. The unit re-ran the ledger seeds on that code (table below) and ran every tier itself; raw logs are `c2c-*.log` next to this directory's other evidence, with start/end and exit codes in `c2c-runs.txt`.

| Tier (tree at `677b679`) | Command | Result | Raw log |
|---|---|---|---|
| ledger seeds | `run-ledger-model.sh` with the three seeds below | 24 passed, 1 skipped each | `c2c-seed-*.log` |
| unit | `npx vitest run --maxWorkers=2` | 2721 passed, 1 skipped (121 files passed, 1 skipped) | `c2c-tier-unit.log` |
| Durable Object | `npx vitest run --config vitest.do.config.js --maxWorkers=2` | 250 passed | `c2c-tier-do.log` |
| integration | `npx vitest run --config vitest.integration.config.js --maxWorkers=2` | 131 passed, 1 skipped | `c2c-tier-integration.log` |
| fault | `npx vitest run --config tests/fault/vitest.fault.config.js --maxWorkers=2` | **62 passed, 1 failed** — see below | `c2c-tier-fault.log` |

The fault tier was already red on the unit's base: `fault-6-b` (`tests/fault/fault-6-terminate-toctou.fault.ts`) pins, as today's behaviour, that a terminated card is drained again by an already-spent tap. Units C2 removed that behaviour (FINDING-2, FINDING-3), so the pin now gets `403` where it expects `200`. The unit re-ran that file on the base commit `dbbbf8b` before any of its own changes: same single failure (`c2c-base-dbbb8b-fault-6.log`). `tests/fault/**` is not this unit's to edit; the scenario's `observedRun` needs retargeting by its owner.

Unit C2c replays — final code of the unit (`677b679`; FINDING-2, FINDING-3 and FINDING-9 are closed, so the default mode now asserts them as plain regressions):

| Seed | `LEDGER_NUM_RUNS` | Result | Duration | Raw log |
|---|---|---|---|---|
| `424242` | default | 24 passed, 1 skipped | 53.90s | `/root/handoffs/boltcard-campaign-2026-12/evidence/C/c2c-seed-424242.log` |
| `1528104734` | default | 24 passed, 1 skipped | 53.13s | `/root/handoffs/boltcard-campaign-2026-12/evidence/C/c2c-seed-1528104734.log` |
| `20261211` | `200` | 24 passed, 1 skipped | 575.80s | `/root/handoffs/boltcard-campaign-2026-12/evidence/C/c2c-seed-20261211-numruns200.log` |

`LEDGER_STRICT=1 bash tests/ledger/run-ledger-model.sh -t FINDING` on the same code: `5 failed | 5 passed | 15 skipped` — the five failures are FINDING-1, 5, 6, 7 and 8, which are still open; FINDING-2, FINDING-3 and FINDING-9 pass against the documented rule (raw log `c2c-ledger-strict-FINDING.log`).

### Classification of Model-vs-Worker Divergences Encountered

1. **Seed `1528104734` (`withdrawCallback(#2,)[badCmac]`) — Model bug (fixed in `797ac26`)**:
   - *Observed*: When `withdrawCallback` was called with `withPr: false`, empty `amount: ""`, and `auth: "badCmac"`, the Worker returned `400 "Missing pr or amount parameter"`, while the model predicted `403 "card authentication failed"`.
   - *Classification*: **Model bug (status-class order nuance, does not touch money)**. `handlers/lnurlHandler.ts:60-64` checks required parameter presence (`!invoice && !explicitAmount` → 400) before `resolveCardIdentity` (CMAC → 403). Fixed in `ReferenceCardLedger.withdrawCallback` (`tests/ledger/referenceLedger.ts`) and `LedgerWorld.run` (`tests/ledger/ledgerCommands.ts`) to pass `{ hasPr: cmd.withPr }` and check parameter presence before lifecycle/CMAC.
2. **Findings F1, F2, F3, F5, F6, F7, F8, F9 — Documented-behaviour gaps**:
   - Each is documented in `FINDING-1.md` through `FINDING-9.md` (`FINDING-4.md` retired) with a deterministic reproduction in `tests/ledger/ledgerFindings.ts`. F9 was added by unit C2c (found by the C2 review); no model-vs-Worker divergence was hit while replaying the C2c seeds.

## Findings Index

| ID | Summary | Status |
|---|---|---|
| [FINDING-1](FINDING-1.md) | Refund credits the card instead of cashing out (debiting) | owner decision ([decision doc](REFUND-SEMANTICS-DECISION.md)) |
| [FINDING-2](FINDING-2.md) | LNURL-withdraw path ignores lifecycle state (`terminated` / `wipe_requested`) | fixed in `4307c05` |
| [FINDING-3](FINDING-3.md) | `handleTerminate` deletes tap claims and replay state, allowing settled withdrawal replay | fixed in `b892b58` |
| [FINDING-4](FINDING-4.md) | Retired | retired |
| [FINDING-5](FINDING-5.md) | Non-integer amount strings silently truncated by `parseInt` | fixed in `ffa72b6` |
| [FINDING-6](FINDING-6.md) | Void endpoint lists and reverses LNURL withdrawals, not only POS charges | fixed in `4399151` |
| [FINDING-7](FINDING-7.md) | Shift summary KV read-modify-write loses concurrent increments | fixed in `3706639` |
| [FINDING-8](FINDING-8.md) | State restore binds financial columns verbatim (floats, text, > `MAX_BALANCE`) | fixed in `4815cc2` |
| [FINDING-9](FINDING-9.md) | The operator activation form reset replay protection, erasing the tap claims (C2 review HIGH-1) | fixed in `129ab89` |

Companion documents: [CLAIMS-LIFECYCLE.md](CLAIMS-LIFECYCLE.md) (who may forget a withdrawal claim; C2 review MEDIUM-2 fixed in `9da9d23`, LOW-1 in `ba84f0e` is written up under FINDING-2), [REFUND-SEMANTICS-DECISION.md](REFUND-SEMANTICS-DECISION.md) (FINDING-1 owner decision package — options A/B/C and recommendation), and [DOC-PROPOSALS.md](DOC-PROPOSALS.md) (proposed text for files outside the unit's ownership, and items for triage).
