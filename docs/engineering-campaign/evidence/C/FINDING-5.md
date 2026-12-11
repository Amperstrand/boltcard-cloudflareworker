# FINDING-5: Non-integer amount strings are silently truncated by `parseInt`

- **Status**: `open` (unit C2b fixes this)
- **Severity**: Medium — silently charges/tops up wrong amounts instead of rejecting malformed input

## What Happens

On a funded card (balance `1000`):
1. `POST /operator/topup/apply` with `amount: "5.5"`:
   - **Observed**: HTTP `200`, balance becomes `1005` (truncated to `5`).
   - **Documented**: HTTP `400`, balance stays `1000`.
2. `POST /operator/topup/apply` with `amount: "1e3"`:
   - **Observed**: HTTP `200`, balance becomes `1006` (truncated to `1`).
   - **Documented**: HTTP `400`, balance stays `1000`.

## Where

- `utils/validation.ts:22-26` — `parsePositiveInt` uses `parseInt(String(raw), 10)`, which stops at the first non-digit character and silently drops trailing decimals, exponents, or text.

## Why It Matters (Event Scenario)

An operator types `5.5` (intending 5.50 EUR or a decimal amount) or pastes `1e3` into a top-up or POS charge field. Instead of rejecting the input with a clear validation error, the Worker silently credits or charges `5` or `1`, causing an immediate discrepancy between the cash drawer and the card ledger.

## Documented Rule

Handler error messages (`"Amount must be a positive integer"`) and `docs/boltcard-protocol.md`: amounts are strictly positive integers; non-integer notations must be rejected with HTTP `400` and mutate nothing.

## Reproduction

```bash
LEDGER_STRICT=1 bash tests/ledger/run-ledger-model.sh -t "FINDING-5"
```
