# FINDING-1: Refund credits the card instead of cashing out (debiting)

- **Status**: `owner decision` — decision package prepared in [REFUND-SEMANTICS-DECISION.md](REFUND-SEMANTICS-DECISION.md) (unit C2b; refund behaviour unchanged pending owner choice; `/operator/refund` UI wording made honest in the interim)
- **Severity**: High — doubles card balance on full refund instead of zeroing it, and breaks the venue reconciliation formula (`outstandingBalance = topup - charge - refund + void`)

## What Happens

Calling `POST /operator/refund/apply` with `amount: 300` on a card with balance `1000`:
- **Observed**: HTTP `200`, balance becomes `1300`, journal `[1000, 300]`.
- **Documented**: HTTP `200`, balance becomes `700`, journal `[1000, -300]`.

Calling `fullRefund: true` on a card with balance `1000` credits an additional `1000` (balance becomes `2000`) instead of cashing out to `0`.

## Where

- `handlers/refundHandler.ts:45` — calls `creditCard(env, tap.uidHex, refundAmount, note)` instead of `debitCard(...)`.
- `handlers/reconciliationHandler.ts` — computes `outstandingBalance = topupTotal - chargeTotal - refundTotal + voidTotal`, which assumes refunds reduce outstanding liability.

## Both Sides (Why This Is an Owner Decision)

1. **Documentation and reconciliation**: `docs/OPERATOR-GUIDE.md:86-105` and `README.md:151-153,245` describe the Refund Desk as **cash-back** ("Cash out remaining balance", "Card balance goes to zero"). `handlers/reconciliationHandler.ts` subtracts `refundTotal` from `outstandingBalance` and `netCashIn`.
2. **Implementation and existing tests**: `handlers/refundHandler.ts:45` credits the card, and existing tests (`tests/refundHandler.test.ts` and Playwright US4) explicitly pin the credit behaviour (treating refund as crediting a card back for a returned item rather than cashing out).

Because changing this flips an existing tested contract, it requires an explicit owner decision on whether `/operator/refund/apply` is cash-out (debit) or store-credit (credit, in which case docs and reconciliation must change).

## Why It Matters (Event Scenario)

At the end of an event, a visitor brings their card with 1,000 sats remaining to the Refund Desk to cash out. The operator clicks "Full Refund", hands the visitor cash, and taps the card. Instead of zeroing the card, the Worker doubles the card balance to 2,000 sats while reconciliation subtracts 1,000 from outstanding liability.

## Documented Rule

`docs/OPERATOR-GUIDE.md:86-105`, `README.md:151-153,245`: a refund is a cash-out that debits the card; a full refund leaves the balance at zero; partial refund cannot exceed the card balance.

## Reproduction

```bash
LEDGER_STRICT=1 bash tests/ledger/run-ledger-model.sh -t "FINDING-1"
```
