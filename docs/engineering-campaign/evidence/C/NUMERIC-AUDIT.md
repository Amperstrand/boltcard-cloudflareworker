# Numeric Audit — Amount Paths from HTTP Input to SQL Bind

This document traces every monetary amount path in the Boltcard Cloudflare Worker from HTTP input to Durable Object SQLite binds, records the numeric findings (`FINDING-5`, `FINDING-8`), and documents observations pinned by `tests/ledger/ledgerFindings.ts` ("numeric audit pins").

## Contract

- Minor unit: integer millisatoshis (`msat`) or venue integer minor units.
- Balance bounds: `[0, MAX_BALANCE]` where `MAX_BALANCE = 2147483647` (`2^31 - 1`, `utils/constants.ts`).
- Documented amount rule: positive integer only (`Amount must be a positive integer`).

## Amount Paths

### 1. Operator Top-Up (`POST /operator/topup/apply`)
- **Input**: JSON body `amount` (validated by `topupBodySchema` in `utils/schemas.ts` as string or number).
- **Parsing**: `parsePositiveInt(data.amount)` in `utils/validation.ts` (`validateAmount` in `utils/cardHandler.ts`).
  - **Fixed (`FINDING-5`, `ffa72b6`)**: strictly parses safe positive decimal integers (optional surrounding whitespace, decimal digits only, leading zeros allowed, no sign/decimal/exponent/trailing text, `<= Number.MAX_SAFE_INTEGER`); `"5.5"`, `"1e3"`, `"+50"`, `"50abc"`, and unsafe integers are rejected with HTTP `400`.
- **DO bind**: `handleCredit` (`durableObjects/cardReplay/balanceHandlers.ts`) checks `amount <= 0` and `currentBalance + amount > MAX_BALANCE`, then binds `amount` and `newBalance` to `card_state.balance` and `transactions.amount`.

### 2. Operator POS Charge (`POST /operator/pos/charge`)
- **Input**: JSON body `amount` (or menu items).
- **Parsing**: `parsePositiveInt(data.amount)` in `utils/validation.ts` (fixed in `ffa72b6`).
- **DO bind**: `handleDebit` (`durableObjects/cardReplay/balanceHandlers.ts`) checks `currentBalance < amount` (402), then binds `-amount` and `newBalance` to `card_state.balance` and `transactions.amount`.

### 3. Operator Refund (`POST /operator/refund/apply`)
- **Input**: JSON body `amount` or `fullRefund: true`.
- **Parsing**: `parsePositiveInt(data.amount)` for partial refund (fixed in `ffa72b6`); `getBalance()` for full refund.
- **DO bind**: Calls `creditCard` (`handlers/refundHandler.ts:45`) — see `FINDING-1`.

### 4. Operator Void (`POST /operator/void/apply`)
- **Input**: JSON body `transactionId`.
- **Parsing**: `parsePositiveInt(transactionId)` (`handlers/voidHandler.ts:26`, fixed in `ffa72b6`).
- **DO bind**: `handleVoid` (`durableObjects/cardReplay/balanceHandlers.ts:113-131`) computes `voidAmount = Math.abs(txn.amount)` and `newBalance = currentBalance + voidAmount`.
- **Observation O3**: `handleVoid` did not check `newBalance > MAX_BALANCE`; voiding a charge after a top-up near `MAX_BALANCE` could lift `card_state.balance` above `MAX_BALANCE`. Fixed in unit C3h (`7fbdeb8`): the Durable Object refuses the reversal with `400` and writes nothing (`FINDING-6.md`).

### 5. LNURL-Withdraw Callback (`GET /boltcards/api/v1/lnurl/cb/:p?k1=...&pr=...&amount=...`)
- **Input**: Query params `amount` (optional) and `pr` (optional bolt11 invoice).
- **Parsing** (`handlers/lnurlHandler.ts:109` at `ba84f0e`, the `amountMsat` line of `handleLnurlpPayment`; the line number moves with every edit of that file):
  - If `explicitAmount !== null`: `parsePositiveInt(explicitAmount)` (fixed in `ffa72b6` — non-integer notations and values `> Number.MAX_SAFE_INTEGER` are rejected with HTTP `400` before `recordTap` / `claimTap`).
  - Otherwise: `decodeBolt11Amount(invoice)` (`utils/bolt11.ts`).
- **DO bind**:
  - `recordTap` / `claimTap` stores `amount_msat` on `taps` before balance check.
  - `debitCard` (`handleDebit`) rejects `currentBalance < amount` with 402.

### 6. Operator State Restore (`POST /operator/cards/:uid/restore` → DO `/import-state`)
- **Input**: JSON export payload (`card_state`, `transactions`, `taps`, `replay_state`, `card_config`).
- **Parsing / Validation**: `handleImportState` (`durableObjects/cardReplay/stateExportHandlers.ts`) validates rowid-alias binds, required NOT NULL fields, **financial numeric contract (`validateImportNumericFields`, fixed in `4815cc2`)**, duplicate rowids, and reserved config keys BEFORE the `DELETE` phase.
- **Fixed (`FINDING-8`, `4815cc2`)**: Non-safe-integer amounts, non-integer/negative/`> MAX_BALANCE` `card_state.balance` or `transactions[].balance_after`, and negative/non-integer `taps[].amount_msat` are rejected with HTTP `400 { error: "Invalid import body: ..." }`, leaving existing card state untouched (`card_state.balance: null` continues to default to `0` per pinned DO conformance). `tests/replayNamespace.ts` imports the same validator for mock-vs-real parity by construction.

## Pinned Observations (`tests/ledger/ledgerFindings.ts`)

All five observations below are pinned by tests in `tests/ledger/ledgerFindings.ts` (`describe("ledger model: numeric audit pins (NUMERIC-AUDIT.md)")`):

1. **Bolt11 fallback exactness**: Without `amount`, callback debits the exact bolt11 invoice amount (e.g., `1 nBTC = 100 msat`, `2530 pBTC = 253 msat`).
2. **Sub-millisecond rounding**: `decodeBolt11Amount` rounds picobitcoin amounts to whole millisatoshis (`3p` → `0` → refused with 500; `5p` and `7p` → `1 msat`).
3. **Beyond safe-integer range (updated in `ffa72b6`)**: `amount` strings above `Number.MAX_SAFE_INTEGER` (e.g. `"9007199254740992"`, `"9007199254740993"`) are now rejected with HTTP `400` by `parsePositiveInt` before claiming a tap or touching the ledger.
4. **Unusable invoice → HTTP 500**: Invoices without a usable amount (`lnbc1syntheticinvoice`, `garbage`, `lntb1500n1psynthetic`) return HTTP 500 (not 400) and still consume the tap (first-callback-wins) without touching the ledger.
5. **Explicit `amount` precedence**: When both `pr` and `amount` are present, `amount` wins without cross-checking against the invoice amount.
