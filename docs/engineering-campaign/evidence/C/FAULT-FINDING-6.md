# FAULT-FINDING-6 - A terminated card can still be debited

- **Status:** partly fixed — `fault-6-b` is fixed in `1e63ea2` (unit C2, verified by run on the trunk: default mode asserts the fixed behaviour, 403 and balance 700); `fault-6-a` and `fault-6-c` are still open (verified by run, unit C3)
- **Severity:** High - termination is not enforced where money moves
- **Repro:** `npx vitest run --config tests/fault/vitest.fault.config.js -t "fault-6-a"` (also `fault-6-c`); `fault-6-b` now passes in default mode
- **Strict:** `FAULT_STRICT=1` with the same command fails for `fault-6-a` and `fault-6-c` while they are open; `fault-6-b` passes
- **Scenarios:** `fault-6-a` (4601), `fault-6-b` (4602), `fault-6-c` (4603) - `tests/fault/fault-6-terminate-toctou.fault.ts`

Termination *is* enforced on the operator handlers and on the step-1 tap: with a
terminated card, top-up, charge, refund, void and `GET /?p&c` all answer 403 and
the balance is unchanged (`F-CONC-04`, seed 6204). This finding covers the three
places where it is not.

## A. TOCTOU: in-flight POS charge (`fault-6-a`)

- **Fault injected:** `/debit` is paused (`doCtrl` rule `pause`) after the
  charge passed its `/card-state` check; terminate commits meanwhile; `/debit`
  is then released.
- **Expected:** the charge is refused (403/409) inside the DO and the
  terminated card's balance stays 1000.
- **Actual:** terminate 200, card state `terminated`; the charge returns **200**
  and debits 400 - balance **600**, rows `[1000, -400]`, state still
  `terminated`.

## B. Sequential bypass through the LNURL callback (`fault-6-b`)

- **Fault injected:** none beyond the terminate itself.
- **Steps:** fund 1000, withdraw 300 (balance 700), terminate, re-present the
  **already-spent** tap to `/boltcards/api/v1/lnurl/cb`.
- **Expected:** 403, balance 700, no new debit or tap row.
- **Actual (before the fix):** **200** and a second debit of 300 - balance **400**, rows
  `[1000, -300, -300]`, state `terminated`. The next replay is 409.
- **Fixed in `1e63ea2` (ledger FINDING-2 and FINDING-3, unit C2):** the callback refuses a
  terminated card with 403, and `/terminate` keeps the tap claims, so the spent tap stays
  refused even where the gate does not apply. Verified by run on the trunk: the scenario
  asserts 403 or 409, balance 700, rows `[1000, -300]`.

## C. LNURL-pay callback (`fault-6-c`)

- **Steps:** terminate an lnurlpay card, call `/lnurlp/cb`.
- **Expected:** 403, no call to the upstream Lightning Address.
- **Actual:** **200**, upstream called twice in the scenario (metadata +
  callback), i.e. an invoice is still resolved for a terminated card.

## Root cause

- `durableObjects/cardReplay/balanceHandlers.ts`: `handleDebit()` and
  `handleCredit()` do not look at `card_state.state`. The state check lives in
  the Worker handler before the RPC, which is what makes A possible.
- `handlers/lnurlHandler.ts:66` and `handlers/lnurlPayHandler.ts:69` call
  `resolveCardIdentity()` without `requireState: true` and never check
  `isCardTerminated()`.
- B additionally relies on terminate wiping `taps` and `replay_state`
  (`handleTerminate`): with the claim rows gone, a tap that was already spent
  is new again to the replay check.

## Why it matters

Termination is the operator's "stop this card" action. After it, the card can
still move money through the wallet-facing callbacks, and - because
termination erases the replay history - with taps that were already used
before termination.

## Suggested direction for unit C2 (not applied here)

Check the card state inside the DO for every mutation (`/debit`, `/credit`),
pass `requireState: true` on both callback paths, and decide explicitly what
terminate should erase (keeping claim history, or keying claims on something
that survives the wipe).

## Verified / not verified

- Verified: in-process workerd run (twice, deterministic) and by code reading.
- Not verified: against the deployed Worker; `fault-6-c` uses a fake Lightning
  Address provider, so what a real provider does with the callback for a
  terminated card was not observed. The refusals were not verified for `proxy`
  or Cashu cards.
