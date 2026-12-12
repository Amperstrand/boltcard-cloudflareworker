# Claims across key versions (CLAIMS-LIFECYCLE)

Which operations forget a card's withdrawal claims, which keep them, and why. Written for C2 review MEDIUM-2. This document states the unit's decisions; it is not a quotation of an existing rule.

- **Status**: MEDIUM-2 `fixed in 9da9d23` (red-first test in `07727fb`). Extended by unit C2d (`ec1ffe1`, `d7278ee`, `401e620`, `700c069`). **Superseded by unit C3e (design below)**: the clear-on-activation rule is replaced by versioned claims and per-version high-water marks so no activation ever deletes claims and neither C2d review M1 nor residual 8 can settle twice.
- **Scope**: `durableObjects/cardReplay/schema.ts`, `tapHandlers.ts`, `cardStateHandlers.ts`, `routes.ts`, `types.ts`, `card/taps.ts`, `card/lifecycle.ts`, `handlers/lnurlHandler.ts` (claim check), `handlers/lnurlwHandler.ts`, `utils/validateCardTap.ts`, `tests/replayNamespace.ts`.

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

---

## C3e design — versioned claims and per-version high-water marks

**Decision (supersedes C2c/C2d delete-on-activation).** Adopt option (a): stop deleting withdrawal claims and counter high-water marks on activation. Store each withdrawal claim keyed by `(key_version, counter)` and keep a separate counter high-water mark per `key_version`. The primitive that wiped claims without proof (`resetReplayProtection()` / Durable Object `POST /reset`) is retired.

Why the C2c rejection of (a) no longer holds: C2c rejected (a) because `schema.ts`, `tapHandlers.ts`, and `tests/replayNamespace.ts` were owned by other units; C3e owns all three and makes the change additively without altering `taps.counter`'s `INTEGER PRIMARY KEY` contract or breaking `stateExportHandlers.ts` (owned by C2b).

### What is stored (additive schema, in-place upgrade)

| Table / column | Key & shape | Purpose | Writers |
|---|---|---|---|
| `tap_claims` (new table) | `PRIMARY KEY (key_version, counter)`; `bolt11`, `status`, `amount_msat`, `created_at`, `updated_at` | Authoritative withdrawal claim store. A row with `bolt11 IS NOT NULL` or `status != 'read'` is claimed forever under its `key_version`. Never deleted by `/activate`, `/deliver-keys`, `/terminate`, or `/request-wipe`. | `handleRecordRead` (`'read'`, `INSERT OR IGNORE`); `handleRecordTap` (`'pending'`, refuses if already claimed); `handleClaimTap` (`'pending'` on insert or `'read' -> 'paying'` on update, refuses `409` if already claimed); `handleUpdateTapStatus` (status/bolt11/amount update for the matching `(key_version, counter)`). Backfilled on schema init from pre-change `taps` rows. |
| `replay_state.version_counters` (additive `TEXT` column on `replay_state`) | JSON map `{"<key_version>": <last_counter>}` alongside existing `last_counter` | Per-version counter high-water mark. Each key version starts with no high-water mark (`null`) and advances monotonically on its own. Legacy `last_counter` is kept updated for existing readers (`export-state`, fault harness). When `version_counters IS NULL` (in-place upgrade or legacy `/import-state`), `last_counter` is attributed to the card's legacy version. | `handleCheck` (write mode) and `handleRecordTap` (on strict advance for that `key_version`). Never deleted by `/activate`. |
| `taps.key_version` (additive `INTEGER` column on `taps`) | Nullable `INTEGER` on existing `counter INTEGER PRIMARY KEY` table | Records which key version wrote the latest display/settlement row in `taps` so `/list-taps`, `/analytics`, `/mark-transmitted` (C3c), `/export-state`, and `/import-state` (C2b) keep their existing contracts. When a newer version reuses a counter, `taps` updates in place via `ON CONFLICT(counter) DO UPDATE` (never `INSERT OR REPLACE`); `tap_claims` preserves every version's claim separately. | `handleRecordRead` (inserts or updates only when `excluded.key_version > COALESCE(taps.key_version, 1)`); `handleRecordTap` and `handleClaimTap` (upsert with `key_version`). |
| `k1_challenges` (existing table, unchanged schema) | `k1 TEXT PRIMARY KEY`, `counter`, `created_at` | Single-use `K1_FRESH` challenges (default OFF). Cleared only by `handleActivate` when `proves_new_keys === true`, `state === 'keys_delivered'`, `active_version === latest_issued_version`, and `active_version > 1`, so an unused challenge issued under an old version cannot survive a proven re-key. | `handleK1Issue`, `handleK1Verify` (deletes on use), `handleActivate` (proves-new-keys gate above). |

