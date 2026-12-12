# FAULT-FINDING-5 - Every healthy Cashu card tap returns 500 and never reaches the Cashu backend

- **Status:** fixed in `c10425b` (unit C3b; red tests in `f59dd7c`; regression test moved onto the shared integration helper in `cea97e2`)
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

## Actual before the fix (pinned by the default run until unit C3b)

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

Before unit C3, **no** test anywhere in `tests/` exercised
`payment_method: "cashu"` on the step-1 tap (`GET /?p=...&c=...`) and expected
it to work:

- `tests/lnurlwHandler.test.ts` covered `fakewallet`, `clnrest`, `lnurlpay`
  and `proxy` only - no Cashu case at all.
- `tests/integration/` had no Cashu suite.
- The one other Cashu scenario, `F-EXT-08`
  (`tests/fault/external-faults.fault.ts`), covers `/api/balance-check`,
  which reads `config.cashu.backend_url` directly and never enters
  `routeByPaymentMethod()`.
- `fault-5` did reach the broken route, but default mode pinned the failure as
  a known finding, so the suite stayed green.

So the unit tier passed while the route was broken, and the only test that
touched the route was registered as "expected to fail".

The regression suite `tests/integration/cashuRouting.test.ts` (added in
`f59dd7c`, moved onto the shared `apiFetch` helper in `cea97e2`) now drives the
full Worker pipeline (`exports.default.fetch` -> real router -> `handleLnurlw`
-> real SQLite DO -> fake upstream) for Cashu cards (with K2, without stored
K2, and with a stale `proxy` key) alongside a `proxy` card control.

## Before / after evidence

Raw logs in `/root/handoffs/boltcard-campaign-2026-12/evidence/C/`:
- Before (handler at `f59dd7c`, red): `c3b-finding5-fault-red.log`, `c3b-finding5-integration-red.log`
- After (handler at `c10425b`, green): `c3b-finding5-fault-green.log`, `c3b-finding5-integration-green.log`

The two integration logs were produced with the final revision of
`tests/integration/cashuRouting.test.ts` (`cea97e2`): red with the pre-fix
handler checked out over the fix (3 failed, 1 passed), then green with the fix
restored (4 passed).

| Test | Before (`f59dd7c`) | After (`c10425b`) |
|---|---|---|
| `fault-5` (`tests/fault/fault-5-cashu-tap-crash.fault.ts`) | **500** (`Cannot read properties of undefined (reading 'baseurl')`), 0 Cashu calls (FAIL) | **200** `withdrawRequest`, 1 Cashu call, DO balance `0` / `0` txns (PASS) |
| `cashuRouting.test.ts` healthy Cashu tap | **500** (FAIL) | **200**, proxied to `cashu.backend_url` with `p`, `c`, `X-BoltCard-*` headers (PASS) |
| `cashuRouting.test.ts` Cashu without stored K2 | **500** (FAIL) | **200**, proxied to `cashu.backend_url` (PASS) |
| `cashuRouting.test.ts` Cashu with stale `proxy` key | **200** misrouted to `proxy.example.com` (FAIL) | **200**, routed to `cashu.example.com` (PASS) |
| `cashuRouting.test.ts` `proxy` card control | **200** to `proxy.example.com` (PASS) | **200** to `proxy.example.com` (PASS) |

## Verified / not verified

- Verified: in-process workerd fault suite (`fault-5`, default and `FAULT_STRICT=1`), full-pipeline integration suite (`tests/integration/cashuRouting.test.ts`, 4/4 pass), and unit test (`tests/lnurlwHandler.test.ts` Cashu case added in unit C3d `f6e3dd6`).
- Unit C3d (`f6e3dd6`): added a Cashu unit test to `tests/lnurlwHandler.test.ts` (asserting relay to `cashu.backend_url`, counter advance to 2, and tap-row write) and `expect(snap.lastCounter).toBe(2)` to `tests/fault/fault-5-cashu-tap-crash.fault.ts`. Defect-injection teeth check (`c3d-low3-teeth-red.log`, `HEAD=5af59ef` with `checkReplayAndRecordTap` temporarily removed in the Cashu branch) confirmed both tests fail; green log: `c3d-low3-green.log`.
- Not verified: against the deployed Worker or a live lnforward Cashu backend.
- Unchanged and not covered by a scenario (code reading only): a Cashu card
  with no `cashu.backend_url` is refused before any counter advance - 400
  `Unsupported payment method: cashu` when it has a K2, 500 `K2 key not
  available for local CMAC validation` when it has none.
