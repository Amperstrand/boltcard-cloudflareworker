# FAULT-FINDING-5 - Every healthy Cashu card tap returns 500 and never reaches the Cashu backend

- **Status:** open (verified by run, unit C3)
- **Severity:** High - the Cashu payment method does not work at the tap entry point
- **Repro:** `npx vitest run --config tests/fault/vitest.fault.config.js -t "fault-5"`
- **Strict:** `FAULT_STRICT=1` with the same command fails while the issue is open
- **Scenario:** `fault-5` (seed 4501) - `tests/fault/fault-5-cashu-tap-crash.fault.ts`

## Fault injected

**None.** This scenario runs with every dependency healthy: DO, KV and the
fake Cashu backend all answer normally. The defect is in the request path
itself.

## Expected (registered before the run)

A healthy Cashu card tap (`GET /?p=...&c=...`) proxies to
`config.cashu.backend_url`, returns 200 with a `withdrawRequest`, makes exactly
1 call to the Cashu backend, and leaves the DO balance at 0 with 0 DO
transactions.

## Actual (pinned by the default run)

| Quantity | Observed |
|---|---|
| HTTP status | **500** |
| Cashu backend calls | **0** |
| DO balance / transactions | 0 / 0 |
| DO `replay_state.last_counter` | **2** (counter advanced although nothing was served) |

## Root cause

`handlers/lnurlwHandler.ts:326` passes

`cmacResult.proxyRelayMode! || cmacResult.cashuRelayMode!`

as the single `proxyRelayMode` argument to `routeByPaymentMethod()`. Inside
(lines 187-204) the `if (proxyRelayMode)` branch runs first and dereferences
`config.proxy!.baseurl`, which is undefined for a Cashu card
(`Cannot read properties of undefined (reading 'baseurl')`). The Cashu branch
at line 197 is therefore unreachable for a card configured with
`payment_method: "cashu"` and no `proxy` key.

## Why it matters

- The documented Cashu flow (AGENTS.md, "Cashu Payment Method") cannot start:
  the wallet never receives a `withdrawRequest`.
- The failure is silent to the operator: nothing external is called, and the
  only durable trace is a counter that advanced.
- The neighbouring Cashu surface (`/api/balance-check`) works - see `F-EXT-08`
  - which makes the breakage easy to miss when only the balance check is
  exercised.

## Suggested direction for unit C2 (not applied here)

Route on the payment method (or pass the two relay flags separately) and
select `config.cashu` on the Cashu branch. The observed pin in `fault-5` will
fail as soon as the behaviour changes in any way, so the fix will surface here.

## Verified / not verified

- Verified: in-process workerd run (twice, deterministic) and by code reading.
- Not verified: against the deployed Worker; whether any production Cashu card
  configuration also carries a `proxy` key (which would take the proxy branch
  instead and is a different defect).
