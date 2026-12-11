# Claims across key versions (CLAIMS-LIFECYCLE)

Which operations forget a card's withdrawal claims, which keep them, and why. Written for C2 review MEDIUM-2. This document states the unit's decisions; it is not a quotation of an existing rule.

- **Status**: MEDIUM-2 `fixed in 9da9d23` (red-first test in `07727fb`). Extended by unit C2d: the operator taps follow the rule (`ec1ffe1`), the rule is evaluated inside the Durable Object (`d7278ee`), and the programming flow no longer clears (`401e620`).
- **Scope**: `handlers/lnurlwHandler.ts` (step-1 activation), `utils/validateCardTap.ts` (operator taps), `durableObjects/cardReplay/cardStateHandlers.ts` (`/activate`), `handlers/fetchBoltCardKeys.ts` (reset removed).

## Terms

- **Claim** — a `taps` row of a card whose status is not `read`: a withdrawal callback for that counter was already processed. The callback refuses a claimed counter with `409` "Tap already claimed" (`durableObjects/cardReplay/tapHandlers.ts`, first callback wins).
- **High-water mark** — `replay_state.last_counter`. Step 1 and the callbacks only move it up; replay enforcement against it is off by default (`REPLAY_ENFORCE`).
- **Re-programmed** — the physical card was written with the keys of a newer version than it held before.

## The problem (MEDIUM-2)

Since FINDING-3, `terminate` keeps the claims. The dashboard (`POST /api/card/reactivate`) and batch (`action: "reprovision"`) paths deliver new keys without a reset, so the claims of the previous key version outlive it. A card that was re-programmed and whose counter starts again at 1 is then refused at the callback for every counter below the old high-water mark, with "Tap already claimed", although the tap is new.

Reproduced on the trunk by the review and pinned red in `07727fb`: balance `1000`; version-1 keys; counter `2` settles `50`, step 1 at counter `3`; terminate; re-provision; step 1 with the version-2 keys at counter `1` → `200`, active at version 2; callback counter `2` → `409`; callback counter `4` → `200`; balance `925` instead of `900`.

(The card of this reproduction is on key version 2 after the re-provision, so the first-key-version condition added in C2d does not touch this case.)

## Decision

