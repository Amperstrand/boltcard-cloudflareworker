# FINDING-7: Shift summary KV read-modify-write loses concurrent increments

- **Status**: `open` (unit C2b fixes this)
- **Severity**: Medium — reconciliation dashboard under-reports venue totals under concurrent operator activity (per-card DO ledgers remain exact)

## What Happens

1. **Direct function test**: 10 concurrent calls to `updateShiftSummary(env, shiftId, "topup", 7)`:
   - **Observed**: `topupCount` is strictly `< 10` (typically `1`–`3`) and `topupTotal = topupCount * 7`, whereas 10 sequential calls record `{ count: 10, total: 70 }`.
   - **Documented**: `{ count: 10, total: 70 }` regardless of concurrency.
2. **HTTP pipeline test**: 2 cards × 5 concurrent top-ups (`100` and `101`, total `1010`):
   - **Observed**: All 10 HTTP requests succeed (`200`) and both per-card DO balances are exact, but the reconciliation dashboard delta under-reports the 10 top-ups.
   - **Documented**: Reconciliation delta equals `{ count: 10, total: 1010 }`.

## Where

- `utils/shiftSummary.ts:54-60` (and subsequent `env.UID_CONFIG.put(...)`) — `updateShiftSummary` performs a plain non-atomic KV `get` → mutate → `put`. Cloudflare KV has no compare-and-swap, so overlapping updates overwrite each other.

## Why It Matters (Event Scenario)

During a busy event with multiple POS terminals or top-up booths sharing a shift, two operators tap cards at the same time. Both cards are credited/debited accurately in their Durable Objects, but the shift summary drops one of the increments, causing the end-of-shift reconciliation report to disagree with the actual cash drawer and card balances.

## Documented Rule

`AGENTS.md` (`recordAuditEvent`, `updateShiftSummary`): every accepted top-up, POS charge, refund, and void must be counted in the shift summary and reconciliation dashboard.

## Reproduction

```bash
LEDGER_STRICT=1 bash tests/ledger/run-ledger-model.sh -t "FINDING-7"
```
