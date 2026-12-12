# FINDING-5: Non-integer amount strings are silently truncated by `parseInt`

- **Status**: `fixed in ffa72b6` (red-first regression in `9bf0c24`)
- **Severity**: Medium — silently charges/tops up wrong amounts instead of rejecting malformed input

## What Happened (Before)

On a funded card (balance `1000`):
1. `POST /operator/topup/apply` with `amount: "5.5"`:
   - **Before (`b8a8b14` / `9bf0c24`)**: HTTP `200`, balance became `1005` (truncated to `5`).
   - **After (`ffa72b6`)**: HTTP `400`, balance stays `1000`.
2. `POST /operator/topup/apply` with `amount: "1e3"`:
   - **Before (`b8a8b14` / `9bf0c24`)**: HTTP `200`, balance became `1006` (truncated to `1`).
   - **After (`ffa72b6`)**: HTTP `400`, balance stays `1000`.

## Call-Site Characterization (Pre-Fix Audit)

Every call site of `parsePositiveInt` (`utils/validation.ts`) and other numeric/amount parsers before the fix:

| Call site | Route / Purpose | Parameter role | Pre-fix behaviour | Post-fix (`ffa72b6`) |
|---|---|---|---|---|
| `utils/cardHandler.ts:53` (`validateAmount`) | `POST /operator/topup/apply`, `POST /operator/pos/charge` | Monetary amount | `parseInt(String(raw), 10)` truncated `"5.5"` → `5`, `"1e3"` → `1`, `"+50"` → `50`, `"50abc"` → `50`, rounded `> 2^53` | Strict positive safe integer |
| `utils/cardHandler.ts:57` (`validateAmount`) | `env.MAX_TOPUP_AMOUNT` cap | Monetary amount cap | Same loose `parseInt` | Strict positive safe integer |
| `handlers/refundHandler.ts:22,38` | `POST /operator/refund/apply` | Partial refund amount | Same loose `parseInt` | Strict positive safe integer |
| `handlers/voidHandler.ts:26` | `POST /operator/void/apply` | `transactionId` (positive integer rowid) | Same loose `parseInt` | Strict positive safe integer |
| `handlers/lnurlHandler.ts:109,140` | `GET /boltcards/api/v1/lnurl/cb/:p?amount=` | Withdrawal amount (msat) | Same loose `parseInt`; `> 2^53` reached DO tap row as rounded float | Strict positive safe integer (rejected 400 before tap claim) |
| `handlers/fakeInvoiceHandler.ts:40` | `GET /api/fake-invoice?amount=` | Invoice amount (msat) | Same loose `parseInt` | Strict positive safe integer |
| `handlers/loginActions.ts:121` | `POST /login` (operator top-up action) | Monetary amount | Same loose `parseInt` | Strict positive safe integer |
| `handlers/lnurlPayHandler.ts:64` | `GET /lnurlp/cb?amount=` | LNURL-pay amount (msat) | `Number(amountParam)` + `Number.isInteger` (accepts `"1e3"`, `"+50"`, `"1.0"`, `> 2^53`) | Outside C2b ownership (follow-up) |
| `handlers/menuHandler.ts:43` | `PUT /operator/pos/menu` | Menu item price (`>= 0`) | `parseInt(String(item.price), 10)` (truncates `"5.5"` → `5`) | Outside C2b ownership (follow-up) |
| `handlers/fetchBoltCardKeys.ts:37-38` | `GET /api/v1/pull-payments/:id/boltcards` | `min_sendable` / `max_sendable` defaults | `parseInt(...) \|\| 1000` | Unchanged (non-ledger config defaults) |
| `handlers/cardAuditHandler.ts:23`, `handlers/reportsHandler.ts:28`, `handlers/bulkWipeHandler.ts:12`, `handlers/clientLogHandler.ts:69` | Pagination limits, key version, `Content-Length` | Non-amount parameters | Own `parseInt` parsing | Unchanged (kept on own parsing) |

## Strict Amount Rule (`utils/validation.ts:parsePositiveInt`)

- **Numbers**: accepted iff `Number.isSafeInteger(raw) && raw > 0 && raw <= max`.
- **Strings**: optional surrounding whitespace (`raw.trim()`), decimal digits only (`/^[0-9]+$/`), no sign (`+`/`-`), no decimal point, no exponent, no base prefix (`0x`), no separators (`_`/`,`), no trailing characters; converted via `Number(trimmed)` and accepted iff `Number.isSafeInteger(n) && n > 0 && n <= max`.
- **Leading zeros decision**: **allowed** (e.g. `"007"` → `7`, `"00"` → rejected as `<= 0`). Leading decimal zeros have an unambiguous base-10 integer value and match the existing ledger model boundary table (`tests/ledger/referenceLedger.ts`).
- **All other types** (`null`, `undefined`, booleans, objects, arrays): rejected (`null`).

## Evidence

- Before (red at `9bf0c24`): `/root/handoffs/boltcard-campaign-2026-12/evidence/C/f5-red.log` — `f5-strict-amounts.test.ts` 2 failed (`"5.5"` returned HTTP `200`).
- After (green at `ffa72b6`): `/root/handoffs/boltcard-campaign-2026-12/evidence/C/f5-green.log` — `f5-strict-amounts.test.ts` 2 passed; `LEDGER_STRICT=1 bash tests/ledger/run-ledger-model.sh -t FINDING-5` 1 passed.

## Verification

```bash
npx vitest run --config vitest.integration.config.js tests/integration/f5-strict-amounts.test.ts --maxWorkers=2
LEDGER_STRICT=1 bash tests/ledger/run-ledger-model.sh -t "FINDING-5"
```


## Follow-up of the independent review (fixed in `403fd0a`)

The strict parser made a misconfigured limit disappear: a bound `MAX_TOPUP_AMOUNT` such as `"1000.0"` or `"+1000"`
parsed to null and the cap was skipped, so any amount up to `MAX_BALANCE` passed. A limit that is bound but
unreadable now answers 500 and logs an error; a plain digit string is enforced as before. Red first:
`tests/maxTopupAmount.test.ts` 6 failed, 3 passed (`evidence/C/orch-maxtopup-red.log` in the campaign directory).
The binding is unset in the repository's deploy configuration, so nothing changes for a correct configuration.
