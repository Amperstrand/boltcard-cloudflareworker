# FINDING-1 Decision Package: `/operator/refund` Semantics

- **Finding**: [FINDING-1](FINDING-1.md) — `POST /operator/refund/apply` credits the card instead of cashing out (debiting)
- **Status**: `owner decision` (no refund behaviour changed in unit C2b)
- **Interim UI mitigation shipped in C2b**: `/operator/refund` wording updated (`templates/refundPage.ts`, `static/js/refund.js`) so operators see the actual credit behaviour (`Balance 1000 + refund 300 = 1300 on the card`) rather than `"Remaining:"` while this decision is pending.

---

## 1. The Contradiction

The repository currently implements two incompatible models of what `/operator/refund` means:

| Layer | Current Model | Evidence |
|---|---|---|
| **Refund handler** | **Credit (adds to card)** | `handlers/refundHandler.ts:45` calls `creditCard(env, tap.uidHex, refundAmount, note)`. With `fullRefund: true`, lines 29–30 read the current balance `B` and credit `B` on top, doubling the card balance to `2B`. |
| **Reconciliation / Reports / Health** | **Debit (cash-out)** | `handlers/reconciliationHandler.ts:62-63`, `handlers/reportsHandler.ts:101-102,124`, and `handlers/healthHandler.ts:136-137` all compute:<br>`outstandingBalance = topupTotal - chargeTotal - refundTotal + voidTotal`<br>`netCashIn = topupTotal - refundTotal` |
| **Operator & Deployment Docs** | **Debit (cash-out)** | `docs/OPERATOR-GUIDE.md:86-105` ("cash-back for attendees leaving the event", "Full Refund: Card balance goes to zero", "Pay out cash to the attendee", "You cannot refund more than the card's balance"), `docs/VENUE-DEPLOYMENT.md:154-159`, `README.md:6,151-153,245`. |
| **Refund Desk UI (before C2b)** | **Ambiguous / misleading** | `templates/refundPage.ts` showed a red `FULL REFUND` button; `static/js/refund.js:117` printed `"Refunded X. Remaining: Y"` even though `Y = balance + X`. |
| **Existing Automated Tests** | **Credit (pins current code)** | 10+ test files and live scripts assert that refund increases balance (see Section 2). |

### Concrete Failure Mode Today

An attendee tops up `1000`, spends `0`, and walks up to the Refund Desk to cash out at the end of an event:
1. Operator taps the card → screen shows `1000`.
2. Operator clicks Full Refund and hands the attendee `1000` in cash.
3. Worker calls `creditCard(uid, 1000)` → card DO balance becomes **`2000`** (cardholder now holds both `1000` cash and `2000` spendable card balance).
4. Shift reconciliation computes `outstandingBalance = 1000 - 0 - 1000 + 0 = 0` and `netCashIn = 1000 - 1000 = 0`, reporting **`0` outstanding liability** while **`2000`** remains live on the card.

---

## 2. Full Impact Inventory

Files referencing refund semantics across the repository:

- **Runtime handlers**:
  - `handlers/refundHandler.ts` — `handleRefundApply` (`creditCard` call at line 45; `fullRefund` read-then-apply at lines 27–36; zero-balance short-circuit at lines 31–33).
  - `handlers/reconciliationHandler.ts:62-63` — `outstandingBalance`, `netCashIn`.
  - `handlers/reportsHandler.ts:101-102,124` — venue and per-shift `outstandingBalance`, `netCashIn`.
  - `handlers/healthHandler.ts:136-137` — `financialTotals.outstandingBalance`, `financialTotals.netCashIn`.
  - `utils/shiftSummary.ts` — stores unsigned `refundCount` / `refundTotal` (action-agnostic unless two distinct actions are introduced).
- **UI & client scripts**:
  - `templates/refundPage.ts`, `static/js/refund.js`, `public/static/js/refund.js`, `static/js/exports.ts`.
  - `static/js/virtual-card-widget.js` (auto-test step 4 expects `10000 - 3000 + 3000 = 10000`).
- **Documentation**:
  - `docs/OPERATOR-GUIDE.md:86-105`
  - `docs/VENUE-DEPLOYMENT.md:154-159`
  - `README.md:6,151-153,245`
- **Unit & Integration Tests pinning credit**:
  - `tests/refundHandler.test.ts` (partial credit, full doubles, >balance succeeds, `MAX_BALANCE` cap)
  - `tests/refundTopupPos.test.ts`
  - `tests/operatorFlows.test.ts`
  - `tests/state-machine.test.ts`
  - `tests/integration/lifecycle.test.ts` (note line 180 comment says `(cash-out)` while line 191 asserts `balanceBeforeRefund + 500`)
  - `tests/ledger/referenceLedger.ts`, `tests/ledger/ledgerFindings.ts`, `tests/ledger/ledgerCommands.ts` (currently acknowledges `F1`; `LEDGER_STRICT=1` asserts debit)
