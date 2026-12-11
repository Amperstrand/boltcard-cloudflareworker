# FAULT-FINDING-4 - Concurrent top-ups lose a shift-summary update and duplicate the shift index

- **Status:** fixed in `3706639` (ledger F7, unit C2b): every audited operation appends its own KV record and the totals are derived on read, so no read-modify-write can lose an increment. The scenario was rewritten for the new contract by the orchestrator and asserts the fixed behaviour in default mode (two appended records, one summary row with `topupCount 2` / `topupTotal 1500`, reconciliation total 1500). The stale read is still injected but is inert on the new write path, which reads no summary before writing; the run proves the layout of the fix, and with the old implementation restored the scenario fails at its first step (the `shift_op:` key listing).
- **Severity:** Medium - reporting only; the card ledger is unaffected
- **Repro:** `npx vitest run --config tests/fault/vitest.fault.config.js -t "fault-4"` (passes in default mode since the fix)
- **Strict:** `FAULT_STRICT=1` with the same command passes since the fix
- **Scenario:** `fault-4` (seed 4401) - `tests/fault/fault-4-shift-summary-lost-update.fault.ts`

## Fault injected

KV serves a stale copy of `shift:<id>` for the second top-up (KV controller
rule `staleRead`), i.e. the value as it was before the first top-up's write.

## Expected (registered before the run)

Two top-ups (+1000, +500) in one shift: DO balance 1500 and ledger whole;
shift summary `topupTotal` 1500 / `topupCount` 2; exactly one `shifts:index`
entry for the shift; reconciliation `venueTotals.topupTotal` 1500.

## Actual (pinned by the default run)

| Quantity | Observed | Expected |
|---|---|---|
| DO balance | 1500 (whole) | 1500 |
| shift summary `topupTotal` | **500** | 1500 |
| `shifts:index` entries for the shift | **2** | 1 |
| reconciliation: rows for the shift | **2** (shift listed twice) | 1 |
| reconciliation `venueTotals.topupTotal` | **1000** | 1500 |

## Root cause

`utils/shiftSummary.ts` (read-modify-write, around lines 46-91) does
`get` -> merge -> `put` with no serialization. The stale read makes the second
top-up overwrite the first top-up's totals instead of adding to them. The
duplicate `shifts:index` entry comes from the same non-atomic append.

## Why it matters

Reconciliation is the operator's cross-check of the card ledgers against the
shift totals. Here it reports 1000 against a real 1500 and shows the shift
twice - so a correct ledger looks wrong. No card balance is affected, which is
why this is Medium and not High.

## Suggested direction for unit C2 (not applied here)

Aggregate shift totals from the durable transaction records (source of truth)
instead of a KV counter, or make the KV update conditional / idempotent.

## Verified / not verified

- Verified: in-process workerd run (twice, deterministic) and by code reading.
- Not verified: against the deployed Worker. The injected stale read stands in
  for KV's eventual consistency; the real window was not measured.
