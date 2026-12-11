# FINDING-9: the operator activation form resets replay protection, erasing the tap claims

- **Status**: `fixed in 129ab89` (red-first test in `a6751c9`)
- **Severity**: High (review `C2R-1`) — one operator action re-opens every previously settled withdrawal of a live card for replay while balance remains

Found and reproduced by the independent review of unit C2 (HIGH-1). Pre-existing on `main`: `FINDING-3.md` said "fixed" without listing this second path.

## What Happens

On a live version-1 fakewallet card (balance `1000`), keys and lifecycle untouched throughout:
1. Tap `#7` settles a `100` withdrawal via callback: HTTP `200`, balance `900`.
2. Replaying the exact same callback: HTTP `409` ("Tap already claimed"), balance `900`.
3. Operator submits the activation form (`POST /experimental/activate/form` with `{uid}`; operator session and CSRF): HTTP `201`.
4. Replaying the exact same recorded callback again:
   - **Observed (before the fix)**: HTTP `200` `{"status":"OK","balance":800}`.
   - **Documented**: HTTP `409`, balance stays `900`.

## Where

- `handlers/activateCardHandler.ts` (`handleActivateCardSubmit`): called `resetReplayProtection(env, uid)` unconditionally, before writing the config.
- `durableObjects/cardReplay/balanceHandlers.ts:145` (`handleReset`): deletes the `taps` rows (the withdrawal claims), the `k1_challenges` and the `replay_state` row.
- The form changes nothing else: it writes the version-1 deterministic keys and `payment_method: "fakewallet"` into the card config and never touches `card_state`. So the card, its keys, its balance and its state stay exactly as they were — only the claims are gone.

## Why It Matters (Event Scenario)

Every callback URL that a terminal, a proxy or an attacker ever recorded for a card becomes payable again the moment an operator "activates" that card through this form. Nothing about the card has to change: same keys, same state, same balance. The form is operator-authenticated, so this is not reachable by an outsider on its own; it turns a routine operator action into a silent replay window for every settled withdrawal of that card.

## Documented Rule

Written (quoted):

> `AGENTS.md`, "Witnessed semantics (2026-08-25, production, percard-burned card)": "Callback claim is **first-callback-wins even when the first attempt fails** — a replay after an "Insufficient balance" rejection still gets `"Tap already claimed"`. The bolt11 claim commits before balance checks; double-spend via replay is impossible."

