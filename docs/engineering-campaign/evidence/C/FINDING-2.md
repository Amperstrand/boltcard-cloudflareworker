# FINDING-2: LNURL-withdraw path ignores card lifecycle state (`terminated` / `wipe_requested`)

- **Status**: `fixed in 4307c05` (red-first test in `98e079a`, integration regressions in `f99f413`); gates turned into an allow-list in `ba84f0e` (C2 review LOW-1, red-first test in `d1ddcb7`)
- **Severity**: High — terminated and wipe-requested cards can still withdraw funds via LNURL-withdraw

## What Happens

On a funded card (balance `1000`):
1. Operator terminates the card (`POST /operator/cards/batch` with `action: "terminate"`):
   - Step 1 (`GET /?p=...&c=...`): HTTP `403` (refused).
   - Callback (`GET /boltcards/api/v1/lnurl/cb/:p?k1=:c&amount=100`): HTTP `200`, balance debited to `900`.
2. Operator requests wipe (`POST /operator/cards/batch` with `action: "wipe"`):
   - Step 1 (`GET /?p=...&c=...`): HTTP `200` (allowed).
   - Callback (`GET /boltcards/api/v1/lnurl/cb/:p?k1=:c&amount=100`): HTTP `200`, balance debited to `900`.

- **Observed (before `4307c05`)**: `{ terminated: { step1: 403, callback: 200, balance: 900 }, wipeRequested: { step1: 200, callback: 200, balance: 900 } }`
- **Documented**: `{ terminated: { step1: 403, callback: 403, balance: 1000 }, wipeRequested: { step1: 403, callback: 403, balance: 1000 } }`

## Where

- `handlers/lnurlwHandler.ts` (step 1) — checked `cardState.state === CARD_STATE.TERMINATED` only; did not reject `CARD_STATE.WIPE_REQUESTED`.
- `handlers/lnurlHandler.ts` (`handleLnurlpPayment`, the callback) — called `resolveCardIdentity(...)` without checking `auth.cardState.state` for `CARD_STATE.TERMINATED` or `CARD_STATE.WIPE_REQUESTED`.

## Why It Matters (Event Scenario)

A visitor loses their card and asks an operator to lock/terminate it (or mark it for wipe). Even after termination, anyone holding a previously captured tap URL (or tapping a wipe-requested card) can call the LNURL-withdraw callback directly and drain the card's remaining balance.

## Documented Rule

Written (quoted):

- `AGENTS.md`, "Conventions": "Card state predicates from `utils/constants.ts`: `isCardUsable()`, `isCardTerminated()`, `canAutoActivate()`, `isCardNew()`, `canTransact()` — use instead of raw `=== CARD_STATE.X` comparisons"
- `AGENTS.md`, "Card Lifecycle States": `discovered` is "treated like active for taps"; "`wipe_requested` is a transient state; card returns to `active` after re-provisioning".
- `tests/state-machine.test.ts` (the transition matrix the repository pins): from `terminated` and `wipe_requested`, `tap` → `403` and `callback` → `403`; from `new`, `pending`, `keys_delivered`, `discovered` and `active` both succeed.

Derived by units C2 / C2c (decisions, not quotations):

- A card in `terminated` or `wipe_requested` can neither start nor settle a withdrawal: HTTP `403`, nothing debited (C2, `4307c05`).
- The gates are an **allow-list**: a state that is not on the list — unknown or missing — is refused with `403` as well (C2c, LOW-1, `ba84f0e`). `canWithdraw()` in `utils/constants.ts` is that list; it is the predicate `AGENTS.md` asks for in place of raw comparisons. The list is the set of states the transition matrix lets withdraw.

`docs/card-lifecycle-design.md` does not state this rule for withdrawals; its Q4 recommends the opposite for the claims (see `DOC-PROPOSALS.md`).

## Update (C2c, LOW-1): the gates are an allow-list

Before `ba84f0e` both gates were two literal comparisons each — a deny-list. Any other state string settled, including one planted through `POST /operator/cards/:uid/restore`, whose Durable Object import binds `card_state.state` verbatim (FINDING-8); and a card-state row without a `state` field settled too (`undefined` fails both `===` tests).

Reproduced before the fix (`d1ddcb7`): a genuine export of a funded card with `card_state.state` set to `"archived"`, restored → step 1 `200`, callback `200`, balance `750`.

Fix (`ba84f0e`):

- `utils/constants.ts`: `canWithdraw(state)` — `true` for `new`, `legacy`, `pending`, `keys_delivered`, `discovered`, `active`; `false` for everything else.
- `handlers/lnurlwHandler.ts` (step 1, before the CMAC is validated) and `handlers/lnurlHandler.ts` (callback): refuse with `403` when the state is missing or not on the list. `terminated` and `wipe_requested` keep their own reason strings; an unknown state gets the static reason `"Card is not available for withdrawal."` — the planted string is never echoed back.

What an API client notices: a card whose stored state is unknown or missing now answers `403 {status:"ERROR", reason:"Card is not available for withdrawal."}` at step 1 and at the callback (before: a withdrawal request, a settlement). No change for any known state.

If the owner wants `pending` or `new` cards not to withdraw, remove them from `canWithdraw` — one line, and the transition matrix rows for those states say which expectations follow.

## Residual (C2 review LOW-3): the gate and the claim are separate Durable Object requests

The lifecycle gate reads the card state; the claim (`claimTap`) and the debit are later, separate requests to the Durable Object, which do not re-check the state. A card terminated between the gate and the claim settles that one callback.

Decision: documented residual, not fixed.

- The callback settles a withdrawal the service itself issued (step 1 answered while the card was still usable), and the window is the callback's own processing time inside one Worker invocation.
- Closing it means the state check inside the Durable Object's claim/debit handler: a contract change in `tapHandlers.ts`, the same logic in the in-memory mock (`tests/replayNamespace.ts`, not owned by this unit) and the mock/real conformance cases. No failure was demonstrated that would justify that round trip.
- For `proxy` and `cashu` cards (`payment_method`), step 1 is relayed to the upstream service and the wallet calls the upstream's callback, so this Worker's callback gate does not stand in that path at all: a step-1 response relayed before the termination is redeemable upstream until it expires. Stated from reading the code, not executed.

Unit C2d re-read this and changed nothing here: the relay branch of `routeByPaymentMethod` is upstream of the activation code C2d touched, so a relayed step-1 response is still redeemable upstream after a termination, for as long as the upstream keeps it valid. It is not this Worker's claim to clear. The C2d changes to when claims are forgotten are in `CLAIMS-LIFECYCLE.md` and `ACTIVATION-FORM.md`; they do not touch this gate or this residual.

## Reproduction & Verification

```bash
LEDGER_STRICT=1 bash tests/ledger/run-ledger-model.sh -t "FINDING-2"
npx vitest run --config vitest.integration.config.js tests/integration/withdrawal-lifecycle.test.ts
```

- **Before (`98e079a`)**: FAILED — `terminated: { step1: 403, callback: 200, balance: 900 }`, `wipeRequested: { step1: 200, callback: 200, balance: 900 }`.
- **After (`4307c05`)**: PASSED — `terminated: { step1: 403, callback: 403, balance: 1000 }`, `wipeRequested: { step1: 403, callback: 403, balance: 1000 }`. Also verified by `tests/integration/withdrawal-lifecycle.test.ts` (including in-flight tap terminated before callback).
- **After `ba84f0e`**: the planted-state case passes in the same integration file ("a lifecycle state the Worker does not know") and in the transition matrix (`tests/state-machine.test.ts`, row `archived`).
