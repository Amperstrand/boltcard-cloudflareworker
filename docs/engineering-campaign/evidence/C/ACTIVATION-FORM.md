# The operator activation form and the claims of a card's previous keys (C2d)

Unit C2d "activation-form", lane C, branch `campaign/C2d-activation-form`, base `28410f8`. Scope: C2R-4 (the form undid a key rotation), the activation page's success message, and the three follow-ups the C2 review of C2c listed on the claim rule (`reviews/C2c.verdict.md`: one MEDIUM, one LOW, residual 1 of `CLAIMS-LIFECYCLE.md`).

Every fix went red first: the failing test is its own commit, with the failing output in its message and a log under `/root/handoffs/boltcard-campaign-2026-12/evidence/C/`.

## 1. C2R-4 — the form replaced a card's keys and payment method

**Defect.** `POST /experimental/activate/form` (and `/activate/form`) always wrote the version-1 deterministic keys and replaced the whole config row with them and `payment_method: "fakewallet"`. For a card that had been re-keyed, one operator submission made its old keys valid again; for a POS, Cashu or CLN REST card it re-routed the payment method. It also blanked fields the operator never touched (`pull_payment_id`, `card_type`).

**Fix (`4783a3b`, red first `c9de83c`).** `handlers/activateCardHandler.ts`:

- `409`, writing nothing, when the submission would change the card: `latest_issued_version` or `active_version` above 1; a stored `K2` that is not the version-1 issuer key (compared without regard to letter case); a stored `payment_method` that is not `fakewallet`. The reason is a static string; the page shows it.
- When it is allowed: merge — write `K2` and `payment_method`, keep the rest of the row, keep a stored `K2` byte for byte.
- A card state or config read that fails answers `500` and writes nothing. (`getCardConfig` cannot tell a missing row from a failed read, so the handler reads `/get-config` itself.)

**Decision.** Adopted: refuse-when-changing, merge-when-allowed. Rejected: writing the current version's keys (the card may not hold them; the wrong key for a per-card or other-issuer card) and a state allow-list (it would refuse the idempotent re-submission FINDING-9 pins with `201`, and the state does not say which keys the card holds). The record the C2c review asked for is `DOC-PROPOSALS.md` section 8.

**Tests.** `tests/integration/activationForm.test.ts` (real Durable Object, 4 cases): a re-keyed card keeps its version-2 keys and the recorded version-1 callback stays `403`; a POS card is not re-routed; a version-1 fake-wallet card is registered with `201`, its `pull_payment_id` kept and its claims kept; a card without a config is registered and can be funded. Unit: `tests/activateCardHandler.test.ts` (the three refusals for every other method, the merge, fail-closed reads, nothing written on a refusal). Ledger: command `activateForm` with model rule `activationForm` (`0850009`).

## 2. The page reported a successful submit as an error

`static/js/activate.js` checked `json.status === "OK"`; the handler answers `"SUCCESS"`. Fixed in `44cffb9` (red first `5e94f4f`). `tests/activateJs.test.ts` runs the script against the real handler: success text, the `409` reason of section 1, the normalized UID that is posted, and an invalid UID that is not posted. `public/static/js/activate.js` (the copy Wrangler serves) was updated by hand in the same commit — see section 8.

## 3. The claim rule — three review follow-ups

The rule (`CLAIMS-LIFECYCLE.md`): a tap that activates a key-delivered card with its **newest** issued keys means the card was re-programmed, so the claims of its previous keys are forgotten; nothing else forgets them.

| Review item | What was wrong | Fix | Red first |
|---|---|---|---|
| MEDIUM: the programming flow clears without proof | `handlers/fetchBoltCardKeys.ts` reset replay protection when it delivered keys. A card that keeps its old keys through the flow replayed a recorded callback once it was active again: `recordedCallback: 200, balance: 800` where `409, 900` was required | `401e620` — the reset is removed; delivering keys never clears | `895427d` |
| Residual 1: activation through an operator endpoint did not clear | top-up, charge, refund and void activate a key-delivered card through `utils/validateCardTap.ts`, without the clear: a re-programmed card was blocked below its old high-water mark (`409` for a new tap) | `ec1ffe1` — both branches follow the rule | `a8d113d` |
| LOW: the comparison used a stale snapshot | the handler compared the proven version with the card state read at the start of the request and cleared in a second Durable Object request. Reproduced: a late request erased a claim made after another activation, and a settled withdrawal paid twice (`replay: 200`, balance `100000 → 80000`) | `d7278ee` — the comparison and the clear are the Durable Object's `/activate` write | `c31a3c8` |

### 3.1 Where the rule lives now (`d7278ee`)

`POST /activate` takes `proves_new_keys`. The Durable Object (`handleActivate`) forgets the claims (`taps`, `k1_challenges`, `replay_state`) only when

- the request carries that flag,
- the row is still `keys_delivered`,
- the activating version equals the row's `latest_issued_version`, and
- that version is above 1 (section 3.2),

all read in the activation itself. A late request finds the card active and clears nothing.

