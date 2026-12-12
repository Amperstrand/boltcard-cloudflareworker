# Doc proposals and items for triage (lane C, units C2c and C2d)

Proposed text for files this unit may not edit, plus observations that need an owner decision. Nothing here is applied. Unit C2c "claims-lifecycle" (C2 review follow-ups), branch `campaign/C2c-claims-lifecycle`. Unit C2d "activation-form", branch `campaign/C2d-activation-form`: sections 1, 2 and 3 were brought up to date, sections 4 and 6 are resolved, sections 7 and 8 are new.

## 1. `docs/card-lifecycle-design.md` — Q4 recommends the defect that FINDING-3 removed

Current text (lines 428-432 at `dbbbf8b`, quoted):

> ### Q4: Should `terminated` state reset the DO counter and taps?
>
> **Current behavior**: `/wipe` calls `resetReplayProtection()` which clears taps and counter. This makes sense for wipe — the card is being decommissioned.
>
> **Recommendation**: Yes, keep this. On termination, reset counter and taps. Fresh start on re-activation.

Why it is stale: the `taps` table holds the withdrawal claims. Resetting it on termination let the recorded callback of a settled tap settle a second time (FINDING-3, fixed in `b892b58`). The same defect existed in the operator activation form (FINDING-9, fixed in `129ab89`). The recommendation is the behaviour that was removed.

Proposed replacement:

> ### Q4: Should `terminated` state reset the DO counter and taps?
>
> **Current behavior**: nothing resets on termination. Terminate keeps the taps (the withdrawal claims: one row per processed callback) and the counter.
>
> **Recommendation**: keep it that way. A settled tap stays claimed for good: a recorded callback is refused (`409`) instead of paying again. Nothing deletes a claim — not terminate, not an activation, not delivering keys — and Durable Object `/reset` is retired. A claim belongs to the key version that made it, and each key version has its own counter mark, so a card written with new keys is not blocked by the claims of its old ones. See `docs/engineering-campaign/evidence/C/CLAIMS-LIFECYCLE.md`, section "C3e design".

The section just above it (the recommendation to version-scan during `keys_delivered` and "activate with that version") stays valid: that is the path by which a card that kept its old keys is activated with them again, and the kept claims are what protect it.

Updated in C2d (`401e620`): the earlier version of this replacement still named the programming flow as a clearing path. It no longer is. Updated in C3e: no activation clears claims any more, so the "one case" sentence is gone too.

## 2. `AGENTS.md`

a) "Conventions", the predicates line (line 279 at `dbbbf8b`): add the new predicate.

> Card state predicates from `utils/constants.ts`: `isCardUsable()`, `isCardTerminated()`, `canAutoActivate()`, `isCardNew()`, `canTransact()`, `canWithdraw()` — use instead of raw `=== CARD_STATE.X` comparisons

b) After the "Witnessed semantics (2026-08-25 …)" bullet (line 273), one bullet on who may forget a claim:

> - **Who may forget a withdrawal claim** (C3e, 2026-12): nobody. Terminate, every activation (step 1, the operator taps, batch `activate`), the programming flow and the operator activation form keep the claims and the counter marks, and Durable Object `/reset` is retired (`404`). A claim is filed under the key version that authenticated the tap (`tap_claims`); each key version has its own counter mark (`counter_marks`); `replay_state.last_counter` stays the global mark. The callback checks the claim first, before the counter. Full rule: `docs/engineering-campaign/evidence/C/CLAIMS-LIFECYCLE.md`, "C3e design".

c) The same bullet block could carry one line for the lifecycle gates (C2c LOW-1): "Step 1 and the callback refuse any state that is not on the `canWithdraw()` allow-list (`403`), including an unknown state planted through a state import."

## 3. Follow-up for the owner of `utils/validateCardTap.ts` (C2 review MEDIUM-2, residual 1 of `CLAIMS-LIFECYCLE.md`) — RESOLVED in C2d

Activation through an operator endpoint (top-up, POS charge, refund, void) activated a key-delivered card without clearing the claims of its previous keys. Fixed in C2d (`ec1ffe1`, then moved into the Durable Object in `d7278ee`): the file was in that unit's ownership, so no change is needed from another owner. The one-line call proposed here was implemented first and then withdrawn two commits later, because it compared against a stale snapshot of the card state (C2c review LOW, see `ACTIVATION-FORM.md`).

## 4. Proposed finding for triage: the operator activation form downgrades the stored keys to version 1 — TRIAGED as C2R-4, FIXED in C2d