**Adopted — (b) the claims are cleared at the point where a version higher than the previous active version is actually activated, on proof of the new keys.** Implemented in the step-1 branch of `handlers/lnurlwHandler.ts` (`resolveCardVersion`, state `keys_delivered`): after version detection matched `latest_issued_version`, after `setCardK2` and after `activateCard` succeeded, the handler called the existing `resetReplayProtection` (as of C2d, `d7278ee`, the clear is the Durable Object's — see the C2d update below; the reasoning of this section is unchanged).

- **Trigger is the proof, not the delivery.** `deliverKeys` only issues keys; it never clears. A card is treated as re-programmed only when a tap validates the CMAC of the newest issued version. `keys_delivered` is reached through `deliverKeys`, which always increments `latest_issued_version`, so "the tap proves `latest_issued_version`" means "a version higher than any the card was activated with before".
- **Never for the same keys.** A tap that matches an older version (the card was not physically re-programmed) activates that version and keeps every claim. That is what keeps MEDIUM-1 closed: after terminate → re-provision, the original keys come back through step 1 and the recorded callback of a settled tap is still refused (`409`).
- **Order: activate first, then clear.** If the activation write fails, the handler answered `500` and the claims stayed untouched. If only the clear failed, it was logged and the card stayed active with the old claims: a failure that blocks, never one that pays twice. (C2c. Since `d7278ee` there is one write, so the two can no longer differ.)
- **What is cleared:** `taps`, `k1_challenges`, `replay_state` — what `/reset` clears (`handleReset`).

**Rejected — (a) key the claim on (key version, counter) inside the Durable Object.**

- Correct in principle and race-free, but it changes the Durable Object contract: an additive column and migration, the export/import of the new column, and the same logic in the in-memory Durable Object mock that the unit tier and the mock/real conformance suite rely on (`tests/replayNamespace.ts`, parity by construction). Those files are owned by other units in this campaign; (b) needs none of them.
- With (a) every future reader of `taps` must remember the version dimension; with (b) the table keeps its meaning.

## C2d update — where the rule is evaluated, and who else follows it

The C2 review of C2c listed three follow-ups on this rule (verdict `reviews/C2c.verdict.md`: one MEDIUM, one LOW, residual 1 above). Unit C2d closed all three; the record with reproductions and commit hashes is `ACTIVATION-FORM.md`.

- **One write (review LOW, residual 3).** The comparison used the card state read at the start of the request, and the clear was a second Durable Object request. Reproduced: request A reads `keys_delivered` and stalls; request B proves the newest keys, activates the card, and a withdrawal settles; A resumes, compares against its stale snapshot, and erases the claim of the withdrawal that settled after the activation. The recorded callback then paid a second time (balance `100000 → 80000` for two withdrawals of `10000`). Closed in `d7278ee`: `POST /activate` takes `proves_new_keys`, and the Durable Object forgets the claims only when the request states that proof **and** the row is still `keys_delivered` **and** the activating version equals the row's `latest_issued_version` **and** that version is above 1, all read in the activation itself. A late request finds the card active and clears nothing.
- **A card on its first key version keeps everything.** The full-tier run after `ec1ffe1`/`d7278ee` failed `tests/integration/claimOrder.test.ts` A (issue #53): a provisioned card with no balance gets a callback that is refused for insufficient balance but consumes the tap; the operator then tops the card up with the same tap, which is the card's first activation; the clear had erased the consumed claim and the recorded callback paid. Step 1 had the same hole since `9da9d23`. A card whose newest issued version is 1 had no keys before, so whatever claims it has were made with the keys it holds now. Condition added: `latest_issued_version > 1`. Red first: `replay: 200, balance: 9999` (operator tap) and `replay: 402` instead of `409` (step 1), log `evidence/C/c2d-first-version-red.log`.
- **The operator taps (residual 1).** Top-up, POS charge, refund and void activate a key-delivered card through `utils/validateCardTap.ts`. They now follow the rule (`ec1ffe1`): step 1 and both branches of the operator tap call `activateCardProvingKeys`, the one function that stores the proven K2 and writes the activation.
- **The programming flow (review MEDIUM, residual 4).** It cleared when it delivered keys, without proof of what the card holds. Removed in `401e620`.

**Rejected in C2d — keying the Durable Object's clear on the row's state and version alone.** That is what the unit's brief specified. It makes the batch `activate` action, which has no proof of what the card holds, clear the claims too, and that opens a double settlement: terminate, re-provision (version 2), batch `activate` (claims erased), the card was never re-written, so terminate and re-provision again (version 3), step 1 with its version-1 keys activates version 1, and the recorded version-1 withdrawal settles a second time. Reproduced on the real Worker by defect injection (not committed): `recorded: 200, balance: 800` where `409, 900` is required (`evidence/C/c2d-atomic-defect-injection.log`). Hence the proof flag; batch `activate` keeps its behaviour.

**Order, checked against an in-flight callback.** The proven K2 is stored before the activation is written. Once it is, data signed with the previous keys fails authentication, whether or not a claim still exists for it. A callback signed with the previous keys that passed authentication before that store either claims before the clear (its claim is erased and its data no longer authenticates: `403`) or after it (its claim stands: `409`). **Correction, from the independent review of C2d (from reading, not reproduced): there is a third interleaving.** A callback that read the old K2 before `/set-k2` and reaches the counter check after `/activate` erased `replay_state` is accepted: `recordTap` finds no high-water mark, and the callback consults `claimTap` only when the counter is rejected, so the withdrawal would be debited a second time. The window needs both activation round trips to land between that callback's config read and its counter check, where the callback has no `await`. It has existed since `9da9d23` for step 1 and, since this unit, for every operator tap that is the first request to see a re-programmed card's new keys. Open: store the key version with each claim and make the callback's claim check unconditional (proposal 7(h), with residual 8). If storing the K2 fails, the activation goes ahead without the clear: the card may be blocked below its old high-water mark, which is the availability residual — a settled withdrawal paid twice is not.

## What this assumes about the physical counter — not verified on hardware

The fix only matters if a re-programmed NTAG 424 can present a counter at or below the card's old high-water mark (typically: the counter restarts at 0 or 1 after re-personalization). No hardware was used in this unit. The repository's own flows make the same assumption (the programming flow and the "wipe resets replay state for reprovisioned cards" flow clear `replay_state`), so it is treated as plausible.

The fix is also harmless if the assumption is wrong: if a re-programmed card's counter continues above the old high-water mark, no new tap collides with an old claim, and clearing them changes nothing observable — old recorded callbacks are still refused by their CMAC (the card holds other keys now).

## Who clears claims, who keeps them

| Operation | Claims | Since |
|---|---|---|
| `terminate` (batch, cardholder lock) | kept | FINDING-3 (`b892b58`) |
| Operator activation form | kept | FINDING-9 (`129ab89`); the form refuses a re-keyed card with `409` (C2R-4, `4783a3b`) |
| Step 1, key-delivered card proving the **newest** issued version | **cleared** | this fix; inside the Durable Object since `d7278ee` |
| Step 1, key-delivered card proving an **older** version | kept | FINDING-3, MEDIUM-1 |
| Operator tap (top-up, charge, refund, void) activating a key-delivered card with the **newest** issued version | **cleared** | C2d, `ec1ffe1`, `d7278ee` |
| Operator tap proving an **older** version | kept | C2d, `ec1ffe1` |
| Any activation of a card on its **first** key version (`latest_issued_version` = 1) | kept | issue #53, C2d: such a card had no previous keys |
| Programming flow (pull-payment endpoint, delivers keys) | kept | C2d, `401e620` (it cleared before) |
| Batch `activate` | kept | it has no proof of the card's keys (C2d decision) |
| Everything else (callback, `wipe`, batch `terminate`/`reprovision`) | kept | — |

A replay with the **same** keys stays refused: no path clears the claims of a card that did not prove new keys with its newest issued version.

## Residuals

Closed in C2d (each with a committed red-first test, see `ACTIVATION-FORM.md`): 1 (operator taps, `ec1ffe1`), 3 (stalled duplicate — it was reproducible with a stalled Durable Object call, `d7278ee`), 4 (programming flow, `401e620`).

Open:
2. **Batch `activate` does not clear, by decision.** It activates without a tap (`handlers/cardBatchHandler.ts`), so there is no proof to key the clear on. Pinned on the real Durable Object: a card that is terminated, re-provisioned and batch-activated keeps its recorded callback refused, including after a later activation of its original keys. A card batch-activated without holding the new keys is refused (`403`) until it is re-programmed or its operator terminates and re-provisions it again. That is the availability cost of not clearing without proof.
5. **A planted state.** `POST /operator/cards/:uid/restore` can import `card_state` with `keys_delivered` and any `latest_issued_version` (FINDING-8). An operator can therefore construct a card for which "proves the newest version" is true for old keys. Operator-only, same trust level as deleting the claims directly. The import code is owned by unit C2b.
6. **Outstanding k1 challenges at key delivery (`K1_FRESH`, default OFF).** The programming flow no longer erases them. A challenge stays single-use and expires by its TTL (`K1_FRESH_TTL_SECONDS`, default 60 s), or is erased by the activation that proves the newest keys. This is the same posture `terminate` already has.
7. **`resetReplayProtection()` and Durable Object `/reset` have no production caller left.** They are kept because tests use them; retirement is proposed in `DOC-PROPOSALS.md`.
8. **A claim made with the newest keys before the card's first activation, on a version above 1, is erased by that activation.** The callback does not require step 1 to have run, so a funded `keys_delivered` card can have a claim made with its newest keys before any activation; the first activation (step 1 or an operator tap) then erases it and the recorded callback can settle a second time. It needs the newest keys and a card that was re-provisioned and funded but not yet tapped by its holder; a wallet does step 1 first, so the claim normally follows the activation. Pre-existing for step 1 since `9da9d23`; extended to the operator taps by `ec1ffe1`/`d7278ee`. Not fixed: telling such a claim from a previous-key claim needs the key version (or the delivery time) stored with the claim, and `taps` is owned by unit C3c (`schema.ts`). Proposed in `DOC-PROPOSALS.md` section 7(h). Until then: tap the card once (step 1) right after re-provisioning it.

## What an API client notices

- A re-programmed card's withdrawal callback at a counter below the card's old high-water mark settles (`200`) instead of `409` "Tap already claimed", once the card has tapped step 1 with its new keys — or once an operator endpoint (top-up, charge, refund, void) was the first request to see its new keys (C2d).
- After that activation the card's tap history starts empty: the `taps` rows of the previous key version are gone, so they no longer appear in the history of `GET /card/info` and the per-card analytics figures (`durableObjects/cardReplay/tapHandlers.ts`, computed from `taps`) start from zero. The transaction journal is not touched, so the journal entries of `/card/info` history and the balance are unchanged. This is the same effect the programming flow's reset already has.
- No other status code or response body changes. Since `d7278ee` the clear costs no extra Durable Object request: it is part of the activation write.
- The programming flow no longer forgets a card's claims (C2d, `401e620`). A card that goes through the flow and is not re-written keeps them: its recorded callbacks stay refused after it is activated again with its original keys.