Step 1 and both branches of the operator tap call `activateCardProvingKeys()` (`utils/validateCardTap.ts`), the one function that stores the proven K2 and then writes the activation with the flag. Order: the K2 first, so data signed with the previous keys stops authenticating before anything is forgotten. If storing the K2 fails, the activation goes ahead without the clear.

**Deviation from the unit brief, deliberate.** The brief keyed the Durable Object's clear on the row's state and version only. That makes the batch `activate` action — which has no proof of what the card holds — clear the claims too, and it opens a double settlement: terminate, re-provision (version 2), batch `activate` (claims erased), the card was never re-written, so terminate and re-provision again (version 3), step 1 with its version-1 keys activates version 1, and the recorded version-1 withdrawal settles a second time. Reproduced on the real Worker by defect injection, not committed (`evidence/C/c2d-atomic-defect-injection.log`): `recorded: 200, balance: 800` where `409, 900` is required; the mock-vs-real conformance case "without proves_new_keys keeps them" fails at the same time. Hence the flag. `handlers/cardBatchHandler.ts` is untouched and sends none.

### 3.2 A card on its first key version keeps its claims (`700c069`)

The full integration tier caught a regression of the two fixes above: `tests/integration/claimOrder.test.ts` A (issue #53). A provisioned card with no balance gets a callback that is refused for insufficient balance but consumes the tap. The operator then tops the card up with the same tap — the card's first activation — and the clear had erased that claim: the recorded callback paid on retry (`200`, balance `9999`). Step 1 had the same hole since `9da9d23`: the claim was gone and the retry was refused for balance (`402`) instead of "Tap already claimed" (`409`).

A card whose newest issued version is 1 had no keys before it. Every claim it has was made with the keys it holds now, so none belongs to a previous key version. Condition added: `latest_issued_version > 1`. Same condition in the mock and in the ledger model (`forgetsPreviousClaims()`). Red first against the committed Worker: `evidence/C/c2d-first-version-red.log`; two new integration tests in `tests/integration/withdrawal-lifecycle.test.ts` ("a card on its first key version has no previous keys").

**Lesson.** `401e620`, `ec1ffe1` and `d7278ee` were each committed after targeted test files only. The regression was visible only in the whole integration tier. From `700c069` on every tier was run whole (section 6).

## 4. Residuals (open, written down)

Numbers are those of `CLAIMS-LIFECYCLE.md`.

2. **Batch `activate` keeps the claims, by decision.** Pinned on the real Durable Object: terminate → re-provision → batch `activate` → the recorded callback stays `409`, including after a later activation of the card's original keys. A card batch-activated without holding the new keys is refused (`403`) until it is re-programmed, or terminated and re-provisioned again. That is the cost of not clearing without proof.
5. **A planted state.** `POST /operator/cards/:uid/restore` can import `card_state` with `keys_delivered` and any `latest_issued_version`. Operator-only; the import code is unit C2b's. Not reproduced here.
6. **Outstanding k1 challenges (`K1_FRESH`, default OFF) at key delivery** are no longer erased by the programming flow. They stay single-use and expire by TTL (default 60 s), or are erased by the activation that proves the newest keys.
8. **On a key version above 1, a claim made with the newest keys before the card's first activation is erased by that activation.** The callback does not require step 1, so a re-provisioned, funded card that has not been tapped by its holder yet has this window; a wallet does step 1 first, so the claim normally follows the activation. Pre-existing for step 1 since `9da9d23`, extended to the operator taps here. Not fixed: telling such a claim from a previous-key claim needs the key version stored with the claim (`taps` is unit C3c's file). Proposed in `DOC-PROPOSALS.md` section 7(h).

Still true from C2c: the fix only matters if a re-programmed card's counter restarts below its old high-water mark — not verified on hardware.

The card dashboard's reactivate (`POST /api/card/reactivate`) delivers keys like batch `reprovision` does and is covered by the same rule; the ledger's random sequences include `reactivate` followed by taps (section 6). No dedicated integration test was added for it.

## 5. What an API client notices

- `POST /experimental/activate/form`, `/activate/form`: `409` with a static reason for a card issued keys above version 1, registered with other keys, or using another payment method (was `201`, and the card was changed). `500` when the card state or config cannot be read (a failed config read used to pass as "no config"). For an allowed card the rest of the config row is kept (it used to be blanked). The success body is unchanged.
- The activation page shows the success message after a successful submit (it showed "Error: Unknown error"), and the handler's reason after a refusal.
- An operator endpoint that is the first request to see a re-programmed card's new keys (top-up, charge, refund, void) now clears the previous keys' claims, as step 1 did. The card's tap history starts empty after that activation; the transaction journal and the balance are unchanged.
- The programming flow no longer clears claims or the counter high-water mark.
- Durable Object contract: `POST /activate` accepts `proves_new_keys` (optional; absent means "no proof"). `resetReplayProtection()` and Durable Object `/reset` were retired by unit C3e: no operation deletes a withdrawal claim or a counter mark any more (see `CLAIMS-LIFECYCLE.md`, "C3e design").

