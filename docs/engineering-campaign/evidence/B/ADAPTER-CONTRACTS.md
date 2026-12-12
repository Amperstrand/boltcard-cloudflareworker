# Payment Adapter Contracts and Local Regtest Evidence (Unit B3)

| Field | Value |
| --- | --- |
| Unit | Lane B — unit B3 (`adapter-contracts`) |
| Branch | `campaign/B3-adapter-contracts` |
| Date | 2026-12-12 |
| Code commit verified | `76b243b` (the only later commit adds this document) |
| Raw logs | `/root/handoffs/boltcard-campaign-2026-12/evidence/B/` (`unit-tier-76b243b.log`, `do-tier-76b243b.log`, `integration-tier-76b243b.log`, `fault-tier-76b243b.log`, and the controls `fault-tier-BASE-handler-6a34a05.log`, `unit-tier-BASE-handler-6a34a05.log`, `do-tier-BASE-handler-6a34a05.log`, `integration-tier-BASE-handler-6a34a05.log`, `regtest-clnrest-RED-base-handler-6a34a05.log`; then `regtest-clnrest.log`) |
| Conventions | Loopback endpoints are written "host loopback" (no IP addresses in this document); every key, UID, rune and invoice used here is synthetic and, on regtest, destroyed with the stack. |

**Read this first.** Commit `42c2759` (the outbound timeout) turns one scenario of another unit red: `F-EXT-05` in `tests/fault/external-faults.fault.ts`, which pins the old "no AbortSignal" behaviour. Section 4 has the measurements and the retarget. `tests/fault/**` is not this unit's to edit.

## 0. Scope and the Fakewallet Distinction

**Fakewallet (`payment_method: "fakewallet"`) is not Lightning.** It is internal Durable Object balance accounting (`handlers/lnurlHandler.ts:212-231`) and makes no outbound call at all (pinned by `tests/adapters/clnrest.contract.test.ts`). `twofactor` is NFC one-time-password authentication with no payment settlement.

This unit specifies, fakes and pins the four adapters that do talk to an outside service:

1. **`clnrest`** — Core Lightning REST, `POST {host}/v1/pay`, in `handlers/lnurlHandler.ts:233-317`.
2. **`proxy`** — downstream LNBits/Boltcard relay, `GET {baseurl}?p=&c=`, routed at `handlers/lnurlwHandler.ts:195-202`, sent by `handlers/proxyHandler.ts`.
3. **`cashu`** — stateless relay to `lnforward`: step-1 taps at `handlers/lnurlwHandler.ts:204-211` through `handlers/proxyHandler.ts`, and balance queries at `handlers/balanceCheckHandler.ts:21-37`.
4. **`lnurlpay`** — Lightning Address resolution (LUD-06/LUD-16) in `handlers/lnurlPayHandler.ts:143-151` and `utils/lightningAddress.ts:42-144`.

## 1. Reusable In-Process Fake External Services

The fakes live under `tests/adapters/fakes/`. They open no socket and add no dependency. `tests/adapters/fakes/index.ts` exports them for other units.

| Factory | Adapter | Returns |
| --- | --- | --- |
| `makeFakeClnRest({ behaviour, expectedRune })` | `clnrest` | `FakeClnRestService` (`fetch`, `requests`, `paidInvoices`, `setBehaviour`, `enqueueBehaviour`, `reset`) |
| `makeFakeProxy({ behaviour, callbackUrl })` | `proxy` | `FakeFetchService` |
| `makeFakeCashu({ behaviour, host, cardName, balanceMsat })` | `cashu` | `FakeFetchService` |
| `makeFakeLnurlPay({ behaviour, domain, user, minSendable, maxSendable })` | `lnurlpay` | `FakeFetchService` |

- Every fake accepts the same 12 behaviours: `success`, `auth_failure`, `insufficient_funds`, `invalid_invoice`, `expired_invoice`, `payment_failure`, `delayed_settlement`, `network_error`, `duplicate_request`, `malformed_body`, `unknown_outcome`, `timeout` (`tests/adapters/fakes.test.ts`).
- Each call is recorded as `{ seq, url, method, headers, body, redirect, hasSignal, aborted, behaviour, responseStatus, error }`, so a test can assert on the request the Worker sent, not only on its reply.
- **Fidelity of the CLN fake, stated exactly.** For the refusals measured on a real node (section 5) the fake returns the same HTTP status. Its `code` matches for a missing header (`1501`) and a rune lacking `pay` (`1502`); for a rune string that is not base64 the real node answers `-32602` and the fake answers `1502`. The message text is identical for the missing header and differs for the two rune refusals. None of this reaches the Worker: for every answer other than `201` it passes the status through whatever the body says, using the body only to tell JSON from non-JSON (`handlers/lnurlHandler.ts:289-294`, `310-316`).

