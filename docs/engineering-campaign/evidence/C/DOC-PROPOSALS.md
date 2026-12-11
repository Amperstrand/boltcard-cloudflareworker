# Doc proposals and items for triage (lane C, unit C2c)

Proposed text for files this unit may not edit, plus observations that need an owner decision. Nothing here is applied. Unit: C2c "claims-lifecycle" (C2 review follow-ups), branch `campaign/C2c-claims-lifecycle`.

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
> **Recommendation**: keep it that way. A settled tap stays claimed for as long as the card holds the same keys, so a recorded callback is refused (`409`) instead of paying again. Claims are forgotten only when new keys are involved: the programming flow, and a step-1 tap that proves the card was written with the newest issued keys. See `docs/engineering-campaign/evidence/C/CLAIMS-LIFECYCLE.md`.

The section just above it (the recommendation to version-scan during `keys_delivered` and "activate with that version") stays valid: that is the path by which a card that kept its old keys is activated with them again, and the kept claims are what protect it.

## 2. `AGENTS.md`

a) "Conventions", the predicates line (line 279 at `dbbbf8b`): add the new predicate.

> Card state predicates from `utils/constants.ts`: `isCardUsable()`, `isCardTerminated()`, `canAutoActivate()`, `isCardNew()`, `canTransact()`, `canWithdraw()` — use instead of raw `=== CARD_STATE.X` comparisons

b) After the "Witnessed semantics (2026-08-25 …)" bullet (line 273), one bullet on who may forget a claim:

> - **Who may forget a withdrawal claim** (C2c, 2026-12): nobody for a card that keeps its keys — terminate (`b892b58`) and the operator activation form (`129ab89`) keep the `taps` claims and the counter, so the recorded callback of a settled tap stays refused. Two paths clear them: the programming flow (`handlers/fetchBoltCardKeys.ts`) and the step-1 activation of a card that proves its **newest** issued keys (`9da9d23`, C2 review MEDIUM-2: a re-programmed card's counter may start again below the old high-water mark). Full table and residuals: `docs/engineering-campaign/evidence/C/CLAIMS-LIFECYCLE.md`.

c) The same bullet block could carry one line for the lifecycle gates (C2c LOW-1): "Step 1 and the callback refuse any state that is not on the `canWithdraw()` allow-list (`403`), including an unknown state planted through a state import."

## 3. Follow-up for the owner of `utils/validateCardTap.ts` (C2 review MEDIUM-2, residual 1 of `CLAIMS-LIFECYCLE.md`)

Activation through an operator endpoint (top-up, POS charge, refund, void) activates a key-delivered card without clearing the claims of its previous keys. A re-programmed card whose first tap after re-provisioning is an operator tap is blocked at its wallet callbacks below the old high-water mark. Proposed change, same condition as step 1: after `activateCard(env, uidHex, activeVersion)` in the keys-delivered branch, when the detected version equals `latest_issued_version`, call `resetReplayProtection(env, uidHex)` (try/catch, `logger.warn`). Read from the code, not executed; the file is not owned by this unit.

## 4. Proposed finding for triage: the operator activation form downgrades the stored keys to version 1

Found while fixing FINDING-9; executed against the real Durable Object, details and probe output in `FINDING-9.md` ("Proposed finding"). Route: `POST /experimental/activate/form` (and `/activate/form`), operator session + CSRF. After one submission for a card that was re-provisioned to version 2, a callback signed with the card's old version-1 keys settles again (`403` before the form, `200` after). Cause: the form always writes the version-1 keys and replaces the whole config row. Suggested dispositions: refuse the form for a card that is not `new` / `legacy` / `pending`, or write the keys of the card's current version and merge instead of replace.

## 5. Proposed finding for triage (C2 review INFO-2): what the card and operator surfaces expose

Executed shapes (probe output: `/root/handoffs/boltcard-campaign-2026-12/evidence/C/c2c-probe-info2-and-form-k2.log`):

| Route | Who can read it | What it returns |
|---|---|---|
| `GET /card/info?p=..&c=..` | anyone holding one recorded `p` of the card: the route skips the CMAC and the replay check | balance, state, and a history of the last taps: `counter`, `status`, `amount_msat`, timestamps, and the full **`bolt11`** of every settled withdrawal; `payment_hash`, `user_agent` and `request_url` are nulled (`utils/history.ts`) |
| `GET /operator/cards/:uid/export` | operator session | the raw Durable Object tables, including `taps.request_url` (for step-1 rows the full `/?p=..&c=..` tap URL), `taps.user_agent`, `taps.bolt11`, and `card_config.K2` |
| `GET /experimental/analytics/data` | operator session | aggregates only (`totalTaps`, `completedMsat`, …): no secret |

Assessment: no change proposed by this unit (the output format is not mine to change). The `card/info` exposure is a privacy matter: a bolt11 invoice reveals amount, payee node, description and payment hash, and the history reveals how the card was used; a settled invoice cannot be paid twice from it. The `export` exposure is the operator's own backup surface; it does carry the card's K2 and full tap URLs, which matters if exports are stored or shared (the restore side is FINDING-8).

## 6. Bug, not security: the activation form's page reports success as an error

`static/js/activate.js:164` checks `json.status === "OK"`; the handler answers `status: "SUCCESS"`. After a successful submit the page shows "Error: Unknown error". Read from the code.