## 6. Tests

At `700c069`, every tier run whole (logs in `/root/handoffs/boltcard-campaign-2026-12/evidence/C/`):

| Tier | Command | Result | Log |
|---|---|---|---|
| Unit | `npx vitest run --maxWorkers=2` | 121 files passed, 1 failed, 1 skipped; 2747 passed, **1 failed**, 1 skipped | `c2d-tier-unit.log` |
| Durable Object | `npx vitest run --config vitest.do.config.js --maxWorkers=2` | 2 files, 257 passed | `c2d-tier-do.log` |
| Integration | `npx vitest run --config vitest.integration.config.js --maxWorkers=2` | 13 files, 143 passed, 1 skipped | `c2d-tier-integration.log` |
| Vectors | `npm run vectors:check` | 49 passed | `c2d-tier-vectors.log` |
| Ledger, default | `bash tests/ledger/run-ledger-model.sh` | 24 passed, 1 skipped | `c2d-ledger-default.log` |
| Ledger, strict | `LEDGER_STRICT=1 bash tests/ledger/run-ledger-model.sh -t FINDING` | fails exactly F1, F5, F6, F7, F8 (other units' open findings); F2, F3, F9 pass | `c2d-ledger-strict-finding.log` |

**The one unit-tier failure is a stale pin in a file this unit does not own**: `tests/e2e/virtual-card.test.ts`, "wipe resets replay state, allows re-provisioning" (line 252) asserts that the programming flow erases the counter — the behaviour section 3 removed on the review's instruction. The change it needs is in section 8. It was not applied: the file is outside the unit's ownership.

New and changed tests of this unit:

- `tests/integration/activationForm.test.ts` (new), `tests/activateCardHandler.test.ts` (+11 cases), `tests/activateJs.test.ts` (new).
- `tests/integration/withdrawal-lifecycle.test.ts`: "the programming flow delivers keys without proof of what the card holds", "activation through an operator tap", "the clear of the previous keys' claims is one Durable Object write" (real Durable Object: a late activation write, and batch `activate`), "a card on its first key version has no previous keys".
- `tests/state-machine.test.ts`: "a late activation request does not erase claims made after the activation" (step 1 and operator tap; the namespace stub stalls the first `/activate`).
- `tests/do/mockConformanceCases.ts`: seven `POST /activate proves_new_keys` cases, mock against the real Durable Object.
- `tests/ledger/`: command `activateForm`; model rules `activationForm`, `cardGate` (operator taps), `forgetsPreviousClaims`.

## 7. What an independent reviewer should look at

1. `handleActivateCardSubmit`: the three refusal conditions, the merge, and that a failed read cannot end in a write.
2. `handleActivate`: the four conditions of the clear, and that a request without the flag changes nothing it did not change before.
3. `activateCardProvingKeys`: K2 stored before the activation; no flag when that store failed.
4. The deviation in section 3.1 (the proof flag) against the unit brief, and its evidence.
5. The first-key-version condition (section 3.2) against issue #53 and the re-programmed-card case of C2c.
6. The ledger model changes: they encode the Worker's rule, so a wrong rule would be invisible to the random sequences.

## 8. Changes needed outside this unit's ownership

- **`tests/e2e/virtual-card.test.ts`** — the stale pin of section 6. A patch that passes (11 passed, run on `700c069` with the patch applied, then reverted) is `evidence/C/c2d-unowned-virtual-card-test.patch`: after `provisionCard` the counter is still 5; the card's first tap with the new keys (step 1, no forced state) activates it, clears the previous keys' claims and restarts the counter at 1.
- **`durableObjects/cardReplay/routes.ts`, `types.ts`** — type `proves_new_keys` on `ActivateReq` so the intersection type and the local `ActivateBody` can go.
- **`card/lifecycle.ts`** — a home for `activateCardProvingKeys()` (it repeats two option lines of `activateCard`); the two must change together until then.
- **`resetReplayProtection()` and Durable Object `/reset`** — retire, or keep `/reset` with a stated purpose.
- **`tests/worker.test.ts`** — a comment and a direct call that still describe the programming flow as resetting.
- **`schema.ts` / `tapHandlers.ts`** — the key version on a claim, for residual 8.
- **`docs/card-lifecycle-design.md` Q4 and `AGENTS.md`** — proposed text in `DOC-PROPOSALS.md` sections 1 and 2, brought up to date.
- **Outside the ownership list, changed by this unit:** `public/static/js/activate.js` in `44cffb9`. The unit believed that Wrangler's `[assets]` binding serves the `public/` copy. It does not: `wrangler.toml` has no `[assets]` section (removed in `4845682`), and `/static/js/activate.js` is answered by the Worker route `routes/static.ts` from `static/js/exports.ts`. The `public/` tree is stale for other files as well and nothing serves or syncs it. The edit is harmless (one line, identical to the owned copy) and stays until the owner decides whether `public/` is dead. Corrected after the independent review of C2d.