The rule this unit applies, derived from that sentence and from `FINDING-3.md` (this is the unit's decision, not a quotation): **an operation that does not change the card's keys must not erase the tap claims.**

## Decision (adopt / reject)

**Adopted — (a) no reset at all in the activation form.**

- The form registers a card config. It changes neither the key version nor the lifecycle, so there is no state transition that could justify forgetting which taps already paid.
- The programming flow (`handlers/fetchBoltCardKeys.ts`, the pull-payment endpoint) resets replay protection when it delivers keys. That is the one place where a reset is justified: the card is about to hold new keys, and old claims then only block, never protect.
- A replay with the same keys stays refused forever, which is what `FINDING-3` requires.

**Rejected — (b) "reset only when `active_version` increases".**

- The form never writes `card_state`, so `active_version` never increases inside the form. The condition would never be true: behaviourally identical to (a), plus dead code that reads as if a reset could happen.

**Rejected — "reset only when the stored K2 changes"** (considered because the form does write a K2).

- Not sound. Sequence: terminate → reprovision (version 2 keys issued) → the form writes the version-1 K2 into the config → batch `activate` → a card that still holds the version-1 keys authenticates again. With the claims erased at the form, its recorded callbacks settle a second time.

**k1 challenges (`K1_FRESH`, default OFF) — nothing to clear.**

- The form no longer deletes them. A challenge is single-use, TTL-bound (60 s by default) and bound to one counter. One issued before the form stays valid for that same tap until it is used or expires — which is the documented step-1 idempotency, not a new way to pay twice (the settlement claim is per counter and stays in place).

## Fix

`handlers/activateCardHandler.ts`: the `resetReplayProtection` call is removed. Because the config write uses an optional-transport helper that would answer `201` without writing anything, and because the removed reset was what failed when the Durable Object binding was missing, the handler now refuses explicitly:

```ts
if (!env?.CARD_REPLAY) {
  logger.error("Replay protection Durable Object binding is not configured", { uid });
  return errorResponse("Internal error", 500);
}
```

### What an API client notices

- Success path: unchanged — HTTP `201` `{status:"SUCCESS", uid, config:{K2, payment_method:"fakewallet"}}`.
- Missing Durable Object binding: unchanged — HTTP `500` `{status:"ERROR", reason:"Internal error"}` (before: thrown by the reset; now: the explicit guard). Pinned by `tests/responsePatterns.test.ts`.
- Behaviour change: the card's `taps`, `replay_state` and `k1_challenges` survive the form. A callback recorded before the form is refused with `409` afterwards.

## Observations not changed by this fix (outside the finding's scope; for the owner)

### Proposed finding: the form downgrades the stored keys to version 1 — triaged as C2R-4, fixed by unit C2d in `4783a3b`

Fixed (lane C2d, red first in `c9de83c`): the form refuses with `409` when the submission would change the card (issued keys above version 1, another stored `K2`, another payment method) and merges instead of replacing when it is allowed. Record, owner decision and the rejected dispositions: `ACTIVATION-FORM.md` and `DOC-PROPOSALS.md` section 8. The text below is the finding as it was written by C2c.

Executed on the code of `677b679` against the real Durable Object (probe output: `/root/handoffs/boltcard-campaign-2026-12/evidence/C/c2c-probe-info2-and-form-k2.log`; the probe itself is not committed, it is not a regression test of anything this unit owns):

- Card terminated, re-provisioned and activated with its version-2 keys (`activeVersion 2`). A callback signed with the card's **version-1** keys: `403` - the old card is locked out, which is what re-provisioning is for.
- Operator submits the activation form for that UID once (`201`).
- The same version-1 callback: `200 {"status":"OK","message":"Payment processed","balance":990}`. The card state still says `active`, `activeVersion 2`; the config holds the version-1 K2.

Cause, read from the code: the form always writes the **version-1** keys, whatever version the card was last issued (`getDeterministicKeys(uid, env)` defaults to version 1), and it **replaces the whole config row**: `handleSetConfig` (`durableObjects/cardReplay/configHandlers.ts:29-54`) upserts `K2`, `payment_method`, `config_json` and `pull_payment_id` from the request body, so the last three become `fakewallet`, `NULL` and `NULL` (the `pull_payment_id` part is read from the code, not executed). The Worker authenticates with the stored K2 (`getUidConfig` -> CMAC), so after the form an old, lost or stolen version-1 card is accepted again.

Reach: an operator with a session and CSRF token, typing a UID into a form whose page calls it "Activate New Card". No attacker path on its own. Suggested dispositions for the owner: refuse the form for a card that is not `new` / `legacy` / `pending`; or write the keys of the card's current version and merge instead of replace. Not changed here: it is not part of the C2 verdict, and both options are product decisions.

### Not a finding: the form's page reports success as an error — fixed by unit C2d in `44cffb9`

`static/js/activate.js:164` treated `json.status === "OK"` as success, but the handler answers `status: "SUCCESS"`, so the page showed "Error: Unknown error" after a successful submit. Fixed in lane C2d (red first in `5e94f4f`); `tests/activateJs.test.ts` runs the script against the real handler.

## Reproduction & Verification

```bash
LEDGER_STRICT=1 bash tests/ledger/run-ledger-model.sh -t "FINDING-9"
npx vitest run --config vitest.integration.config.js tests/integration/withdrawal-lifecycle.test.ts
```

- **Before (`a6751c9`)**: FAILED — `{ replayAfterForm: 200, balance: 800, tapClaimPreserved: false }`; the integration regression failed with `expected 200 to be 409`.
- **After (`129ab89`)**: PASSED — `{ replayAfterForm: 409, balance: 900, tapClaimPreserved: true, replayCounterPreserved: true }`; a request without an operator session is refused (`302`), one with a bad CSRF token too (`403`), and neither touches the card. The reproduction is now a regression test that asserts the documented rule in both modes.
- Unit C2d added the activation form to the random command set (`tests/ledger/ledgerCommands.ts`, `activateForm`), with the model rule `activationForm` in `tests/ledger/referenceLedger.ts` (`0850009`): refused with `409` for a card issued keys above version 1, otherwise accepted with no change to ledger, lifecycle or claims. `tests/integration/activationForm.test.ts` pins the same on the real Durable Object
