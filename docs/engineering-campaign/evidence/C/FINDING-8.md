# FINDING-8: State restore binds financial columns verbatim (floats, text, above-cap values)

- **Status**: `fixed in 4815cc2` (red-first regression in `8f76183`)
- **Severity**: Medium — corrupted or crafted restore payloads broke integer ledger invariants and could freeze balance arithmetic

## What Happened (Before)

Restoring a card export via `POST /operator/cards/:uid/restore` with modified financial fields:
1. **Float** (`card_state.balance = 1000.5`, `transactions[0].amount = 1000.5`):
   - **Before (`b8a8b14` / `8f76183`)**: HTTP `200`, stored verbatim; subsequent top-up of `10` yielded `1010.5`.
   - **After (`4815cc2`)**: HTTP `400` (`"Invalid import body: ..."`), existing state untouched (`1000`), top-up of `10` yields `1010`.
2. **Text** (`card_state.balance = "xyz"`, `transactions[0].amount = "abc"`):
   - **Before (`b8a8b14` / `8f76183`)**: HTTP `200`, stored verbatim; subsequent top-up of `10` coerced balance to `10`.
   - **After (`4815cc2`)**: HTTP `400`, existing state untouched (`1000`), top-up of `10` yields `1010`.
3. **Above `2^53` / `MAX_BALANCE`** (`card_state.balance = 1e19`):
   - **Before (`b8a8b14` / `8f76183`)**: HTTP `200`, stored verbatim; subsequent POS charge of `500` succeeded (`200`) but balance stayed `1e19`.
   - **After (`4815cc2`)**: HTTP `400`, existing state untouched (`1000`), POS charge of `500` leaves `500`.

## Fix

- `durableObjects/cardReplay/stateExportHandlers.ts`:
  - Added exported `validateImportNumericFields(body)` and invoked it inside `handleImportState()` before the `DELETE` phase:
    - `card_state.balance` (when `!= null`; `null`/`undefined` still defaults to `0` per pinned DO conformance): must be a JS `number` with `Number.isSafeInteger(v) && v >= 0 && v <= MAX_BALANCE`.
    - `transactions[i].amount`: must be a JS `number` with `Number.isSafeInteger(v)` (signed integer minor units).
    - `transactions[i].balance_after`: must be a JS `number` with `Number.isSafeInteger(v) && v >= 0 && v <= MAX_BALANCE`.
    - `taps[i].amount_msat` (when `!= null`): must be a JS `number` with `Number.isSafeInteger(v) && v >= 0`.
  - Any violation returns `400 { error: "Invalid import body: ..." }` before any table `DELETE`, leaving existing card state intact; `handlers/cardBackupHandler.ts` maps the DO contract rejection through `ImportContractError` as HTTP `400`.
- `tests/replayNamespace.ts`: imports and invokes `validateImportNumericFields(body)` in the exact same order (mock-vs-real parity by construction).
- `tests/ledger/referenceLedger.ts`: marked `F8` closed.

## Evidence

- Before (red at `8f76183`): `/root/handoffs/boltcard-campaign-2026-12/evidence/C/f8-red.log` — `f8-restore-numeric-contract.test.ts` failed (`float card_state.balance: expected 200 to be 400`); `LEDGER_STRICT=1 ... -t FINDING-8` failed.
- After (green at `4815cc2`): `/root/handoffs/boltcard-campaign-2026-12/evidence/C/f8-green.log` — `f8-restore-numeric-contract.test.ts` 2 passed; `npm run test:do` 257 passed (including full mock-vs-real conformance); `LEDGER_STRICT=1 ... -t FINDING-8` 1 passed; `LEDGER_STRICT=1 ... -t FINDING` 7 passed | 1 failed (only `FINDING-1` remains open).

## Verification

```bash
npx vitest run --config vitest.integration.config.js tests/integration/f8-restore-numeric-contract.test.ts --maxWorkers=2
npx vitest run --config vitest.do.config.js --maxWorkers=2
LEDGER_STRICT=1 bash tests/ledger/run-ledger-model.sh -t "FINDING-8"
```
