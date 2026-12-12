# FAULT-FINDING-1 - A failed DO config read silently turns a card into a fakewallet card

- **Status:** fixed in `95d3cfd` (unit C3b; red test flipped in `7338c14`)
- **Severity:** High - wrong financial state on a healthy ledger
- **Repro:** `npx vitest run --config tests/fault/vitest.fault.config.js -t "fault-1"`
- **Scenarios:** `fault-1-a` (seed 4101), `fault-1-b` (seed 4102), `fault-1-c` (seed 4103) - `tests/fault/fault-1-config-read-failover.fault.ts`

## Fault injected

DO `/get-config` is unavailable (`doCtrl` rule `unavailable`) while the operator
handler runs. Nothing else fails; the DO recovers before the end of the scenario.

## Expected (registered before the run)

A Cashu card has no DO ledger (the Cashu mint is the ledger; top-up is rejected
with 400). A CLN REST card settles at the CLN node, not from a DO balance. While
the config read fails both operations must **fail closed** (5xx), touch no DO
balance, contact no external service, and consume no tap.

## Actual before the fix (pinned by the default run until unit C3b)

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

## Fix applied (unit C3b, commit `95d3cfd`; unit C3d follow-ups `5af59ef`, `cf19f70`, `ddf289f`)

1. `getUidConfig()` (`getUidConfig.ts`) now reads `/get-config` via `doStrictGet()` (`card/doFacade.ts`, extracted in `ddf289f`) instead of `getCardConfig()`/`doSafeGet()` (which collapsed non-OK HTTP responses to `null`).
   - Legitimate non-throwing misses — no `CARD_REPLAY` binding, HTTP `404` (legacy DO), or HTTP `200` with `null` (no `card_config` row) — keep the deterministic-key fallback unchanged.
   - Any DO error — thrown RPC (`unavailable`, `dropResponse`), non-404 HTTP error (e.g. HTTP `500`), or unreadable JSON — logs and rethrows.
2. `validateCardTap()` (`utils/validateCardTap.ts`) catches `getUidConfig()` errors and returns `{ ok: false, status: 503, error: "Card configuration unavailable" }` before the main CMAC check and counter advancement (for `keys_delivered` cards a deterministic-key CMAC check at `utils/validateCardTap.ts:66-72` precedes the config read; see residual note below).
3. Every caller of `getUidConfig()` now fails closed on a DO config error (no caller still substitutes the deterministic fallback):

| Call site | Used by | Result while `/get-config` errors |
|---|---|---|
| `utils/validateCardTap.ts` | `withCardTap()` (POS charge, top-up, refund), `voidHandler`, `balanceCheckHandler` | `503 Card configuration unavailable`, before main CMAC check and counter advance |
| `utils/cardAuth.ts` `resolveCardIdentity()` | `lnurlHandler` (LNURL callback settlement), `lnurlPayHandler`, `twoFactorHandler`, `credentialHandler`, `identityHandler`, `nostrPairingHandler`, `cardDashboardHandler` | `503 Card configuration unavailable` (updated from 500 in `5af59ef`) |
| `handlers/lnurlwHandler.ts` `handleLnurlw()` | step-1 tap | `503 Card configuration unavailable`, before `routeByPaymentMethod()` (updated from 500 in `5af59ef`) |
| `handlers/fetchBoltCardKeys.ts:195` | wipe-key retrieval | `500 Internal error`; no wipe keys issued and no wipe requested (pre-existing catch; unit-tested in `cf19f70`) |
| `handlers/loginHandler.ts:98`, `:186` | NFC and UID-only login | `500 Internal error` (pre-existing catch; unit-tested in `cf19f70`) |
| `handlers/identifyCardHandler.ts:59` | identify-card diagnostic | already caught; the deterministic scan continues and its result is returned (pre-existing, diagnostic only) |

Behaviour change to note for review: before the fix a DO config error during
wipe-key retrieval or NFC login silently used the deterministic fallback. Those
paths now answer 5xx as well.

## Before / after evidence

Raw logs in `/root/handoffs/boltcard-campaign-2026-12/evidence/C/`:
- Before (`7338c14`, red): `c3b-finding1-red.log`
- After (`95d3cfd`, green): `c3b-finding1-green.log`

| Scenario | Operation & fault | Before (`7338c14`) | After (`95d3cfd`) |
|---|---|---|---|
| `fault-1-a` | Cashu top-up 1000, `/get-config` `unavailable` | **200**, DO balance `1000`, 1 txn (FAIL) | **503**, DO balance `0`, 0 txns, counter unchanged; post-recovery **400** (PASS) |
| `fault-1-b` | CLN REST LNURL callback, `/get-config` `unavailable` | **402** fakewallet, tap burned `failed`, retry **409** (FAIL) | **500**, 0 CLN calls, no tap row created; post-recovery retry **200**, 1 CLN settlement (PASS) |
| `fault-1-c` | CLN REST step-1 tap + top-up, `/get-config` HTTP `500` | **200** fakewallet withdrawRequest, counter advanced (FAIL) | **500** step-1 + **503** top-up, `lastCounter` stays `1`, balance `0` (PASS) |

## Verified / not verified

- Verified: in-process workerd fault suite (`fault-1-a`, `fault-1-b`, `fault-1-c`, default and `FAULT_STRICT=1`) and unit tests (`tests/getUidConfig.test.ts`, `tests/validateCardTap.test.ts`, `tests/lnurlwHandler.test.ts`, `tests/configFailClosed.test.ts`).
- Unit C3d `HEAD=`-stamped logs in `/root/handoffs/boltcard-campaign-2026-12/evidence/C/`: `c3d-low2-red.log`, `c3d-low2-green.log`, `c3d-low4-green.log`, `c3d-info1-before.log`, `c3d-info1-after.log`.
- Residual ordering, outside this unit's ownership:
  - On step 1, `handleLnurlw()` calls `resolveCardVersion()` (`handlers/lnurlwHandler.ts:110-146`) before the config read. For a `keys_delivered`, `pending`, `new` or `legacy` card that call can already have activated the card or persisted a discovered K2 when the config read then fails. The tap still answers 503 with no counter advance and no tap row, but that lifecycle write is not rolled back. `fault-1-c` covers an `active` card only.
  - In `utils/validateCardTap.ts`, for `keys_delivered` cards a deterministic-key CMAC check (`:66-72`), `activateCard` (`:78`, `:94`) and `setCardK2` (`:81`) run before the config read at `:114`, so on a config failure the card is already active (harmless: activation is CMAC-gated and is what a successful tap would do).
- Not covered by a fault scenario: the `fetchBoltCardKeys` reset flow, both login paths (now covered by unit tests in `tests/configFailClosed.test.ts`), and the six `resolveCardIdentity()` callers other than `lnurlHandler` (`lnurlHandler` is driven by `fault-1-b` and `resolveCardIdentity` 503 is unit-tested in `tests/configFailClosed.test.ts`).
- Not verified: against the deployed Worker; behaviour when `/get-config` is
  merely slow rather than failing.
- Left as is (not payment routing): `getCardConfig()` in `card/config.ts` still returns `null` on a DO error. It feeds `getCardProgrammingEndpoint()` (`handlers/loginActions.ts:21`) and the `paymentMethod` label of `/card/info` (`handlers/cardDashboardHandler.ts:110`) - display only.
