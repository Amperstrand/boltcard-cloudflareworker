# FINDING-3: `handleTerminate` deletes tap claims and replay state, allowing settled withdrawals to settle again

- **Status**: `fixed in b892b58` (red-first test in `e3c2f3a`, integration regressions in `f99f413`)
- **Severity**: Critical — bulk-terminating cards at the end of an event re-opens every previously settled withdrawal for replay while balance remains

## What Happens

On a funded card (balance `1000`):
1. Tap `#7` settles a `100` withdrawal via callback: HTTP `200`, balance `900`.
2. Replaying the exact same callback while active: HTTP `409` ("Tap already claimed"), balance `900`.
3. Operator terminates the card (`POST /operator/cards/batch` with `action: "terminate"`).
4. Replaying the exact same recorded callback again:
   - **Observed**: HTTP `200`, balance debited a second time to `800`.
   - **Documented**: HTTP `409` (or refused with `403` by lifecycle gate, and even if the card were ever usable with the same keys, the tap remains claimed), balance stays `900`.
5. Once the card is re-provisioned with new keys, the recorded callback fails CMAC with HTTP `403`.

## Where

- `durableObjects/cardReplay/cardStateHandlers.ts:125-126` — `handleTerminate` executes:
  ```sql
  DELETE FROM taps;
  DELETE FROM replay_state WHERE singleton = 1;
  ```
- Compounded by `FINDING-2` (`handlers/lnurlHandler.ts` lacks a lifecycle gate on the callback).

## Why It Matters (Event Scenario)

At the end of an event, an operator runs a bulk "terminate all cards" action. Because `handleTerminate` wipes the `taps` claim table and `replay_state`, every previously settled withdrawal callback URL recorded by any terminal, proxy, or attacker can be replayed against the card and will debit the remaining balance a second time.

## Documented Rule

`AGENTS.md` ("Witnessed semantics (2026-08-25)"): a settled tap stays claimed forever; replaying a claimed callback must be refused (`409`) and debit nothing. Terminating a card must never erase tap claims or replay state.

## Reproduction & Verification

```bash
LEDGER_STRICT=1 bash tests/ledger/run-ledger-model.sh -t "FINDING-3"
```

- **Before (`e3c2f3a`)**: FAILED — `handleTerminate` deleted `taps` and `replay_state` (`tapClaimPreserved: false`, `replayCounterPreserved: false`). Prior to `4307c05`, replaying the recorded callback on the terminated card settled a second time (`200`, balance `800`).
- **After (`b892b58`)**: PASSED — `handleTerminate` preserves `taps` and `replay_state` (`tapClaimPreserved: true`, `replayCounterPreserved: true`), replay after terminate is refused (`403`), balance stays `900`. `handleReset` (explicit reset) and `handleDeliverKeys` (reprovision version advance) are preserved. Also verified by `tests/integration/withdrawal-lifecycle.test.ts`.