## 2. Adapter Contract Matrix

### 2.1 `clnrest` (`handlers/lnurlHandler.ts:233-317`)

**Sources, pinned Core Lightning v26.06.8 at `/root/src/cln-pin-26.06.8`:**

| Source | What it says |
| --- | --- |
| `plugins/rest-plugin/src/handlers.rs:228-292` | `call_rpc_method`: reads the `rune` header (235-238); `verify_rune` for every non-GET call (275-277); an RPC error `-32601` becomes `404`, any other RPC error becomes `500` (279-289). |
| `plugins/rest-plugin/src/handlers.rs:488-537` | A successful RPC answer is `201 CREATED` in every format (JSON branch 528-537). |
| `plugins/rest-plugin/src/shared.rs:11-58` | Missing header is `403 Forbidden`, `code 1501` (18-26). A failing `checkrune` call is `401 Unauthorized` (42-48). The `valid: false` branch (50-58) is defensive: `lightningd/runes.c:918-978` answers every refusal as an RPC error (not this node's rune `1501`, 949-952; not permitted `1502`, 954-971) and otherwise `valid: true` (975-977). |
| `plugins/rest-plugin/src/structs.rs:38-49` | `AppError` to status: `400`, `401`, `403`, `404`, `405`, `500`, `406`, `413`. |
| `doc/developers-guide/app-development/rest.md:69` | `POST` requires the `rune` header. |
| `doc/pay.7.md:12-18` | `pay` is deprecated in v26.06 and removed after v27.03. The answer comes "when the payment fails or succeeds"; once a payment succeeded, `pay` with the same `bolt11` "will succeed immediately". |
| `doc/pay.7.md:29` | `retry_for`: the command keeps finding routes and retrying until that many seconds have passed. Default 60. |
| `doc/pay.7.md:58-88` | Return object (`status` is one of `"complete"`, `"pending"`, `"failed"`). Error codes: `-1` catch-all, `201` already paid with this hash using a different amount or destination, `203` permanent failure at destination, `205` unable to find a route, `206` route too expensive, `207` invoice expired, `210` timed out without a payment in progress. |

**Outbound request (pinned in `tests/adapters/clnrest.contract.test.ts` and `tests/adapters/clnrest.timeout.test.ts`):**

- Method and URL: `POST {config.clnrest.host}/v1/pay` (`CLN_REST_PAY_PATH`).
- Headers: `Content-Type: application/json`, `Rune: {config.clnrest.rune}`. Body: `{"bolt11":"<pr>","retry_for":8}` since unit C3f (`4d3a010`; `PAYMENT-INTENTS.md` section 5). No `label`, no client idempotency key.
- Timeout: `AbortController` with `FETCH_TIMEOUT_MS` (10000 ms, `utils/constants.ts:18`), timer cleared in `finally` — added in `42c2759`.
- Characterized quirk: `config.clnrest.protocol` and `config.clnrest.port` (`types/core.ts:10`) are accepted and ignored (`handlers/lnurlHandler.ts:254-255` uses `host` alone).

**Response mapping:**

| Behaviour | What the node answers | Worker reply | Tap status | Basis |
| --- | --- | --- | --- | --- |
| `success` | `201 {"status":"complete",...}` | `200 {"status":"OK","message":"Payment processed successfully"}` | `completed` | Documented (`handlers.rs:528-537`, `pay.7.md:66`) and regtest |
| `auth_failure`, `Rune` header missing | `403 {"code":1501,...}` | `403 {"status":"ERROR","reason":"Payment failed with status 403"}` | `failed` | Documented (`shared.rs:18-26`); status measured by a direct probe. The Worker itself cannot send this: an empty rune is refused with `400` first. |
| `auth_failure`, valid rune without `pay` | `401 {"code":1502,...}` | `401 {"status":"ERROR","reason":"Payment failed with status 401"}` | `failed` | Documented (`runes.c:954-971`, `shared.rs:42-48`) and regtest |
| Rune string that is not base64 | `401 {"code":-32602,...}` | `401 {"status":"ERROR","reason":"Payment failed with status 401"}` | `failed` | Regtest |
| `insufficient_funds` (invoice beyond the channel's capacity) | `500 {"code":205,...}` | `500 {"status":"ERROR","reason":"Payment failed with status 500"}` | `failed` | Documented (`pay.7.md:83`, `handlers.rs:279-289`) and regtest |
| `invalid_invoice` | `500 {"code":-32602,...}` | `500 {"status":"ERROR","reason":"Payment failed with status 500"}` | `failed` | Regtest |
| `expired_invoice` | `500 {"code":207,...}` | `500 {"status":"ERROR","reason":"Payment failed with status 500"}` | `failed` | Documented (`pay.7.md:85`) and regtest |
| `payment_failure` | any other non-`201` (`400`, `404`, `405`, `406`, `413`, `500`) with a JSON body | `<N> {"status":"ERROR","reason":"Payment failed with status <N>"}` | `failed` | Documented (`structs.rs:38-49`). The fake's `203` body is not reproduced on regtest. |
| `delayed_settlement` | `201 {"status":"complete"}` within 10 s | `200 {"status":"OK","message":"Payment processed successfully"}` | `completed` | Characterized |
| `network_error` | `fetch` rejects with a `TypeError` | `500 {"status":"ERROR","reason":"Payment request failed"}` | `unknown` | `PAYMENT-INTENTS.md` §2, outcome 3; regtest |
| `timeout` | no answer; aborted at `FETCH_TIMEOUT_MS` | `500 {"status":"ERROR","reason":"Payment request failed"}` | `unknown` | Added in `42c2759`; regtest |
| `duplicate_request`, same tap | not sent (the DO claim refuses the callback first) | `409 {"status":"ERROR","reason":"Tap already claimed"}` | unchanged | Regtest |
| `duplicate_request`, new tap with the same settled `bolt11` | `201 {"status":"complete"}` | `200 {"status":"OK","message":"Payment processed successfully"}` | `completed` | Documented (`pay.7.md:18`) and regtest, with `listpays` |
| `malformed_body` on `201` | `201` with a body that is not JSON | `500 {"status":"ERROR","reason":"Payment request failed"}` | `unknown` | `PAYMENT-INTENTS.md` §2, outcome 3; regtest over loopback HTTP |
| `malformed_body` on a non-`201` status | `502` with an HTML body | `500 {"status":"ERROR","reason":"Payment request failed"}` | `failed` | `PAYMENT-INTENTS.md` §2, outcome 1 |
| `unknown_outcome` | `201 {"status":"pending"}` | `202 {"status":"ERROR","reason":"Payment not completed"}` | `unknown` | Documented (`pay.7.md:66`, `PAYMENT-INTENTS.md` §2) |
| No `clnrest` config, or an empty `rune` | not sent | `400 {"status":"ERROR","reason":"Invalid CLN REST configuration"}` | `failed` | Characterized (`handlers/lnurlHandler.ts:234-237`) |

Tests: `tests/adapters/clnrest.contract.test.ts` (15), `tests/adapters/clnrest.timeout.test.ts` (2).

### 2.2 `proxy` (`handlers/lnurlwHandler.ts:195-202` → `handlers/proxyHandler.ts`)

Sources: `AGENTS.md` (Payment Methods table; the header allow-list under Security). The upstream LNBits relay contract is **characterized from `handlers/proxyHandler.ts`**; no upstream document was pinned.

- Request (`tests/adapters/proxy.contract.test.ts`): `GET {config.proxy.baseurl}?p={pHex}&c={cHex}`. `baseurl` must parse and use `https:`, otherwise `400` before any network call (`handlers/proxyHandler.ts:31-40`).
- Request headers: only `content-type`, `accept`, `user-agent`, `accept-language` are forwarded (`proxyHandler.ts:5-10`); `cookie`, `authorization` and the rest are dropped. `X-BoltCard-UID`, `X-BoltCard-CMAC-Validated` and `X-BoltCard-CMAC-Deferred` are added (`proxyHandler.ts:66-69`). Redirects are not followed (`redirect: "manual"`, `proxyHandler.ts:71-76`).
- No timeout (`proxyHandler.ts:79`).
- Response headers: only `content-type`, `content-length`, `cache-control` and `x-boltcard-*` (`proxyHandler.ts:12-17`).
- Replies: every upstream status and body is passed through unchanged, for all behaviours (`success` 200, `delayed_settlement` 200, `auth_failure` 401, `insufficient_funds` 200 with an LNURL error, `invalid_invoice` 400, `expired_invoice` 410, `payment_failure` 502, `duplicate_request` 409, `unknown_outcome` 202, `malformed_body` 502 with raw text).
- `network_error`: `500 {"status":"ERROR","reason":"Internal error","error":"Internal error","success":false}`. The upstream's message is not leaked.

Tests: `tests/adapters/proxy.contract.test.ts` (8).

### 2.3 `cashu` (`lnforward`, two outbound paths)

Sources: `AGENTS.md` ("Cashu Payment Method"); read-only `/root/src/lnforward`: `src/routes/boltcard.ts:12-40`, `src/boltcard.ts:29` (`handleBoltcardTapAsync`), `src/routes/withdraw.ts:26-58`.

- **Step-1 tap relay** (`handlers/lnurlwHandler.ts:204-211` → `handlers/proxyHandler.ts`): the same request and passthrough rules as `proxy`, aimed at `config.cashu.backend_url`. `lnforward` answers `200` with a `withdrawRequest` object (`routes/boltcard.ts:31-39`), or `200` with `{"status":"ERROR","reason":...}` when the tap fails (`routes/boltcard.ts:19-22`). Both pass through unchanged. `network_error` becomes `500 Internal error`.
- **Balance check**, `POST /api/balance-check` (`handlers/balanceCheckHandler.ts:21-37`): `GET {backend_url}?p=&c=` with no custom headers and no `AbortSignal` (`balanceCheckHandler.ts:26`).
  - Numeric `maxWithdrawable`: `200 {"success":true,"balance":<maxWithdrawable>,"uidHex":"<uid>","source":"cashu"}`.
  - `{"status":"ERROR","reason":...}` from `lnforward`: `200 {"success":false,"balance":0,"reason":"<reason>"}`.
  - **Characterized quirk, fixed on the trunk in `67d8cf8`:** `resp.ok` was never checked (`balanceCheckHandler.ts:26-32`). Any JSON body that had neither `status === "ERROR"` nor a numeric `maxWithdrawable` became `200 {"success":true,"balance":0,...}`, for example `401 {"error":"..."}`. A non-2xx status now answers `502 {"status":"ERROR","reason":"Cashu backend error"}`; the contract test and `tests/balanceCheckHandler.test.ts` pin both.
  - A rejected fetch or a body that is not JSON: `502 {"status":"ERROR","reason":"Failed to reach Cashu backend","error":"Failed to reach Cashu backend","success":false}`.

Tests: `tests/adapters/cashu.contract.test.ts` (7).

### 2.4 `lnurlpay` (`handlers/lnurlPayHandler.ts` → `utils/lightningAddress.ts`)

Sources: LUD-06 and LUD-16; `AGENTS.md`. The Worker's own mapping is **characterized from `handlers/lnurlPayHandler.ts:143-151` and `utils/lightningAddress.ts:42-144`**.

- Request (`tests/adapters/lnurlpay.contract.test.ts`): `GET https://{domain}/.well-known/lnurlp/{user}`, then `GET {callback}?amount={msat}`. Both carry an `AbortSignal` with `FETCH_TIMEOUT_MS` (`utils/lightningAddress.ts:63-78`). This pattern already existed; the CLN hardening copies it.
- Success: `200 {"pr":"<bolt11>","routes":[]}`, tap `completed`.
- Every failure on either step (all other behaviours) becomes the same sanitized `500 {"status":"ERROR","reason":"Internal error","error":"Internal error","success":false}`. A failure on the first step stops before the second (`lightningAddress.ts:92-103`).

Tests: `tests/adapters/lnurlpay.contract.test.ts` (4).

## 3. The Hardening Commit (`42c2759`)

Payment-settlement path. Flagged for independent review.

**Change** (`handlers/lnurlHandler.ts:250-287`, CLN REST branch only): an `AbortController` and a `setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS)` around the `POST /v1/pay` call, with `clearTimeout` in `finally` (251-252, 271, 285-287). In the catch block a rejection is recorded as the non-terminal `unknown` when `error instanceof TypeError || controller.signal.aborted` (283), and as `failed` otherwise. The request line, headers, body and every status mapping are unchanged.

**Why `controller.signal.aborted` is needed.** On a real stack the abort reaches the handler as `AbortError "This operation was aborted"`, which is not a `TypeError`. Without the second disjunct a timed-out payment would be recorded as the terminal `failed`, which is the false record `PAYMENT-INTENTS.md` §2 exists to prevent (outcome 3: "may or may not be paid").

**Evidence:**

| Run | Handler | Result |
| --- | --- | --- |
| Unit, fake transport (`tests/adapters/clnrest.timeout.test.ts`) | before the fix | 2 of 2 failed. The hanging call outlived the test's deadline even after fake timers passed `FETCH_TIMEOUT_MS + 1`; `hasSignal` was `false`. |
| Unit, fake transport | after the fix | 2 of 2 pass: aborts at `FETCH_TIMEOUT_MS`, timer cleared when the node answers in time. |
| Regtest, phase 3: payer container paused (TCP accepted, no answer) | `handlers/lnurlHandler.ts` put back at `6a34a05` | Failed: `Test timed out in 25000ms`. The call does not end by itself. (`regtest-clnrest-RED-base-handler-6a34a05.log`) |
| Regtest, phase 3, same | `42c2759` | Passed: `500 "Payment request failed"` after 10041 ms, tap `unknown`. (`regtest-clnrest.log`) |

**What the timeout covers.** The time until the response headers arrive. The timer is cleared before the body is read, so a node that sends headers and then stalls is not covered. This is the same scope as the existing Lightning Address pattern (`utils/lightningAddress.ts:73-75`). Not changed here.

**A trade-off the reviewer should see.** CLN's `pay` answers only when the payment fails or succeeds and retries for `retry_for` seconds, 60 by default (`pay.7.md:18,29`; codes `202` and `204` are retried, `pay.7.md:88`). At the time of B3 the Worker sent no `retry_for`, so a payment the node was still retrying at 10 s was cut off and recorded `unknown` while the node could still settle it; that needs a hand lookup (`PAYMENT-INTENTS.md` §2, reconciliation not built). Unit C3f (`4d3a010`) took the first of the two ways out named here: the request now carries `retry_for: 8`, two seconds under `FETCH_TIMEOUT_MS`. The benefit is not measured (it needs a route that keeps failing), and the cost is written down in `PAYMENT-INTENTS.md` section 5; the choice is the owner's to revisit.

**The guarded JSON parse was already there.** Non-JSON bodies on `201` (tap `unknown`) and on other statuses (tap `failed`) are handled at `handlers/lnurlHandler.ts:289-294`, `301-305` and `311-314`. That came from unit C3c (`2e98fc2`, merged by `aecb616`), not from this unit. This unit pins it (`clnrest.contract.test.ts`) and runs it over loopback HTTP (regtest, malformed body).

**Correction to the commit message of `42c2759`.** It places that guard at `handlers/lnurlHandler.ts:280-285`. The lines are `289-294`. The commit was not rewritten.

## 4. Effect on Existing Tests — One Scenario of Another Unit Is Now Red

`tests/fault/external-faults.fault.ts`, scenario `F-EXT-05` ("CLN REST held in-flight: no outbound timeout signal..."), pins the old behaviour in three places and asserts the CLN call carries no signal.

| Fault tier run (15 files) | `handlers/lnurlHandler.ts` | Result |
| --- | --- | --- |
| `fault-tier-BASE-handler-6a34a05.log` | at trunk, `6a34a05` | 63 of 63 passed |
| `fault-tier-76b243b.log` | with `42c2759` | 62 of 63 passed. `F-EXT-05` fails at line 234: `expected true to be false`. |

The fault tier runs in CI (``.github/workflows/ci-extended.yml:118-130``) behind an anti-silent-skip check, so any branch that contains `42c2759` fails that job until the scenario is retargeted.

**Retarget, for the owner of `tests/fault/**` (unit C3).** The assertions before line 234 pass in the red run (it stops at the first failure): the tap is `paying` with `transmitted = 1`, and a duplicate callback gets `409` without a second call. The lines after 234 were not reached in that run; the row for line 236 is by reading, 60 ms being far below the 10 s timeout.

| Line | Today | Proposed |
| --- | --- | --- |
| 203 (title) | "no outbound timeout signal" | "outbound call carries the `FETCH_TIMEOUT_MS` signal" |
| 209 (`expectedDurableOutcome`) | "Documents that clnrest fetch carries no explicit AbortSignal." | "Documents that clnrest fetch carries an explicit AbortSignal (`FETCH_TIMEOUT_MS`, `42c2759`), far longer than this hold." |
| 234 | `.toBe(false)` | `.toBe(true)` |
| 236 (comment) | "Confirm the Worker has no short timeout of its own, then release." | Still a valid check that 60 ms does not trip the 10 s timeout; reword to say so. |

The other three pins in that file are unaffected and pass: `F-EXT-07` (`proxy`, line 300, no signal), `F-EXT-08` (`cashu`, line 362, no signal), `F-EXT-09` (`lnurlpay`, line 399, signal).

## 5. Opt-In Local Regtest Lane

**Assets (`tests/regtest/`):**

- `docker-compose.bcw.yml`: project `bcw-clnrest-regtest`; containers `bcw-regtest-bitcoind`, `bcw-regtest-payer`, `bcw-regtest-payee`; volumes `bcw-bitcoind-data`, `bcw-payer-data`, `bcw-payee-data`. The REST port is published on host loopback `38491`, with `--clnrest-protocol=http`. Images `lncm/bitcoind:v25.1` and `elementsproject/lightningd:v26.06`, both already on the host: no image was pulled.
- `run-clnrest-contract.sh`: brings the stack up, refuses to continue unless both nodes report `network == "regtest"`, funds the payer, opens and confirms a channel, creates a `method=pay` rune and a `method=getinfo` rune, then runs three phases. It always tears down containers and volumes on exit, unpausing first, and warns if any container of the project is left.
- `clnrest.regtest.ts` and `vitest.regtest.config.js`: the tests run the real `handleLnurlpPayment` against the real node.
- Isolation: the file name `*.regtest.ts` matches none of the default suites (`vitest.config.js:8`, `vitest.do.config.js:7`, `vitest.integration.config.js:7`), and every test is behind `describe.skipIf(!process.env.CLNREST_REGTEST_URL)`. Nothing in `npm test`, `npm run test:all` or `npm run deploy` can start it.

**Execution (2026-12-12, 109 s, exit 0, `regtest-clnrest.log`; 9 scenarios: 7 live, 1 stopped, 1 paused):**

| Case | Real CLN v26.06 | Worker adapter | Verdict |
| --- | --- | --- | --- |
| Valid invoice, `10000msat` | `201 {"status":"complete"}` over the regtest channel | `200 OK`, tap `completed` | PASS |
| Same tap again | not sent (DO claim) | `409 Tap already claimed` | PASS |
| New tap, same settled `bolt11` | `201 {"status":"complete"}` | `200 OK` | PASS |
| Rune restricted to `method=getinfo` | `401` | `401 "Payment failed with status 401"`, tap `failed` | PASS |
| Rune string that is not a rune | `401` | `401 "Payment failed with status 401"`, tap `failed` | PASS |
| Invoice that is not a bolt11 string | `500` | `500 "Payment failed with status 500"`, tap `failed` | PASS |
| Invoice larger than the channel can carry (`2000000000msat` on `1000000000msat`) | `500` | `500 "Payment failed with status 500"`, tap `failed` | PASS |
| Invoice past its expiry | `500` | `500 "Payment failed with status 500"`, tap `failed` | PASS |
| Body that is not JSON on `201` (loopback responder, port `38492`) | `201`, raw text | `500 "Payment request failed"`, tap `unknown` | PASS |
| Payer container stopped | connection refused (`fetch failed`) | `500 "Payment request failed"`, tap `unknown` | PASS |
| Payer container paused (accepted, never answered) | no answer | `500 "Payment request failed"` after 10041 ms, tap `unknown` | PASS (fails without `42c2759`, section 3) |

**Direct probes of the node, status and body as sent (`regtest-clnrest.log`):**

| Request to `POST /v1/pay` | HTTP | Body |
| --- | --- | --- |
| No `Rune` header | `403` | `{"code":1501,"data":null,"message":"Not authorized: Missing rune"}` |
| Valid rune restricted to `method=getinfo` | `401` | `{"code":1502,"data":null,"message":"Not permitted: method is not equal to getinfo"}` |
| `Rune: not-a-valid-rune` | `401` | `{"code":-32602,"data":null,"message":"rune: should be base64 string: invalid token (see logs for details)"}` |
| Pay rune, `lnbcrt1invalidinvoice` | `500` | `{"code":-32602,"data":null,"message":"Invalid bolt11 invoice: Bad bech32 string"}` |
| Pay rune, invoice beyond the channel | `500` | `{"code":205,"data":null,"message":"Failed: We could not find a usable set of paths. Total source capacity is only 1000000000msat (in 1 channels)."}` |
| Pay rune, expired invoice | `500` | `{"code":207,"data":null,"message":"Invoice expired 2 seconds ago"}` |

**What the live node settled:**

1. A valid rune that lacks `pay` answers **HTTP 401**, not 403. The 403 hypothesized for this case in `RESEARCH-tooling-and-regtest.md:230` is what the node answers only when the header is missing. Both agree with the pinned source.
2. A second `pay` with an already-settled `bolt11` answers `201 {"status":"complete"}` at once and pays nothing more: after the two `201 complete` answers, `listpays` for that invoice shows exactly **one** payment with `status: "complete"`. The runner asserts the count. This measures the item `PAYMENT-INTENTS.md:148` lists as owner decision point 4 ("Measure on regtest whether `pay` on an already-paid invoice is refused"). Measured for the identical `bolt11` on CLN v26.06.8. The count was 1 in each of the four runs of the lane on 2026-12-12. The hash-conflict answer (`201` with a different amount or destination, `pay.7.md:81`) was not produced.
3. The codes `205` (no usable route) and `207` (invoice expired) match `pay.7.md`.

**Teardown, checked after every run:** no `bcw` container, no `bcw` volume, no listener on `8892` or `38490-38499`, no leftover process.

## 6. Verification Runs at `76b243b`

| Tier | Command (through the host gate, `--maxWorkers=2`) | Result | Log |
| --- | --- | --- | --- |
| Unit, includes the property suites and `tests/adapters` | `npx vitest run` | 137 files passed, 1 skipped; 2983 tests passed, 1 skipped | `unit-tier-76b243b.log` |
| of which adapters | `npx vitest run tests/adapters` | 6 files, 40 passed | `adapters-76b243b.log` |
| Durable Object | `vitest run --config vitest.do.config.js` | 2 files, 291 passed | `do-tier-76b243b.log` |
| Integration, includes the ledger model | `vitest run --config vitest.integration.config.js` | 17 files; 152 passed, 1 skipped | `integration-tier-76b243b.log` |
| Fault | `vitest run --config tests/fault/vitest.fault.config.js` | 14 of 15 files passed; 62 of 63 passed. The one failure is `F-EXT-05` (section 4). | `fault-tier-76b243b.log` |
| Regtest, opt-in | `bash tests/regtest/run-clnrest-contract.sh` | 9 scenarios passed, 109 s | `regtest-clnrest.log` |
| Lint and typecheck | pre-commit hook on `76b243b` | passed | |

The three standard tiers were also run as a control, with `handlers/lnurlHandler.ts` put back at `6a34a05` and everything else at `76b243b` (`unit-tier-BASE-handler-6a34a05.log`, `do-tier-BASE-handler-6a34a05.log`, `integration-tier-BASE-handler-6a34a05.log`):

| Tier | Handler at trunk | With `42c2759` |
| --- | --- | --- |
| Unit | 2981 passed, 2 failed, 1 skipped | 2983 passed, 1 skipped |
| Durable Object | 291 passed | 291 passed |
| Integration | 152 passed, 1 skipped | 152 passed, 1 skipped |

The two failures of the control run are the two tests in `tests/adapters/clnrest.timeout.test.ts`, which exist to pin the fix. No other test in the three tiers changes outcome.

**Not run, and why:**

- Playwright E2E and anything against the public hosts: outside what this unit may touch. No user-visible surface changed, so the E2E-coverage rule in `AGENTS.md` does not apply.
- The ledger model with `LEDGER_STRESS=1` and the `tests/vpcsc` tier: neither configures a `clnrest` card (the ledger suites use the fakewallet callback only), so neither can reach the changed branch.
- The timeout path in workerd. The unit test and the regtest lane run in Node; production is workerd. By reading, either kind of rejection lands on `unknown` (`TypeError` on the first disjunct, anything else after an abort on the second). No run in workerd drives the abort.

## 7. Decisions Taken in This Unit

| # | Decision | Adopted or rejected | Reason |
| --- | --- | --- | --- |
| D1 | A timed-out CLN call is recorded `unknown`, never `failed` | adopted | `PAYMENT-INTENTS.md` §2 outcome 3. A timeout cannot tell "never left" from "paid, answer lost". |
| D2 | Reuse `FETCH_TIMEOUT_MS`; no new constant or binding | adopted | Same pattern as `utils/lightningAddress.ts:63-78`. No flag: the record was false without it, and `REPLAY_ENFORCE`-style flags are for behaviour that is a security trade-off, not for a bounded wait. |
| D3 | Timeouts for the `proxy` relay and the Cashu balance check | rejected here, proposed as a follow-up | The brief's hardening scope was the CLN REST call. Both are read-only or relayed requests; a hang there blocks no settlement record. |
| D4 | Rewrite the CLN fake's refusal bodies to the measured messages | rejected | The Worker maps every non-`201` answer on status alone. Section 1 states the difference. |
| D5 | Edit `F-EXT-05` so the fault tier is green | rejected | `tests/fault/**` belongs to unit C3. Reported in section 4 with the proposed text. |
| D6 | Hold the timeout until the node's `retry_for` window has passed | superseded: unit C3f sends `retry_for: 8` under the Worker's timeout; the owner may revisit | Section 3, the trade-off; `PAYMENT-INTENTS.md` section 5. |

## 8. Open Risks and Follow-Ups

1. **`F-EXT-05` is red until retargeted** (`tests/fault/external-faults.fault.ts:203,209,234,236`). Owner: unit C3. It blocks the fault step of `ci-extended` for any branch with `42c2759`.
2. **The timeout is shorter than the node's retry window.** `FETCH_TIMEOUT_MS` is 10 s; `pay` retries for 60 s by default (`pay.7.md:29`). A payment still being retried at 10 s becomes `unknown` and may settle later at the node. Every such tap needs a hand lookup (`PAYMENT-INTENTS.md:127-151`). Decision D6.
3. **`pay` is deprecated** in v26.06 and removed after v27.03 (`pay.7.md:12-14`). The migration to `xpay` will change the request and answer shapes pinned here.
4. **No client idempotency key.** Duplicate-payment safety rests on the Worker's first-callback-wins claim and on the node's own handling of a repeated `bolt11` (measured, section 5).
5. **Nothing reconciles an `unknown` tap.** Specified, not built (`PAYMENT-INTENTS.md:127-151`).
6. **The timeout does not cover the body read.** A node that sends `201` headers and then stalls is not covered (section 3).
7. **The abort path has not been driven in workerd** (section 6).
8. **A repeated `bolt11` on a second, fresh tap is recorded `completed`** although no second payment exists (regtest: two `completed` taps, one payment in `listpays`). The record is true about the invoice and may mislead anyone counting taps as payments.
9. **Config fields that do nothing:** `config.clnrest.protocol` and `config.clnrest.port` (`types/core.ts:10`).
10. **No timeout on the `proxy` relay and the Cashu balance check** (`handlers/proxyHandler.ts:79`, `handlers/balanceCheckHandler.ts:26`).
11. **The Cashu balance check treats any JSON without `status: "ERROR"` as a zero balance**, whatever the HTTP status (`handlers/balanceCheckHandler.ts:26-32`): `401 {"error":"..."}` becomes `200 {"success":true,"balance":0}`.
12. **One node version, one invoice per case.** Everything measured here is CLN v26.06.8 on regtest. `pay` on that version is documented to be handled "transparently" by `xpay` (`pay.7.md:14`); other versions were not measured.
