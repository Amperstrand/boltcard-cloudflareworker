# FINDING-8: State restore binds financial columns verbatim (floats, text, above-cap values)

- **Status**: `open` (unit C2b fixes this)
- **Severity**: Medium — corrupted or crafted restore payloads break integer ledger invariants and can freeze balance arithmetic

## What Happens

Restoring a card export via `POST /operator/cards/:uid/restore` with modified financial fields:
1. **Float** (`card_state.balance = 1000.5`, `transactions[0].amount = 1000.5`):
   - **Observed**: HTTP `200`, stored verbatim; subsequent top-up of `10` yields `1010.5`.
   - **Documented**: HTTP `400`, existing state untouched (`1000`).
2. **Text** (`card_state.balance = "xyz"`, `transactions[0].amount = "abc"`):
   - **Observed**: HTTP `200`, stored verbatim; subsequent top-up of `10` coerces balance to `10` (erasing prior balance).
   - **Documented**: HTTP `400`, existing state untouched (`1000`).
3. **Above `2^53` / `MAX_BALANCE`** (`card_state.balance = 1e19`):
   - **Observed**: HTTP `200`, stored verbatim; subsequent POS charge of `500` succeeds (`200`) but balance stays `1e19` due to IEEE-754 precision loss.
   - **Documented**: HTTP `400`, existing state untouched (`1000`).

## Where

- `durableObjects/cardReplay/stateExportHandlers.ts` — `handleImportState` validates rowid-alias binds, NOT NULL fields, duplicate rowids, and reserved config keys, but does not validate that `card_state.balance` is an integer in `[0, MAX_BALANCE]` or that `transactions.amount` / `transactions.balance_after` are safe integers.

## Why It Matters (Event Scenario)

An operator restores a card from a manually edited or corrupted JSON backup. Because `handleImportState` accepts non-integer or out-of-range values, the card enters a broken numeric state where balances become fractional, reset to zero on the next top-up, or stop decreasing on charges.

## Documented Rule

`utils/constants.ts` (`MAX_BALANCE = 2147483647`): a card ledger holds integer minor units within `[0, MAX_BALANCE]`. Invalid financial columns in `/import-state` must be rejected with HTTP `400` before deleting existing state.

## Reproduction

```bash
LEDGER_STRICT=1 bash tests/ledger/run-ledger-model.sh -t "FINDING-8"
```