- **Playwright E2E & live scripts pinning credit**:
  - `tests/e2e/financial-flows.spec.ts` (lines 51–69, 201–212, 237–250)
  - `tests/e2e/user-stories.spec.ts` (US4, US5, US14)
  - `tests/e2e/hardware-financial.spec.ts` (lines 71–83)
  - `tests/e2e/operator-flows.test.ts`
  - `tests/e2e/virtual-card-sim.test.ts`
  - `tests/e2e/virtual-card.spec.ts` (auto-test step 4–5)
  - `scripts/live-lifecycle-test.mjs` (steps 10–11)
  - `scripts/live-integration-test.mjs`
  - `scripts/financial-flow-test.py`

---

## 3. Options

### Option A — Cash-Back / Debit Semantics (align code with docs & reconciliation)

`/operator/refund/apply` debits the card so the operator can hand out cash and reduce or zero the card's stored value.

- **Behaviour**:
  - Partial refund (`amount: N`): calls `debitCard(env, tap.uidHex, N, note)`. Rejects with `402` (or `400`) when `N > balance`.
  - Full refund (`fullRefund: true`): debits the entire current balance (ideally via an atomic DO `/debit-all` or single-threaded DO read+debit since per-card DOs serialize requests; returns `{ success: true, amount: 0, balance: 0, note: "refund:zero" }` when already 0, otherwise balance becomes `0`).
  - Transaction log records `-N` (`note: "refund:<shiftId>"`).
- **Required changes**:
  - `handlers/refundHandler.ts`: replace `creditCard` with `debitCard`, map insufficient-balance error cleanly.
  - `handlers/reconciliationHandler.ts`, `handlers/reportsHandler.ts`, `handlers/healthHandler.ts`: **no change** (formulas already assume debit).
  - `docs/OPERATOR-GUIDE.md`, `docs/VENUE-DEPLOYMENT.md`, `README.md`: **no change** (already describe cash-back).
  - `templates/refundPage.ts` & `static/js/refund.js`: update wording to cash-out (`Balance 1000 - cash-out 300 = 700 remaining`, full refund zeroes balance).
  - `tests/ledger/`: remove `F1` acknowledgement; flip `FINDING-1` to plain regression.
  - Existing tests & scripts (~14 files listed in Section 2, plus `static/js/virtual-card-widget.js` auto-test): update assertions from `balance + amount` to `balance - amount`, and >balance cases from 200 to 402/insufficient-balance.
- **Pros**:
  - Matches all venue documentation, operator mental model for festivals/events, and all three accounting endpoints (`reconciliation`, `reports`, `health`) without changing any financial formula.
  - Gives `fullRefund: true` a clear, safe, non-destructive meaning (zero the card on exit).
  - Cleanly separates cash-out (`/operator/refund`) from POS charge reversal (`/operator/void`, restricted to POS charges only in FINDING-6).
- **Cons**:
  - Breaking change for any caller or external test expecting `/operator/refund/apply` to add balance back to a card.
  - Requires updating ~14 test/script files in one coordinated PR.

---

### Option B — Store-Credit Semantics (keep handler credit, rewrite docs & reconciliation)

Keep `/operator/refund/apply` as a credit onto the card (e.g., refunding an item return as store credit when the original charge ID is unknown or already settled).

- **Behaviour**:
  - Partial refund (`amount: N`): continues calling `creditCard(env, tap.uidHex, N, note)` subject to `MAX_BALANCE`.
  - `fullRefund: true`: **must be removed or redesigned** — crediting a card by its own current balance makes no financial sense for store credit (an attendee with `1000` remaining who returns a `300` item should never receive `+1000`).
- **Required changes**:
  - `handlers/refundHandler.ts` & `utils/schemas.ts`: keep `creditCard`; deprecate/remove `fullRefund: true` (return 400 or drop from schema/UI).
  - `handlers/reconciliationHandler.ts`, `handlers/reportsHandler.ts`, `handlers/healthHandler.ts`:
    - Change `outstandingBalance` to `topupTotal - chargeTotal + refundTotal + voidTotal`.
    - Change `netCashIn` to `topupTotal` (store-credit refunds do not pay cash out of the till).
  - `docs/OPERATOR-GUIDE.md`, `docs/VENUE-DEPLOYMENT.md`, `README.md`: rewrite Refund Desk sections from cash-back to store-credit; remove claims about paying out cash or zeroing the card.
  - `templates/refundPage.ts` & `static/js/refund.js`: remove the Full Refund button, label clearly as Store Credit / Refund to Card.
  - `tests/ledger/`: update `ReferenceCardLedger` documented rule and remove `FINDING-1` (retire as "docs updated to match store-credit").
  - Existing unit/Playwright tests: partial-refund tests keep passing; only `fullRefund` tests need removal/rewriting.
- **Pros**:
  - Minimal churn to existing partial-refund API callers and Playwright tests (US4, US5, US14).
