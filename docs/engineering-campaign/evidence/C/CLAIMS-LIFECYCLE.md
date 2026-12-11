# Claims across key versions (CLAIMS-LIFECYCLE)

Which operations forget a card's withdrawal claims, which keep them, and why. Written for C2 review MEDIUM-2. This document states the unit's decisions; it is not a quotation of an existing rule.

- **Status**: MEDIUM-2 `fixed in 9da9d23` (red-first test in `07727fb`)
- **Scope**: `handlers/lnurlwHandler.ts` (step-1 activation of a key-delivered card). No Durable Object change.

## Terms

- **Claim** — a `taps` row of a card whose status is not `read`: a withdrawal callback for that counter was already processed. The callback refuses a claimed counter with `409` "Tap already claimed" (`durableObjects/cardReplay/tapHandlers.ts`, first callback wins).
- **High-water mark** — `replay_state.last_counter`. Step 1 and the callbacks only move it up; replay enforcement against it is off by default (`REPLAY_ENFORCE`).
- **Re-programmed** — the physical card was written with the keys of a newer version than it held before.

## The problem (MEDIUM-2)

Since FINDING-3, `terminate` keeps the claims. The dashboard (`POST /api/card/reactivate`) and batch (`action: "reprovision"`) paths deliver new keys without a reset, so the claims of the previous key version outlive it. A card that was re-programmed and whose counter starts again at 1 is then refused at the callback for every counter below the old high-water mark, with "Tap already claimed", although the tap is new.

Reproduced on the trunk by the review and pinned red in `07727fb`: balance `1000`; version-1 keys; counter `2` settles `50`, step 1 at counter `3`; terminate; re-provision; step 1 with the version-2 keys at counter `1` → `200`, active at version 2; callback counter `2` → `409`; callback counter `4` → `200`; balance `925` instead of `900`.

## Decision

**Adopted — (b) the claims are cleared at the point where a version higher than the previous active version is actually activated, on proof of the new keys.** Implemented in the step-1 branch of `handlers/lnurlwHandler.ts` (`resolveCardVersion`, state `keys_delivered`): after version detection matched `latest_issued_version`, after `setCardK2` and after `activateCard` succeeded, the handler calls the existing `resetReplayProtection`.

- **Trigger is the proof, not the delivery.** `deliverKeys` only issues keys; it never clears. A card is treated as re-programmed only when a tap validates the CMAC of the newest issued version. `keys_delivered` is reached through `deliverKeys`, which always increments `latest_issued_version`, so "the tap proves `latest_issued_version`" means "a version higher than any the card was activated with before".
- **Never for the same keys.** A tap that matches an older version (the card was not physically re-programmed) activates that version and keeps every claim. That is what keeps MEDIUM-1 closed: after terminate → re-provision, the original keys come back through step 1 and the recorded callback of a settled tap is still refused (`409`).
- **Order: activate first, then clear.** If the activation write fails, the handler answers `500` and the claims are untouched. If only the clear fails, it is logged and the card stays active with the old claims: a failure that blocks, never one that pays twice.
- **What is cleared:** the same three tables the programming flow clears (`handleReset`): `taps`, `k1_challenges`, `replay_state`.

**Rejected — (a) key the claim on (key version, counter) inside the Durable Object.**

- Correct in principle and race-free, but it changes the Durable Object contract: an additive column and migration, the export/import of the new column, and the same logic in the in-memory Durable Object mock that the unit tier and the mock/real conformance suite rely on (`tests/replayNamespace.ts`, parity by construction). Those files are owned by other units in this campaign; (b) needs none of them.
- With (a) every future reader of `taps` must remember the version dimension; with (b) the table keeps its meaning.

## What this assumes about the physical counter — not verified on hardware

The fix only matters if a re-programmed NTAG 424 can present a counter at or below the card's old high-water mark (typically: the counter restarts at 0 or 1 after re-personalization). No hardware was used in this unit. The repository's own flows make the same assumption (the programming flow and the "wipe resets replay state for reprovisioned cards" flow clear `replay_state`), so it is treated as plausible.

The fix is also harmless if the assumption is wrong: if a re-programmed card's counter continues above the old high-water mark, no new tap collides with an old claim, and clearing them changes nothing observable — old recorded callbacks are still refused by their CMAC (the card holds other keys now).

## Who clears claims, who keeps them

| Operation | Claims | Since |
|---|---|---|
| `terminate` (batch, cardholder lock) | kept | FINDING-3 (`b892b58`) |
| Operator activation form | kept | FINDING-9 (`129ab89`) |
| Step 1, key-delivered card proving the **newest** issued version | **cleared** | this fix |
| Step 1, key-delivered card proving an **older** version | kept | FINDING-3, MEDIUM-1 |
| Programming flow (pull-payment endpoint, delivers keys) | cleared | existing behaviour, unchanged |
| Everything else (top-up, charge, refund, void, callback, batch `activate`, `wipe`) | kept | — |

A replay with the **same** keys stays refused forever: no path clears the claims of a card that did not prove new keys.

## Residuals (documented, not fixed here)

Residuals 1 and 4 are stated from reading the code; they were not executed in a test.
1. **Activation through an operator endpoint does not clear.** `utils/validateCardTap.ts` activates a key-delivered card too (top-up, POS charge, refund, void). A re-programmed card whose first tap after re-provisioning is an operator tap is activated there without the clear; its later wallet callbacks below the old high-water mark are refused until the counter passes it. Proposed follow-up (file not owned by this unit): the same one-line call, under the same condition (`detected === latest_issued_version`), after `activateCard` in the keys-delivered branch of `validateCardTap`.
2. **Batch `activate` does not clear.** It activates without a tap (`handlers/cardBatchHandler.ts`), so there is no proof to key the clear on. Recovery for such a card: the programming flow, or counters above the old high-water mark.
3. **A stalled duplicate of step 1.** Step 1 is idempotent and wallets repeat it. A repeat that arrives after the first one has activated the card sees `active` and does not clear. A duplicate that read the card as key-delivered and then stalls across the first request's whole round trip (response, wallet, callback) would clear after that callback settled. It needs a mid-request stall of hundreds of milliseconds between two consecutive awaits; it was not reproduced. Closing it needs the clear inside the Durable Object's `/activate` (atomic with the state transition), which requires the mock parity change described under (a).
4. **The programming flow clears without proof.** `handlers/fetchBoltCardKeys.ts` resets when it delivers keys, whatever the card is later written with. A card that keeps its old keys after that flow can replay recorded callbacks once it is activated again with them. Existing behaviour, outside this unit's verdict; listed here because the table would otherwise read as if every clear were proof-based.
5. **A planted state.** `POST /operator/cards/:uid/restore` can import `card_state` with `keys_delivered` and any `latest_issued_version` (FINDING-8). An operator can therefore construct a card for which "proves the newest version" is true for old keys. Operator-only, same trust level as deleting the claims directly.

## What an API client notices

- A re-programmed card's withdrawal callback at a counter below the card's old high-water mark settles (`200`) instead of `409` "Tap already claimed", once the card has tapped step 1 with its new keys.
- After that activation the card's tap history starts empty: the `taps` rows of the previous key version are gone, so they no longer appear in the history of `GET /card/info` and the per-card analytics figures (`durableObjects/cardReplay/tapHandlers.ts`, computed from `taps`) start from zero. The transaction journal is not touched, so the journal entries of `/card/info` history and the balance are unchanged. This is the same effect the programming flow's reset already has.
- No other status code or response body changes. The clear adds one Durable Object request to the step-1 request that activates a key-delivered card with its newest keys.
