# FINDING-6: Void endpoint lists and reverses LNURL withdrawals, not only POS charges

- **Status**: `fixed in 4399151` (red-first regression in `576038d`)
- **Severity**: High — operator could void an already-settled Lightning/LNURL withdrawal and mint balance back onto the card

## What Happened (Before)

On a funded card (balance `1000`):
1. Card settles an LNURL withdrawal of `250`: HTTP `200`, balance `750`, journal `[1000, -250]`.
2. `GET /operator/void/transactions` for the card:
   - **Before (`b8a8b14` / `576038d`)**: listed `[{ id: 2, amount: -250 }]` (the withdrawal).
   - **After (`4399151`)**: lists `[]` (POS charges only).
3. `POST /operator/void/apply` with `transactionId: 2`:
   - **Before (`b8a8b14` / `576038d`)**: HTTP `200`, balance became `1000`, journal `[1000, -250, 250]`.
   - **After (`4399151`)**: HTTP `400` (`"Only POS charges can be voided"`), balance stays `750`, journal `[1000, -250]`.

## Fix

- `handlers/voidHandler.ts`:
  - Added `isPosChargeTransaction()` and `isVoidablePosCharge()`: a transaction row is a voidable POS charge iff `amount < 0`, `!voided_at`, and `note` starts with `"pos:"` (the prefix written by `handlers/posChargeHandler.ts`: `pos:<shiftId>:<terminalId>[:items]`). LNURL withdrawals (`Payment: <n> units` from `handlers/lnurlHandler.ts`) and legacy/untyped debits without the `pos:` prefix are conservatively excluded.
  - `handleVoidTransactions()` now filters recent rows with `isVoidablePosCharge()`.
  - `handleVoidApply()` looks up the target transaction via `findCardTransaction()` (checks the 200 most recent rows via `listTransactions`, falling back to `exportCardState` if the card has 200+ rows) and refuses with HTTP `400` (`"Transaction not found"`, `"Transaction already voided"`, or `"Only POS charges can be voided"`) before calling `voidTransaction()`.
- `templates/voidPage.ts`: updated UI heading and helper copy to make explicit that only POS charges are eligible for voiding.
- `tests/ledger/referenceLedger.ts` & `tests/ledger/ledgerCommands.ts`: closed `F6` in `CARD_RULE_FINDINGS` (`["F1"]`).
- **Outside C2b ownership (follow-up)**: `durableObjects/cardReplay/balanceHandlers.ts` (`handleVoid`) still checks only `amount >= 0` at the DO level (and has no `MAX_BALANCE` cap — observation O3). Enforcing the `pos:` type check (or an explicit `type` column) inside `handleVoid` is noted for a follow-up outside C2b ownership.

## Evidence

- Before (red at `576038d`): `/root/handoffs/boltcard-campaign-2026-12/evidence/C/f6-red.log` — `f6-void-charges-only.test.ts` 2 failed (withdrawal listed and voided with HTTP 200; untyped debit listed and voided); `LEDGER_STRICT=1 ... -t FINDING-6` failed.
- After (green at `4399151`): `/root/handoffs/boltcard-campaign-2026-12/evidence/C/f6-green.log` — `tests/voidHandler.test.ts` 21 passed; `tests/integration/f6-void-charges-only.test.ts` 2 passed; `LEDGER_STRICT=1 ... -t FINDING-6` 1 passed; default ledger model 24 passed | 1 skipped.

## Verification

```bash
npx vitest run tests/voidHandler.test.ts --maxWorkers=2
npx vitest run --config vitest.integration.config.js tests/integration/f6-void-charges-only.test.ts --maxWorkers=2
LEDGER_STRICT=1 bash tests/ledger/run-ledger-model.sh -t "FINDING-6"
```


## Follow-ups of the independent review (fix unit C3e, not done here)

- The void reversal is not capped at `MAX_BALANCE`, and that is reachable with operator routes alone: charge 500 on a
  funded card, top up to the cap, void the charge; the balance is then `MAX_BALANCE + 500`, the card violates the
  numeric contract this campaign enforces on restore, and no further credit is possible.
- Through a direct Durable Object call any unvoided negative row can still be voided (the rule lives in the handler
  only). Low today: the binding is reachable from Worker code only.
- Test defects named by the review are fixed in `403fd0a`: the refusal tests assert the reason ("Only POS charges can
  be voided"), not only the status 400.

## Closed in unit C3h — the rule is enforced where the balance is written

- `handleVoid` (`durableObjects/cardReplay/balanceHandlers.ts`) now refuses, with `400` and no write, a row that is not a POS charge — the handler's own
  predicate: a negative amount whose note starts with `pos:` — a row that is already voided, and a reversal that would lift the balance above
  `MAX_BALANCE`. It answers the handler's reasons (`"Only POS charges can be voided"`, `"Balance would exceed maximum"`, `"Transaction already voided"`),
  so a direct Durable Object call gets the same refusal as the route. Fix `7fbdeb8`, red first in `ab3ac3a`. The in-memory Durable Object mirrors the rule
  by hand (`tests/replayNamespace.ts`); the `/void` conformance cases pin the two together (`tests/do/mockConformanceCases.ts`).
- Evidence (`/root/handoffs/boltcard-campaign-2026-12/evidence/C/`), red at `600e9be`: `c3h-void-red.log` — `tests/do/voidRule.real.test.ts`, a direct call
  voided a settled withdrawal and an untyped debit and a void at the cap answered `200` (4 failed | 4 passed); `c3h-void-integration-red.log` —
  `tests/integration/void-cap.test.ts`, the review's sequence (charge 500, top up to the cap, void the charge) answered `200`. Green at `46b1213`: `c3h-final-unit.log`, `c3h-final-integration.log` and `c3h-final-fault.log`. `c3h-final-do.log` is red there (302 of 303: "a void writes no key" voided a plain debit and expected `200`); the test voids a POS charge row since the merge `e7a6796`. The strict ledger run and the seeds 1559256746 and 1528104734 had no log from the unit; they were measured by the review and recorded by the orchestrator on the merged tree (`orch-c3h-ledger-strict.log`, `orch-c3h-ledger-seed-*.log`).
- The reference model follows (`90029f0`): `void()` refuses a reversal above `MAX_BALANCE`. The random ledger run reaches the sequence on seed `424242`
  (top up to the cap, charge 394, top up 247, void the charge).
- Not edited by the unit, outside its ownership, and settled since: `NUMERIC-AUDIT.md` observation O3 described the uncapped `handleVoid`
  (corrected at the close of the campaign), and `tests/do/cardReplayDO.real.test.ts` ("a void writes no key") voided a debit without a `pos:`
  note and expected `200`; it voids a POS charge row on the integration branch (merge `e7a6796`).
