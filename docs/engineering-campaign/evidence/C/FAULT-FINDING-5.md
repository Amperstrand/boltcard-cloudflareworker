# FAULT-FINDING-5 - Every healthy Cashu card tap returns 500 and never reaches the Cashu backend

- **Status:** fixed in `c10425b` (unit C3b; red tests in `f59dd7c`)
- **Severity:** High - the Cashu payment method does not work at the tap entry point
- **Repro:** `npx vitest run --config tests/fault/vitest.fault.config.js -t "fault-5"`
- **Regression test:** `npx vitest run --config vitest.integration.config.js tests/integration/cashuRouting.test.ts`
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

## Fix applied (unit C3b, commit `c10425b`)

`handleLnurlw()` (`handlers/lnurlwHandler.ts:326`) now passes
`cmacResult.proxyRelayMode!` and `cmacResult.cashuRelayMode!` as two separate
arguments to `routeByPaymentMethod()` (`handlers/lnurlwHandler.ts:187-204`).
`if (proxyRelayMode)` serves `payment_method === "proxy"` cards via
`config.proxy!.baseurl` byte-for-byte identically; `if (cashuRelayMode)` serves
`payment_method === "cashu"` cards via `config.cashu!.backend_url` (even if a
stale `proxy` key is also present in `card_config`).

## Test gap that let the defect through

Before unit C3, there were **zero** tests anywhere in `tests/` (unit, DO, or
integration) exercising `payment_method: "cashu"` on `GET /?p=...&c=...`
(`tests/lnurlwHandler.test.ts` tested `fakewallet`, `clnrest`, `lnurlpay`, and
`proxy`, but had no Cashu test case at all; `tests/integration/` had no Cashu
suite). The regression suite `tests/integration/cashuRouting.test.ts` now
drives the full Worker pipeline (real `index.ts` router -> `handleLnurlw` ->
real SQLite DO -> fake upstream) for Cashu cards (with K2, without stored K2,
and with a stale `proxy` key) alongside a `proxy` card control.

## Before / after evidence

Raw logs in `/root/handoffs/boltcard-campaign-2026-12/evidence/C/`:
- Before (`f59dd7c`, red): `c3b-finding5-fault-red.log`, `c3b-finding5-integration-red.log`
- After (`c10425b`, green): `c3b-finding5-fault-green.log`, `c3b-finding5-integration-green.log`

| Test | Before (`f59dd7c`) | After (`c10425b`) |
|---|---|---|
| `fault-5` (`tests/fault/fault-5-cashu-tap-crash.fault.ts`) | **500** (`Cannot read properties of undefined (reading 'baseurl')`), 0 Cashu calls (FAIL) | **200** `withdrawRequest`, 1 Cashu call, DO balance `0` / `0` txns (PASS) |
| `cashuRouting.test.ts` healthy Cashu tap | **500** (FAIL) | **200**, proxied to `cashu.backend_url` with `p`, `c`, `X-BoltCard-*` headers (PASS) |
| `cashuRouting.test.ts` Cashu without stored K2 | **500** (FAIL) | **200**, proxied to `cashu.backend_url` (PASS) |
| `cashuRouting.test.ts` Cashu with stale `proxy` key | **200** misrouted to `proxy.example.com` (FAIL) | **200**, routed to `cashu.example.com` (PASS) |
| `cashuRouting.test.ts` `proxy` card control | **200** to `proxy.example.com` (PASS) | **200** to `proxy.example.com` (PASS) |

## Verified / not verified

- Verified: in-process workerd fault suite (`fault-5`, default and `FAULT_STRICT=1`) and full-pipeline integration suite (`tests/integration/cashuRouting.test.ts`, 4/4 pass).
- Not verified: against the deployed Worker or a live lnforward Cashu backend.
