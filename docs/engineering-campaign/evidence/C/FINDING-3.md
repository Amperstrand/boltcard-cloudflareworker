# FINDING-3: `handleTerminate` deletes tap claims and replay state, allowing settled withdrawals to settle again

- **Status**: `fixed in b892b58` (red-first test in `e3c2f3a`, integration regressions in `f99f413`); the same-keys re-provisioning case is pinned since `cf1d018` (C2 review MEDIUM-1)
- **Severity**: Critical — bulk-terminating cards at the end of an event re-opens every previously settled withdrawal for replay while balance remains

## What Happens

On a funded card (balance `1000`):
1. Tap `#7` settles a `100` withdrawal via callback: HTTP `200`, balance `900`.
2. Replaying the exact same callback while active: HTTP `409` ("Tap already claimed"), balance `900`.
3. Operator terminates the card (`POST /operator/cards/batch` with `action: "terminate"`).
4. Replaying the exact same recorded callback again:
   - **Observed (before the fix)**: HTTP `200`, balance debited a second time to `800`.
   - **Documented**: HTTP `409` (or refused with `403` by lifecycle gate, and even if the card were ever usable with the same keys, the tap remains claimed), balance stays `900`.
5. Once the card is re-provisioned with new keys, the recorded callback fails CMAC with HTTP `403`.

## Where

- `durableObjects/cardReplay/cardStateHandlers.ts` (`handleTerminate`, before the fix) executed:
  ```sql
  DELETE FROM taps;
  DELETE FROM replay_state WHERE singleton = 1;
  ```
- Compounded by `FINDING-2` (`handlers/lnurlHandler.ts` lacked a lifecycle gate on the callback).
- A second, independent path with the same effect was found by the review of C2 and is `FINDING-9` (the operator activation form).

## Why It Matters (Event Scenario)

At the end of an event, an operator runs a bulk "terminate all cards" action. Because `handleTerminate` wiped the `taps` claim table and `replay_state`, every previously settled withdrawal callback URL recorded by any terminal, proxy, or attacker can be replayed against the card and will debit the remaining balance a second time.

## Documented Rule

Written (quoted):

> `AGENTS.md`, "Witnessed semantics (2026-08-25, production, percard-burned card)": "Callback claim is **first-callback-wins even when the first attempt fails** — a replay after an "Insufficient balance" rejection still gets `"Tap already claimed"`. The bolt11 claim commits before balance checks; double-spend via replay is impossible."

Derived by unit C2 (a decision, not a quotation): a settled tap stays claimed, so terminating a card must not erase its tap claims or its replay state. `docs/card-lifecycle-design.md` recommends the opposite in its Q4 ("Yes, keep this. On termination, reset counter and taps. Fresh start on re-activation."); the C2 fix keeps the claims instead, on the strength of the quoted `AGENTS.md` sentence. The replacement text for Q4 is proposed in `DOC-PROPOSALS.md` for the owner.

## Update (C2c, MEDIUM-1): the same keys after re-provisioning

The C2 regression replayed the recorded callback while the card was still terminated, where a `403` would also have appeared with the claims deleted. Two integration tests now run to the point where only the preserved claims stop the replay (`cf1d018`, both pass on the code of the day):

- batch terminate → batch reprovision → step 1 with the original keys. The card was not physically re-programmed, so version detection matches version 1 again and the card is active with its original keys: `200`, `activeVersion 1`. The recorded callback → `409`, balance `900`.
- the same through `POST /api/card/reactivate`.

Why this is the side to keep: the card's keys did not change, so every recorded callback of that card is still valid for it. The claims are the only thing that refuses them.

When the card **is** re-programmed, the claims of its previous keys must not block it: that is C2 review MEDIUM-2, fixed in `9da9d23` and written up in `CLAIMS-LIFECYCLE.md`.

## Reproduction & Verification

```bash
LEDGER_STRICT=1 bash tests/ledger/run-ledger-model.sh -t "FINDING-3"
```

- **Before (`e3c2f3a`)**: FAILED — `handleTerminate` deleted `taps` and `replay_state` (`tapClaimPreserved: false`, `replayCounterPreserved: false`). Prior to `4307c05`, replaying the recorded callback on the terminated card settled a second time (`200`, balance `800`).
- **After (`b892b58`)**: PASSED — `handleTerminate` preserves `taps` and `replay_state` (`tapClaimPreserved: true`, `replayCounterPreserved: true`), replay after terminate is refused (`403`), balance stays `900`. `handleReset` (explicit reset) and `handleDeliverKeys` (reprovision version advance) are preserved. Also verified by `tests/integration/withdrawal-lifecycle.test.ts`.
- **After `cf1d018`**: the same-keys re-provisioning tests pass in `tests/integration/withdrawal-lifecycle.test.ts` ("re-provisioning without re-programming the card").
