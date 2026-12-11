# FAULT-FINDING-2 - After an ambiguous 500, retrying the same operator request applies it twice

- **Status:** fixed in `0bbc4a5` (unit C3c, verified by run: default mode asserts the fixed behaviour — the retry is answered with the original result, the card is credited/debited once)
- **Severity:** High - double credit / double debit on the card ledger
- **Repro:** `npx vitest run --config tests/fault/vitest.fault.config.js -t "fault-2-a"` (and `-t "fault-2-b"`) — passes in default mode
- **Strict:** `FAULT_STRICT=1` with the same command passes
- **Scenarios:** `fault-2-a` (seed 4201), `fault-2-b` (seed 4202) - `tests/fault/fault-2-ambiguous-retry.fault.ts`

## Fault injected

DO `/credit` (or `/debit`) **commits** and its response is dropped
(`doCtrl` rule `dropResponse`). The handler sees a rejected RPC.

## Expected (registered before the run)

The operator's retry of the identical request must leave the card credited /
debited exactly once: balance 1000 with one `+1000` row (top-up), balance 1600
with one `-400` row (POS charge from 2000).

## Actual (pinned by the default run)

| Scenario | First request | Durable state after it | Identical retry | Final state |
|---|---|---|---|---|
| `fault-2-a` top-up 1000 | **500** | balance 1000 | **200** | balance **2000**, rows `[1000, 1000]` |
| `fault-2-b` POS charge 400 | **500** | balance 1600 | **200** | balance **1200**, rows `[2000, -400, -400]` |

The ledger stays internally whole (`assertLedgerWhole` passes in both cases):
this is not a torn write, it is two complete, correct-looking entries for one
operator intention.

## Root cause

Three documented behaviours combine:

1. the DO mutation commits before the response is produced, so a lost response
   leaves the caller unable to tell "applied" from "not applied" - both are a
   500 from the handler's catch;
2. the same tap is accepted again on retry: the counter was advanced, but
   replay enforcement is intentionally disabled by default (AGENTS.md,
   "Replay enforcement is intentionally DISABLED"), precisely so that an
   operator can repeat a tap;
3. `/credit` and `/debit` carry no request id, so the DO cannot recognise the
   retry as the same operation.

## Mitigation that already exists (verified, `F-MIT-01`, seed 6301)

With `REPLAY_ENFORCE=1` the retry of the identical tap is refused with 409 and
the balance stays at the committed value (1000 after a dropped `/credit`
response, 600 after a dropped `/debit` response). The flag is default-off, so
production keeps this finding.

## Why it matters

The most natural operator reaction to a 500 - "try again" - is exactly what
double-applies the operation. The POS case debits the cardholder twice for one
sale.

## Suggested direction for unit C2 (not applied here)

Give operator mutations an idempotency key (stored in the DO with the
transaction) or return a distinguishable status for "committed, response
unknown". Enabling `REPLAY_ENFORCE` is an owner decision that also changes the
operator retry ergonomics the flag was designed to protect.

## Verified / not verified

- Verified: in-process workerd run (twice, deterministic) and by code reading.
- Not verified: against the deployed Worker; the same ambiguity through a real
  network (client-side timeout instead of an injected dropped response) - the
  handler-visible outcome is the same rejected RPC.
