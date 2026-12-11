# FINDING-2: LNURL-withdraw path ignores card lifecycle state (`terminated` / `wipe_requested`)

- **Status**: `fixed in 4307c05` (red-first test in `98e079a`, integration regressions in `f99f413`)
- **Severity**: High — terminated and wipe-requested cards can still withdraw funds via LNURL-withdraw

## What Happens

On a funded card (balance `1000`):
1. Operator terminates the card (`POST /operator/cards/batch` with `action: "terminate"`):
   - Step 1 (`GET /?p=...&c=...`): HTTP `403` (refused).
   - Callback (`GET /boltcards/api/v1/lnurl/cb/:p?k1=:c&amount=100`): HTTP `200`, balance debited to `900`.
2. Operator requests wipe (`POST /operator/cards/batch` with `action: "wipe"`):
   - Step 1 (`GET /?p=...&c=...`): HTTP `200` (allowed).
   - Callback (`GET /boltcards/api/v1/lnurl/cb/:p?k1=:c&amount=100`): HTTP `200`, balance debited to `900`.

- **Observed**: `{ terminated: { step1: 403, callback: 200, balance: 900 }, wipeRequested: { step1: 200, callback: 200, balance: 900 } }`
- **Documented**: `{ terminated: { step1: 403, callback: 403, balance: 1000 }, wipeRequested: { step1: 403, callback: 403, balance: 1000 } }`

## Where

- `handlers/lnurlwHandler.ts:301-303` — checks `cardState.state === CARD_STATE.TERMINATED` only; does not reject `CARD_STATE.WIPE_REQUESTED`.
- `handlers/lnurlHandler.ts:66-74` — calls `resolveCardIdentity(...)` without checking `auth.cardState.state` for `CARD_STATE.TERMINATED` or `CARD_STATE.WIPE_REQUESTED`.

## Why It Matters (Event Scenario)

A visitor loses their card and asks an operator to lock/terminate it (or mark it for wipe). Even after termination, anyone holding a previously captured tap URL (or tapping a wipe-requested card) can call the LNURL-withdraw callback directly and drain the card's remaining balance.

## Documented Rule

`docs/card-lifecycle-design.md`, `AGENTS.md` ("Card Lifecycle States"), and `utils/validateCardTap.ts`: a `terminated` or `wipe_requested` card is unusable until re-programmed and must be refused with HTTP `403` without debiting the balance.

## Reproduction & Verification

```bash
LEDGER_STRICT=1 bash tests/ledger/run-ledger-model.sh -t "FINDING-2"
```

- **Before (`98e079a`)**: FAILED — `terminated: { step1: 403, callback: 200, balance: 900 }`, `wipeRequested: { step1: 200, callback: 200, balance: 900 }`.
- **After (`4307c05`)**: PASSED — `terminated: { step1: 403, callback: 403, balance: 1000 }`, `wipeRequested: { step1: 403, callback: 403, balance: 1000 }`. Also verified by `tests/integration/withdrawal-lifecycle.test.ts` (including in-flight tap terminated before callback).