Found while fixing FINDING-9; executed against the real Durable Object, details and probe output in `FINDING-9.md` ("Proposed finding"). Route: `POST /experimental/activate/form` (and `/activate/form`), operator session + CSRF. After one submission for a card that was re-provisioned to version 2, a callback signed with the card's old version-1 keys settles again (`403` before the form, `200` after). Cause: the form always writes the version-1 keys and replaces the whole config row.

Fixed in `4783a3b`. The owner decision the C2c review asked for is recorded in section 8.

## 5. Proposed finding for triage (C2 review INFO-2): what the card and operator surfaces expose

Executed shapes (probe output: `/root/handoffs/boltcard-campaign-2026-12/evidence/C/c2c-probe-info2-and-form-k2.log`):

| Route | Who can read it | What it returns |
|---|---|---|
| `GET /card/info?p=..&c=..` | anyone holding one recorded `p` of the card: the route skips the CMAC and the replay check | balance, state, and a history of the last taps: `counter`, `status`, `amount_msat`, timestamps, and the full **`bolt11`** of every settled withdrawal; `payment_hash`, `user_agent` and `request_url` are nulled (`utils/history.ts`) |
| `GET /operator/cards/:uid/export` | operator session | the raw Durable Object tables, including `taps.request_url` (for step-1 rows the full `/?p=..&c=..` tap URL), `taps.user_agent`, `taps.bolt11`, and `card_config.K2` |
| `GET /experimental/analytics/data` | operator session | aggregates only (`totalTaps`, `completedMsat`, …): no secret |

Assessment: no change proposed by this unit (the output format is not mine to change). The `card/info` exposure is a privacy matter: a bolt11 invoice reveals amount, payee node, description and payment hash, and the history reveals how the card was used; a settled invoice cannot be paid twice from it. The `export` exposure is the operator's own backup surface; it does carry the card's K2 and full tap URLs, which matters if exports are stored or shared (the restore side is FINDING-8).

## 6. Bug, not security: the activation form's page reports success as an error — FIXED in C2d

`static/js/activate.js:164` checked `json.status === "OK"`; the handler answers `status: "SUCCESS"`. After a successful submit the page showed "Error: Unknown error". Fixed in `44cffb9`; pinned by `tests/activateJs.test.ts`, which runs the script against the real handler.

## 7. Changes needed outside C2d's ownership

a) **Type the proof flag where the route is declared.** Resolved by unit C3e: `proves_new_keys?: boolean` is declared on `ActivateReq` in `durableObjects/cardReplay/routes.ts`, and `handleActivate` and `activateCardProvingKeys()` both type the body as `DoRequestBody<"/activate">`. The intersection and the local interface are gone.

b) **Give the shared activation its own home.** `activateCardProvingKeys()` lives in `utils/validateCardTap.ts` because both callers are files C2d owns and `card/lifecycle.ts` is not. It repeats the two option lines of `activateCard` (`legacyFallback`, `indexMetadata`). Proposed: move it next to `activateCard` in `card/lifecycle.ts`, or give `activateCard` an optional fourth argument. Until then the two must be changed together.

c) **`resetReplayProtection()` and Durable Object `/reset` are retired by unit C3e.** They had no production caller, and a route that deletes every claim contradicts "claims are never deleted". The tests that used them for isolation now clear the mock's own maps.

d) **Stale comment in `tests/worker.test.ts`**: resolved by C3e — the test no longer calls a reset; it asserts that no activation deletes the claims and the mark.

e) **`public/static/js/*.js` are byte-identical copies of `static/js/*.js` with no automated sync.** Wrangler's `[assets]` binding serves the `public/` copies, so an edit to a `static/js/` file that does not copy it over never reaches the deployed page. C2d updated `public/static/js/activate.js` by hand in `44cffb9` (it is the deploy twin of a file the unit owns; not in the unit's ownership list, flagged in the final report). Proposed: copy in the pre-commit hook next to `sync-js-exports`, or a lint that fails on a difference.

f) **`tests/lnurlwHandler.test.ts`** ("returns 500 when card activation fails for keys_delivered card") stubs `/activate` to answer 500 and expects 500 from step 1. Still green: the failure now surfaces through `activateCardProvingKeys`. No change needed; noted so that the next reader knows why it still holds.