**In-place upgrade and `/import-state` sync:**
- `initCardReplaySchema(sql)` runs `CREATE TABLE IF NOT EXISTS tap_claims`, `ALTER TABLE taps ADD COLUMN key_version INTEGER`, and `ALTER TABLE replay_state ADD COLUMN version_counters TEXT`. Any pre-existing `taps` rows with `key_version IS NULL` are backfilled into `tap_claims` under the card's legacy version (`active_version`, or `latest_issued_version - 1` if `keys_delivered` with `latest_issued_version > 1`, else `max(1, latest_issued_version)`), and `taps.key_version` is populated.
- Because `stateExportHandlers.ts` (owned by C2b) is the only remaining code that runs `DELETE FROM taps`, two SQLite triggers keep `tap_claims` consistent with `/import-state`: `AFTER DELETE ON taps` clears `tap_claims`, and `AFTER INSERT ON taps WHEN NEW.key_version IS NULL` mirrors restored rows into `tap_claims` under the restored card's legacy version. `replay_state.version_counters` is a column on `replay_state`, so `DELETE FROM replay_state WHERE singleton = 1` clears it automatically. Full multi-version export/import preservation is logged in `DOC-PROPOSALS.md` for C2b.

### Authenticating key version in the callback and tap paths

- **Step 1 (`handlers/lnurlwHandler.ts`) and operator taps (`utils/validateCardTap.ts`)**: resolve `activeVersion` (via `detectCardVersion` on `keys_delivered`, or `resolveActiveVersion(cardState)` / discovery) and pass `keyVersion: activeVersion` to `/check` and `/record-read`.
- **Callback (`handlers/lnurlHandler.ts`), legacy CMAC mode (`K1_FRESH` off, default)**: `resolveCardIdentity` loads `cardState` and `config.K2` and validates the CMAC against `config.K2`. The authenticating version `authVersion` is `auth.activeVersion ?? 1` when `card_state` is active/discovered/etc.; if `card_state` is `keys_delivered` with `latest_issued_version > 1` and `config.K2` does not match `latest_issued_version`'s deterministic key, the callback identifies which deterministic version matches `config.K2` (falling back to `auth.activeVersion ?? 1` for per-card/non-deterministic keys).
- **Callback (`handlers/lnurlHandler.ts`), `K1_FRESH` mode (default OFF)**: `resolveCardIdentity` runs with `skipCmac: true`; authorization is possession of the single-use `k1` challenge verified by `/k1-verify`. Because CMAC is skipped, the callback cannot identify the version from the card tap and assumes `auth.activeVersion ?? 1` (`resolveActiveVersion(cardState)`). An already-settled `k1` can never replay (it is deleted on first verify); an *unused* `k1` from an older version is cleared by a proven re-key (`proves_new_keys: true`) and expires by its TTL (default 60 s) otherwise. `k1ChallengeHandlers.ts` does not store `key_version` on challenges (outside C3e ownership; documented as residual).
- **Direct DO callers omitting `keyVersion`**: default to the card's current version in `card_state` (`active_version`, or `latest_issued_version` when `> 0`, else `1`), preserving backwards compatibility for direct callers and single-version tests.

### What the callback checks and in which order