- **Cons**:
  - Leaves closed-loop event venues with **no way to cash out a card's remaining balance** at the end of an event.
  - Duplicates part of `/operator/topup` (unlinked credit onto card) and overlaps conceptually with `/operator/void` (reversing a POS charge).
  - Requires changing formulas in three reporting handlers (`reconciliationHandler`, `reportsHandler`, `healthHandler`) and rewriting all operator-facing docs.

---

### Option C — Explicit Mode (support both without ambiguity)

Two sub-options:

#### Option C1 — `REFUND_MODE` Environment Flag (rollout gate, `#87` pattern)

Follow the repo's opt-in feature-flag pattern (`utils/envFlags.ts`, used by `REPLAY_ENFORCE`, `K1_FRESH`, `ALLOWED_HOSTS`):

```ts
// utils/envFlags.ts (illustrative sketch — NOT implemented in C2b)
export type RefundMode = "debit" | "credit";

export function getRefundMode(env: Pick<Env, "REFUND_MODE">): RefundMode {
  const raw = (env.REFUND_MODE ?? "").trim().toLowerCase();
  return raw === "debit" || raw === "cashout" ? "debit" : "credit";
}
```

- `handlers/refundHandler.ts`: branches on `getRefundMode(env)` (`debitCard` vs `creditCard`), and exposes `mode` in JSON response and `/operator/refund` page rendering so UI copy always matches runtime behaviour.
- `handlers/reconciliationHandler.ts`, `handlers/reportsHandler.ts`, `handlers/healthHandler.ts`: apply `- refundTotal` in `debit` mode vs `+ refundTotal` (and `netCashIn = topupTotal`) in `credit` mode. (Note: flipping `REFUND_MODE` mid-event with existing shift records would mix signs across old and new `refund` ops unless `shift_op` records also record direction or shifts are cleared between events.)
- **Pros**: Safe, staged migration — existing tests stay green under default `"credit"`, venues opt in to `"debit"`, then default flips to `"debit"` and `"credit"` is retired once tests migrate.
- **Cons**: Doubles the test matrix while both modes exist; mid-event flag flips corrupt reconciliation unless `shiftSummary` distinguishes `refund_debit` vs `refund_credit`.

#### Option C2 — Two Explicit Operations (separate cash-out from store credit)

- Introduce `POST /operator/cashout/apply` (or `mode: "cashout" | "credit"` in request body + separate `shiftSummary` actions `cashout` vs `refund_credit`):
  - **Cash-out** debits the card (`fullCashout: true` zeroes balance), subtracts from `outstandingBalance` and `netCashIn`.
  - **Charge reversal** uses existing `/operator/void` (already POS-charge-only after FINDING-6).
  - **Store credit** (if needed at all) is explicitly named and adds to `outstandingBalance` without reducing `netCashIn`.
- **Pros**: Zero ambiguity in operator UI, API contracts, and shift accounting; both workflows work cleanly in the same event.
- **Cons**: Larger surface area (new route/UI/shift-summary action) than needed if `/operator/void` already covers item returns.

---

## 4. Recommendation

**Primary recommendation: Option A (Cash-Back / Debit semantics).**

1. **Accounting consistency**: `reconciliationHandler.ts`, `reportsHandler.ts`, and `healthHandler.ts` all already treat `refund` as a cash-out debit.
2. **Product completeness**: Closed-loop events need three distinct operator primitives — top-up (cash in → credit), POS charge / void (spend & reverse spend), and cash-out (debit → cash out). With FINDING-6 restricting `/operator/void` to POS charges, Option A completes that triad cleanly with zero dead features (`fullRefund: true` becomes genuinely useful instead of a balance-doubling bug).
3. **Cleanest migration if phased rollout is preferred**: If staging/live deployments or downstream test suites cannot switch in one PR, use **Option C1 (`REFUND_MODE=debit`)** as a short-lived transition flag (recording `refund_debit` vs `refund_credit` in `shiftSummary` so accounting never mixes signs), then remove `"credit"` mode once all tests are migrated.

---

## 5. Interim Mitigation Shipped in Unit C2b

Without changing `handlers/refundHandler.ts` or any API response shape:
- `templates/refundPage.ts` now displays an explicit mode banner (`#refund-mode-notice`):
  > `Credits card balance (adds to card — does not cash out or reduce balance). Example: balance 1000 + refund 300 = 1300 on the card.`
  and labels the action buttons `FULL REFUND (+CURRENT BALANCE)` and `CREDIT REFUND`.
- `static/js/refund.js` (and deploy twin `public/static/js/refund.js` + `static/js/exports.ts`) now displays the exact addition on success:
  > Title: `Refund credited to card`
  > Message: `Balance <before> + refund <amount> = <after> on the card`
  (removing the misleading `"Remaining:"` wording).
- Verified by Playwright E2E assertions in `tests/e2e/operator-ui.spec.ts` and `tests/e2e/nfc-ui.spec.ts`.
