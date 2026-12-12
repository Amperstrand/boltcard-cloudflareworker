# FAULT-FINDING-3 - A payment that settled at the node is recorded as `failed`, identical to one that was never sent

- **Status:** fixed in `2e98fc2` (unit C3c, verified by run: default mode asserts the fixed behaviour — the tap is recorded `unknown` with `transmitted = 1`; model and its limits in [PAYMENT-INTENTS.md](PAYMENT-INTENTS.md) §2 and §5)
- **Severity:** High - external money moved, durable record says it did not
- **Repro:** `npx vitest run --config tests/fault/vitest.fault.config.js -t "fault-3-a"` (also `fault-3-b`, `fault-3-c`) — passes in default mode
- **Strict:** `FAULT_STRICT=1` with the same command passes
- **Scenarios:** `fault-3-a` (4301), `fault-3-b` (4302), `fault-3-c` (4303) - `tests/fault/fault-3-external-outcome-unknown.fault.ts`

## Fault injected (CLN REST adapter, fake external service)

| Scenario | What the node did | What the Worker observed |
|---|---|---|
| `fault-3-a` | settled the invoice | the response was lost in transit |
| `fault-3-b` | settled the invoice | HTTP 201 with a body that is not JSON |
| `fault-3-c` | accepted, payment still pending | HTTP 201, `status=pending` |

## Expected (registered before the run)

A payment that settled at the node must not be durably recorded with the same
terminal status as a payment that was never transmitted. External settlements:
exactly 1.

## Actual (pinned by the default run)

| Scenario | Wallet reply | Tap status (durable) | Externally settled | Retry |
|---|---|---|---|---|
| `fault-3-a` response lost | **500** `{"status":"ERROR","reason":"Payment request failed"}` | **`failed`** | **1** | 409 |
| control: request never transmitted | 500, byte-identical body | `failed` | 0 | - |
| `fault-3-b` 201 + garbage body | 500 `{"status":"ERROR","reason":"Payment request failed"}` | **`failed`** | **1** | - |
| `fault-3-c` 201 pending | 202 `{"status":"ERROR","reason":"Payment not completed"}` | **`failed`** | 0 | 409 |

## Root cause

`handlers/lnurlHandler.ts` (CLN REST branch, pay call around lines 128-201)
maps every non-success outcome - transport failure, unparsable success body,
and pending status - onto the same terminal tap status `failed`. The transport
failure path cannot distinguish "request never left" from "response never came
back", because no transmission signal is recorded, and there is no later
reconciliation step (no lookup of the payment at the node).

## Why it matters

- In `fault-3-a`/`fault-3-b` the node paid 1000 msat and the Worker's only
  durable record says the payment failed. The retry is blocked (409), so the
  system cannot pay twice - but it also cannot recover on its own, and nothing
  in the data distinguishes these rows from rows where nothing was ever paid.
- Reconciliation would have to treat **every** `failed` tap as "possibly paid".
- `fault-3-c` is a race rather than a certainty: a pending payment may still
  settle, yet the tap is already terminal.

## Suggested direction for unit C2 (not applied here)

Model the five outcomes separately (see FAULT-MATRIX.md, section 2): record
`transmitted` separately from `settled`, use a non-terminal status for
"accepted, outcome unknown", and reconcile those taps against the node before
the claim is final.

## Verified / not verified

- Verified: in-process workerd run (twice, deterministic) with a fake CLN REST
  service; code reading of the handler.
- Not verified: against a real CLN node - in particular whether real CLN can
  return a non-JSON 201 body or a `pending` status for `/v1/pay`, and whether a
  real node deduplicates a repeated `pay` for the same bolt11 (the fake does).