1. Parse `p`, `k1`/`c`, `pr`/`amount` (`400` on missing/invalid).
2. `resolveCardIdentity` (decrypt `p`, read `card_state` and `card_config`, validate CMAC unless `K1_FRESH`).
3. `withdrawLifecycleRefusal(auth.cardState?.state)` (`403` unless on `canWithdraw` allow-list).
4. If `K1_FRESH`: `verifyK1Challenge` (single-use + TTL, `400` on failure).
5. Resolve `amountMsat` (`400` on invalid).
6. **Versioned counter + unconditional claim gate under `authVersion`**:
   - Call `recordTap(env, uidHex, counterValue, { keyVersion: authVersion, bolt11, amountMsat, userAgent, requestUrl })`.
   - Inside `handleRecordTap`:
     1. **Unconditional claim check first**: look up `(keyVersion, counterValue)` in `tap_claims`. If a row exists with `bolt11 IS NOT NULL` or `status != 'read'`, **refuse immediately with `409` `"Tap already claimed"`** — even if `counterValue` would strictly advance `keyVersion`'s high-water mark (e.g. a missing or lower high-water mark). Never overwrite an existing claim.
     2. Check `keyVersion`'s high-water mark in `replay_state.version_counters`. If `counterValue <= lastCounterForVersion`, return `409` `"Counter replay detected — tap rejected"`.
     3. Otherwise advance `keyVersion`'s high-water mark, write the `'pending'` claim to `tap_claims(keyVersion, counterValue)` (updating a `'read'` row if present), and upsert `taps` with `key_version = keyVersion`. Return `200 { accepted: true }`.
   - In `handlers/lnurlHandler.ts`: if `tapResult.accepted` is false, call `claimTap(env, uidHex, counterValue, { keyVersion: authVersion, bolt11, amountMsat })`.
   - Inside `handleClaimTap`: look up `(keyVersion, counterValue)` in `tap_claims`. If absent, insert `'pending'` and return `200 { claimed: true }`. If `bolt11` is set or `status != 'read'`, return `409 { claimed: false, reason: "Tap already claimed" }`. If `status == 'read'`, atomically update to `'paying'` with `bolt11` and return `200 { claimed: true }`.
   - If `!claim.claimed`, refuse the callback with `409` before any debit or outbound payment.
7. Settle payment (`processWithdrawalPayment`) and record settlement outcome (`updateTapStatus`, untouched from C3c).

### Behaviour on the six required sequences

| Sequence | What happens |
|---|---|
| **(a) M1 interleaving** (callback authenticates with old v1 K2 before `/set-k2`, proving activation to v2 runs, callback then hits counter/claim check) | Callback holds `authVersion = 1`. Proving activation to v2 deletes nothing: `tap_claims(1, c)` and `version_counters["1"]` remain intact. Callback calls `/record-tap` (and `/claim-tap`) with `keyVersion: 1`. Both see `(1, c)` already claimed and refuse with `409` "Tap already claimed". Zero second debit. |
| **(b) Residual 8** (re-provisioned card on v2 settles a callback with v2 keys *before* first activation, then activates v2 via step 1 or operator tap, then the v2 callback is replayed) | The pre-activation callback authenticates under `authVersion = 2` and writes `tap_claims(2, c)` and `version_counters["2"] = c`. The subsequent proving activation to v2 deletes nothing. Replaying the v2 callback checks `tap_claims(2, c)` → refused `409` "Tap already claimed". |
| **(c) Re-programmed card whose counter restarts at 1** (v1 settled counter 2 and tapped counter 3; terminated, re-provisioned to v2; card holds v2 keys and taps counter 1, then settles counter 2) | Step 1 with v2 at counter 1 activates v2 (`active_version = 2`), checks `version_counters["2"]` (`null` → accepted, becomes `1`), writes `tap_claims(2, 1) = 'read'`. Callback with v2 at counter 2 checks `tap_claims(2, 2)` (absent) and `version_counters["2"]` (`2 > 1` → accepted), writes `tap_claims(2, 2)`, and settles `200`. Meanwhile `tap_claims(1, 2)` remains claimed forever. *(Counter restart on physical hardware remains unverified.)* |
| **(d) Replay with the same keys** (at any time, including after terminate, re-provision without re-write, activation back to old keys, or re-key to a newer version and back) | Every settled or attempted callback under `(v, c)` stays in `tap_claims(v, c)` forever. No lifecycle transition deletes it. Any replay under `v` gets `409` "Tap already claimed". |
| **(e) `REPLAY_ENFORCE` on vs off** | **Off (default):** step 1 (`/`) and operator taps (`validateCardTap`) log counter replays for the active version and continue; callbacks still enforce first-callback-wins via `tap_claims(v, c)` (`409`). **On:** step 1 and operator taps reject `counter <= version_counters[v]` with `409`, scoped to the authenticating version `v` (so a re-programmed v2 card restarting at counter 1 is NOT rejected by v1's high-water mark, while a same-version v1 replay IS rejected with `409`). |
| **(f) Card on its first key version (issue #53)** (provisioned v1 card with zero balance gets callback refused `402` for insufficient balance, then operator tops up with same tap — first activation — then callback is replayed) | The `402` callback wrote `tap_claims(1, c)` (`'failed'`). First activation deletes nothing. Replaying the callback checks `tap_claims(1, c)` → refused `409` "Tap already claimed", balance untouched. |
