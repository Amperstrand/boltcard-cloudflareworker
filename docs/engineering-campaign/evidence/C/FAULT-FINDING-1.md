# FAULT-FINDING-1 - A failed DO config read silently turns a card into a fakewallet card

- **Status:** open (verified by run, unit C3)
- **Severity:** High - wrong financial state on a healthy ledger
- **Repro:** `npx vitest run --config tests/fault/vitest.fault.config.js -t "fault-1-a"` (and `-t "fault-1-b"`)
- **Strict:** `FAULT_STRICT=1` with the same command fails while the issue is open
- **Scenarios:** `fault-1-a` (seed 4101), `fault-1-b` (seed 4102) - `tests/fault/fault-1-config-read-failover.fault.ts`

## Fault injected

DO `/get-config` is unavailable (`doCtrl` rule `unavailable`) while the operator
handler runs. Nothing else fails; the DO recovers before the end of the scenario.

## Expected (registered before the run)

A Cashu card has no DO ledger (the Cashu mint is the ledger; top-up is rejected
with 400). A CLN REST card settles at the CLN node, not from a DO balance. While
the config read fails both operations must **fail closed** (5xx), touch no DO
balance, contact no external service, and consume no tap.

## Actual (pinned by the default run)

| Scenario | Operation | Result while `/get-config` is down |
|---|---|---|
| `fault-1-a` | operator top-up 1000 on a Cashu card | **200**, DO balance **1000**, one `+1000` transaction, 0 Cashu backend calls |
| `fault-1-b` | LNURL callback on a CLN REST card | **402** `{"status":"ERROR","reason":"Insufficient balance"}`, 0 CLN REST calls, tap durably `failed`, retry **409** |

Control in the same scenarios: with the DO healthy, the identical top-up is
refused with 400, and after recovery it is refused with 400 again.

## Root cause

`getUidConfig()` (`getUidConfig.ts`) swallows the `/get-config` failure and falls
back to deterministic keys with the default payment method. The handler then
proceeds as if the card were a fakewallet card:

- the `withCardTap()` rejection of Cashu cards never triggers, so an operator
  top-up credits a DO balance that the Cashu wallet can never spend;
- the LNURL callback takes the fakewallet path, answers from a DO balance of 0,
  never contacts CLN REST, and - because the claim commits before the balance
  check - burns the tap (`failed`), so the wallet's retry gets 409.

## Why it matters

A transient DO error changes *which payment backend settles a card*. In
`fault-1-a` the operator is told the top-up succeeded and the money is parked
where it cannot be spent. In `fault-1-b` a cardholder with funds at the node is
refused and then locked out of that tap.

## Suggested direction for unit C2 (not applied here)

Fail closed when the config read throws: return 5xx for any operation that
needs the payment method, and keep the deterministic-key fallback only for the
case "no DO row exists" (a non-throwing result), not for "the DO errored".

## Verified / not verified

- Verified: in-process workerd run (twice, deterministic) and by code reading.
- Not verified: against the deployed Worker; behaviour when `/get-config` is
  merely slow rather than failing.
