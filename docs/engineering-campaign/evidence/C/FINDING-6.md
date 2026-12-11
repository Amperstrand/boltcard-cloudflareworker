# FINDING-6: Void endpoint lists and reverses LNURL withdrawals, not only POS charges

- **Status**: `open` (unit C2b fixes this)
- **Severity**: High — operator can void an already-settled Lightning/LNURL withdrawal and mint balance back onto the card

## What Happens

On a funded card (balance `1000`):
1. Card settles an LNURL withdrawal of `250`: HTTP `200`, balance `750`, journal `[1000, -250]`.
2. `GET /operator/void/transactions` for the card:
   - **Observed**: lists `[{ id: 2, amount: -250 }]` (the withdrawal).
   - **Documented**: lists `[]` (charges only).
3. `POST /operator/void/apply` with `transactionId: 2`:
   - **Observed**: HTTP `200`, balance becomes `1000`, journal `[1000, -250, 250]`.
   - **Documented**: HTTP `400`, balance stays `750`, journal `[1000, -250]`.

## Where

- `handlers/voidHandler.ts:65-67` — `handleVoidTransactions` filters only by `t.amount < 0 && !t.voided_at`, without distinguishing POS charges from LNURL withdrawals.
- `durableObjects/cardReplay/balanceHandlers.ts:108-111` — `handleVoid` checks only `amount >= 0` (`"Can only void charges (debits)"`), allowing any negative transaction row to be voided.

## Why It Matters (Event Scenario)

A visitor withdraws 250 sats to their external Lightning wallet via LNURL-withdraw, then visits an operator desk to void a mistaken POS charge. Because the void page lists the withdrawal alongside POS charges, the operator voids the withdrawal by mistake — crediting 250 sats back onto the card even though the Lightning payout has already settled externally.

## Documented Rule

`AGENTS.md` (`voidTransaction`: "for voiding POS charges"): only POS charges are listed on the void page and eligible for voiding; attempting to void an LNURL withdrawal must be refused with HTTP `400` and leave the balance untouched.

## Reproduction

```bash
LEDGER_STRICT=1 bash tests/ledger/run-ledger-model.sh -t "FINDING-6"
```