g) **Batch `activate` on a card that was never re-written** locks the card out (`403`) until it is re-programmed or terminated and re-provisioned again. Existing behaviour, kept by decision (section 8). If the owner prefers a softer path, the batch action could refuse a `keys_delivered` card whose config K2 is still the previous version's — needs `handlers/cardBatchHandler.ts` and is small.

h) **Store which key version a claim was made with** (residual 8 of `CLAIMS-LIFECYCLE.md`). Resolved by unit C3e (`1def7bd`), with a different design from the one proposed here: nothing is cleared, ever. Claims are filed per `(key_version, counter)` in `tap_claims`, each key version has its own counter mark in `counter_marks`, and the callback checks the claim before the counter. A clear on `key_version < :active_version` would have erased a claim made with the newest keys before the first activation — residual 8 itself. See `CLAIMS-LIFECYCLE.md`, "C3e design".

## 9. C3e — for the owner of `durableObjects/cardReplay/stateExportHandlers.ts` (C2b)

Unit C3e added `tap_claims` (one withdrawal claim per key version and counter), `counter_marks` (one counter mark per key version) and the column `taps.key_version`. The export and import do not know them. Each case below refuses more than it should and never settles twice; the last one is what a correct restore would change.

| Case | What happens today | Proposed |
|---|---|---|
| `/export-state` selects the whole `taps` row | `taps.key_version` is exported; `/import-state` does not restore it, so a restored row has no version and counts as a claim for **every** version. Pinned by `tests/integration/claimVersions.test.ts` sequence (g) and `tests/do/mockConformanceCases.ts` (the export cases compare the column). | Restore the column when it is an integer, as the other `taps` columns are validated. |
| `tap_claims` and `counter_marks` are neither exported nor restored | A restored card has the claims that are in its `taps` rows (one per counter — a previous version's claim at a counter the newest version also used is not among them) and none of its per-version marks. The global mark is restored, so unversioned callers are unaffected. | Export and import both as additive keys of `version: 1`; an absent key means "empty", so an export written before C3e still imports. |
| `/import-state` deletes `taps` and not `tap_claims` | Importing an older export over a card leaves the claims made after that export. They stay refused, for good. | Delete both in the same phase as the other tables, after the existing `400` checks. |

## 8. Owner decision record — C2R-4, the operator activation form (asked for by the C2c review)

The form wrote the version-1 fake-wallet keys and replaced the whole config row on every submission. For a card that had been re-keyed it undid the key rotation: one operator action made the old keys valid again and re-routed the card's payment method. Two dispositions were on the table in section 4.

| Option | Decision | Reason |
|---|---|---|
| **Refuse when the submission would change the card** (`409`, static reason) | **Adopted** (`4783a3b`) | The form has no input that could justify a change: it knows only the UID. A refusal is visible, is shown on the page as the handler's reason, and leaves the card exactly as it was. |
| **Merge instead of replace when it is allowed** (keep `pull_payment_id`, `card_type`, the rest of the config) | **Adopted** (`4783a3b`) | Replacing the row blanked fields the operator never touched. The form now writes `K2` and `payment_method` only, and keeps a stored K2 byte for byte. |
| Write the keys of the card's current version instead | Rejected | For a deterministic card that is the newest issued version, which the card may not hold (the same defect, one step later); for a per-card or other-issuer card the deterministic key is simply the wrong key. Either way the card stops working and the form has no proof of what it holds. |
| Refuse by state (anything but `new` / `legacy` / `pending`) | Rejected | A live version-1 fake-wallet card is `active`, and FINDING-9 pins its idempotent re-submission with `201`; a state rule would turn that into a refusal. And state says nothing about which keys the card holds — the content of the config does. |

What the form refuses, with the reason the page shows (`handlers/activateCardHandler.ts`):

| Condition on the card's stored state and config | Answer |
|---|---|
| `latest_issued_version` or `active_version` above 1 | `409` "Card was issued keys of a newer version; the activation form only registers version-1 cards. Tap the card to activate it." |
| stored `K2` present and not the version-1 deterministic key (compared without regard to letter case) | `409` "Card is registered with different keys; the activation form does not replace a card's keys." |
| stored `payment_method` present and not `fakewallet` | `409` "Card uses another payment method; the activation form only registers fake-wallet cards." |
| card state or config cannot be read | `500` "Failed to read card state" / "Failed to read card config" — nothing is written |

Not changed: the answer for a card the form may register (`201`, `{status: "SUCCESS", uid, config: {K2, payment_method}}`), and the gates before it (405, 400 for an invalid body or UID).
