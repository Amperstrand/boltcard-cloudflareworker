# SECURITY-REVIEW — lane E2 (threat-model)

Branch `campaign/E2-threat-model`, base `d5270cc`. Scope: the files named in the
lane brief — `middleware/**`, `utils/cookies.ts`, `utils/fiat-rails/currency.ts`
and the conversion call sites in `handlers/fakeInvoiceHandler.ts`, the operator
session code in `handlers/operatorLoginHandler.ts`, the security-header block of
`index.ts`, the CDN references in three templates and one static script, new
`tests/security/**`, and these documents.

Method: read the code first, write a failing test that reproduces each defect,
commit it with the failing output in the message, then commit the fix and
re-run the surrounding suites. Every defect below is red → green in two
commits. Characterization tests for behaviour that is intentionally unchanged
are committed separately and were never red.

Scale from `docs/engineering-campaign/SECURITY-FINDINGS.md`: `critical` · `high`
· `medium` · `low` · `info`.

## 1. Defects fixed

### E2-1 — truthy `__TEST_OPERATOR_SESSION` grants operator access and skips CSRF

- **Where** `middleware/operatorAuth.ts` `requireOperator`, `middleware/withOperatorAuth.ts` CSRF branch.
- **Before** both sites tested truthiness: `env.__TEST_OPERATOR_SESSION && env.WORKER_ENV !== "production"`. A string such as `"true"` or `"1"` — the only shape a Wrangler variable or secret can carry — authorized every operator route with `session` set to that string, and disabled CSRF validation for mutating requests.
- **Severity** high. Top-up creates balance out of nothing; terminate, wipe and batch act on every card. It needs the binding to exist, which the repository config does not set; the deployed configuration was not inspected.
- **Fix** `isValidTestOperatorSession` (non-null object, non-empty string `shiftId`, finite `iat`/`exp` when present) and `getTestOperatorSession` (returns `null` when `WORKER_ENV === "production"`), used by both sites so they cannot drift apart. Existing test suites that pass `{ shiftId: "test-shift" }` are unaffected.
- **Regression test** `tests/security/testSessionBypass.test.ts` — 13 malformed shapes × 2 call sites, plus two positive cases.
- **Commits** red `1a1c8d0` (26 failed / 2 passed), fix `d3a1ce2`.
- **Residual risk** a well-formed object binding in a deployment that is not flagged production still bypasses. That is the intended test hook; closing it is a configuration act (`MIGRATION-WORKER-ENV.md`), not a code change.

### E2-2 — fiat rail returns a payable request for zero, or a non-finite amount

- **Where** `handlers/fakeInvoiceHandler.ts` (payto, upi, spayd rails), `utils/fiat-rails/currency.ts`.
- **Before** each rail wrapped `convertSatsToCurrency` in `catch { fiatAmount = 0 }` and went on to encode a `payto`/`upi`/SPAYD request. Independently of the catch, a positive amount below one cent was encoded as `0.00` — reachable by anyone with `GET /api/fake-invoice?amount=1&rail=payto` — and an upstream rate string such as `"Infinity"` passed `parseFloat(...) > 0`, producing `"Infinity"` in the request.
- **Severity** medium. The endpoint mints a payment request, not a ledger entry; the harm is a request that a consumer may treat as valid for nothing.
- **Fix** one `resolveFiatAmount` helper used by all three rails: conversion throws or returns a non-finite / non-positive value → `502 {"status":"ERROR","reason":"Fiat exchange rate unavailable"}`; rounds to `0.00` → `400 "Amount too small for fiat rail"`. No `pr`, no `description`. `getBtcPrice` now rejects non-finite rates. The non-fiat `bolt11` rail is untouched: the test asserts the rate source is not called and the decoded amount is unchanged.
- **What was checked on the outbound call** (OBS-2 asked for it): URL restriction — one constant, `https://api.coinbase.com/v2/exchange-rates?currency=BTC`; timeout — `AbortSignal.timeout(5000)`; failure mode — rate source failure falls back to the built-in table inside `getBtcPrice` (unchanged, pinned by `tests/fiatRailsCurrency.test.ts`), and a failure past that is now a refusal; privacy — no headers, no body, no amount, no currency, no UID, no operator data. All four are asserted in `tests/security/fakeInvoiceFiatRail.test.ts`.
- **Regression test** `tests/security/fakeInvoiceFiatRail.test.ts` (13 tests).
- **Commits** red `06e02c9` (12 failed / 1 passed), fix `0145914`.
- **Residual risk** amounts below one cent on a fiat rail are now refused rather than encoded; a caller that needs sub-cent precision has no path and did not have a correct one before.

### E2-3 — script tags and a loader for third-party CDNs under `script-src 'self'`

- **Where** `templates/bulkWipePage.ts:9`, `templates/debugConsolePage.ts:187`, `templates/virtualCardPage.ts:220,235`, `static/js/virtual-card-sim.js:3,219-234`.
- **Before** three jsDelivr tags, one `cdn.tailwindcss.com` tag, and a loader that created a `<script>` element pointing at jsDelivr when `window.aesjs` was missing. All blocked by the CSP, so none of them did what they look like they do. The bulk-wipe page took `qrcodejs` only from the CDN, so `new QRCode(...)` at `static/js/bulk-wipe.js:304` hit an undefined global and the QR code could not render. The embedded virtual card (`/virtual?embed=1`) skipped the page shell and therefore had no `aesjs` at all. The debug console was unaffected: its page shell already loads the vendored library.
- **Severity** low. No injection today; the exposure is that relaxing the CSP would have made four pages load remote code.
- **Fix** bulk wipe loads the vendored `staticScript("vendor-qrcodejs.js")`; the debug console drops the duplicate (the page shell already loads `vendor-aes-js.js`); the embedded virtual card loads the vendored library and the compiled stylesheet instead of the CDN; the loader is replaced by a rejection (`aes-js library not loaded`) that the existing error handler already reports.
- **Regression test** `tests/security/cdnOrigin.test.ts` scans every file in `templates/` and `static/js/` for a non-self `<script src>`, a known CDN host, or `createElement('script')`, and renders the three pages.
- **Commits** red `e14ba46` (3 failed), fix `fac55b8`.
- **Residual risk** the scan covers `templates/` and `static/js/` only. One CDN tag and three inline scripts live in `handlers/` and `routes/` — §3.

### E2-4 — open redirect through the operator login `return` parameter

- **Where** `handlers/operatorLoginHandler.ts` GET and POST `/operator/login`.
- **Before** `rawReturn.startsWith("/") && !rawReturn.startsWith("//")`. `/\evil.example` and `/<TAB>/evil.example` pass; browsers normalise the backslash and strip the tab, so the `Location` header sends a freshly authenticated operator to another origin. `/<LF>/…` and `/<CR>/…` reached `Headers.append` and produced `500`. The GET page reflected the hostile value into the hidden field.
- **Severity** low. It needs the operator to open a crafted link and enter a valid PIN; the payoff is a credible phishing page immediately after a real login.
- **Fix** `sanitizeReturnUrl`: must start with `/`, not with `//`, no backslash, no ASCII control characters, and must resolve to the same origin under `new URL(raw, "https://return.invalid")`. The result is returned as `pathname + search + hash`, so a legitimate in-site target with a query string survives unchanged.
- **Regression test** `tests/security/operatorLoginRedirect.test.ts` (8 hostile targets, GET reflection, legitimate target preserved).
- **Commits** red `ddaa5fa` (6 failed / 4 passed), fix `5840797`.

### E2-5 — session and key responses cacheable; CSP lacked `form-action`

- **Where** `middleware/withOperatorAuth.ts`, `middleware/withKeyEndpointAuth.ts`, `handlers/operatorLoginHandler.ts`, `index.ts`.
- **Before** no `Cache-Control` on operator pages and JSON, on the 302 that carries `Set-Cookie: op_session=…`, on `/api/vc/keys` or on the pull-payments key endpoint. CSP had `object-src`, `base-uri`, `frame-ancestors` but no `form-action`.
- **Severity** info.
- **Fix** `withNoStore()` applied to every response leaving the two middlewares and to the login and logout responses. `form-action 'self'` added; the only two forms in the tree (`operatorLoginPage.ts`, `activatePage.ts`) post to this origin and there is no `<base>` or `formaction`.
- **Regression test** `tests/security/responseHeadersAndCaching.test.ts`.
- **Commits** red `29fbaf0` (5 failed), fix `dcf044c`. One assertion in the test was corrected in the fix commit: the pull-payments request needs a card with no Durable Object row, otherwise it answers `409` before the header can be observed. The assertion itself did not change.

## 2. Characterization guards (never red)

| Test | Pins |
|---|---|
| `tests/security/workerEnvGuards.test.ts` (`1059f0f`) | the bypass, demo PIN, dev session secret, dev K1 and dev issuer key are all accepted when `WORKER_ENV` is unset, `development`, `staging` or `test`, and all refused under `"production"`; CSRF is enforced under `"production"` even with a signed cookie; `ENVIRONMENT=production` refuses the dev K1 but still yields the dev issuer key |
| `tests/security/vendoredAssets.test.ts` (`78a4148`) | sha256 of both vendored libraries equals the value in `static/js/VENDOR-README.md` |

## 3. Proposed rows for `docs/engineering-campaign/SECURITY-FINDINGS.md`

Not written to that file — it is outside this lane's ownership.

| ID | Severity | Area | Finding | Status | Regression test | Review |
|---|---|---|---|---|---|---|
| E2-1 | high | `middleware/operatorAuth.ts`, `middleware/withOperatorAuth.ts` | Any truthy `__TEST_OPERATOR_SESSION` authorized the operator surface and skipped CSRF (OBS-3) | Fixed `d3a1ce2` | `tests/security/testSessionBypass.test.ts` | APPROVE WITH FOLLOW-UPS (`E2.verdict.md`); follow-ups closed in unit E2b (§7) |
| E2-2 | medium | `handlers/fakeInvoiceHandler.ts`, `utils/fiat-rails/currency.ts` | Fiat rails encoded a payment request for `0.00` or a non-finite amount (OBS-2) | Fixed `0145914` | `tests/security/fakeInvoiceFiatRail.test.ts` | APPROVE WITH FOLLOW-UPS (`E2.verdict.md`); follow-ups closed in unit E2b (§7) |
| E2-3 | low | templates, `static/js/virtual-card-sim.js` | CDN script tags and loader under `script-src 'self'` (OBS-5) | Fixed `fac55b8` | `tests/security/cdnOrigin.test.ts` | APPROVE WITH FOLLOW-UPS (`E2.verdict.md`); follow-ups closed in unit E2b (§7) |
| E2-4 | low | `handlers/operatorLoginHandler.ts` | Open redirect via backslash / tab in the login `return` target; 500 on CR/LF | Fixed `5840797` | `tests/security/operatorLoginRedirect.test.ts` | APPROVE WITH FOLLOW-UPS (`E2.verdict.md`); follow-ups closed in unit E2b (§7) |
| E2-5 | info | `middleware/**`, `index.ts` | No `Cache-Control` on session / key responses; CSP without `form-action` | Fixed `dcf044c` | `tests/security/responseHeadersAndCaching.test.ts` | APPROVE WITH FOLLOW-UPS (`E2.verdict.md`); follow-ups closed in unit E2b (§7) |

## 4. Changes needed outside this lane's ownership

Ordered by what they would let an attacker do.

1. **Bind `RATE_LIMITS`, or make the login limiter fail closed.** `rateLimiter.ts` returns `allowed: true` when the binding is absent and `wrangler.toml:10-12` ships without it. The operator login is a 4-digit PIN with no effective throttle in the deployed configuration; `X-RateLimit-Remaining` is still sent, which reads as if a limit existed. Every other limiter (taps, client-error reports) fails the same way.
2. **Flag production.** See `MIGRATION-WORKER-ENV.md`. Until `WORKER_ENV=production` is set on the production Worker, the demo PIN, the public session secret and the test-session bypass are all live unless the corresponding secrets happen to be set.
3. **One environment predicate.** `keygenerator.ts:15` honours `WORKER_ENV` only; `getUidConfig.ts:27` honours `WORKER_ENV` or `ENVIRONMENT`. `utils/otp.ts` warns and uses the public dev issuer key with no production refusal.
4. **Remaining CDN and inline scripts** (blocked by the CSP, so non-functional today): `handlers/testErrorHandler.ts:60` (`cdn.tailwindcss.com`) and `:64` (inline script), `routes/public.ts:63` (`/nfc-uid`: inline script and `onclick`), `routes/static.ts:48` (`/sw-clear`: inline script). `/test-error` is operator-only; the other two are public.
5. **Caller-chosen claims in issued credentials.** `handlers/credentialHandler.ts:36-43` copies `name`, `role`, `dept`, `level` from the query string into the credential the service signs. A cardholder can obtain a service-signed credential saying `role: Director`. Allow-list or drop.
6. **Identity demo fallback.** **Mitigated by PR #141 (`64def4d`, issue #135).** `handlers/identityHandler.ts:138-152` previously returned `verified: true` (with `demoMode: true`) on any identity-resolution failure; it now fails closed (`verified: false` with the real reason) unless the default-OFF `IDENTITY_DEMO_FALLBACK` flag (`utils/envFlags.ts:31-33`) is explicitly enabled.
7. **Key endpoints open by default.** `routes/public.ts:35` serves K1/K2 for any UID without authentication unless `KEY_ENDPOINTS_AUTH=operator`. Correct for the demo posture; should be `operator` on any deployment with a private issuer key. Owner decision — the default stays off.
8. **Missing timeouts** on `handlers/balanceCheckHandler.ts:26` (Cashu backend) and `handlers/lnurlHandler.ts:201` (CLN REST).
9. **`/operator/logout`** has no CSRF check (`routes/operator.ts:23`). Low; `tests/helpers/virtualCard.ts:284` relies on that.
10. **Stale mirror.** `public/static/js/virtual-card-sim.js` is a tracked copy of the old file and still contains the CDN URL. It is not served — `wrangler.toml` has no `[assets]` binding; scripts come from `static/js/exports.ts` through `/static/js/:file` — but it will mislead the next reader. Re-copy or delete. **Closed in E2b** (`8be9d57`): the mirror is re-synced, scanned by `tests/security/cdnOrigin.test.ts` and held byte-identical by `tests/security/publicMirrorParity.test.ts`. Still open, and outside this lane's files: `AGENTS.md` states that a Wrangler `[assets]` binding serves `public/`, and `wrangler.toml` has none. Either the sentence or the binding should change — a deliberate decision, now safe in both directions.
11. **`@ntag424/crypto`** is pinned to a git tag rather than a commit hash.
12. **`style-src 'unsafe-inline'`** — inline style attributes across the templates; tightening needs a template refactor.
13. **`CARD_INFO_REQUIRE_CMAC` in the `Env` type.** `utils/envFlags.ts` reads the new binding by name (`Reflect.get`) because `types/core.ts` is outside this lane's ownership. The one-line change that restores the pattern of `REPLAY_ENFORCE` and `K1_FRESH`: add `CARD_INFO_REQUIRE_CMAC?: string;` to `interface Env` (`types/core.ts:241`) and read it with `isFlagOn(env.CARD_INFO_REQUIRE_CMAC)`.

## 5. Open risks and follow-ups

- **Deployed configuration is unknown to this lane.** Whether production has `OPERATOR_PIN`, `OPERATOR_SESSION_SECRET`, `ISSUER_KEY` set, and whether any variable named `__TEST_OPERATOR_SESSION` exists, was not checked: no credentials were used and no request was sent to a deployed host. `MIGRATION-WORKER-ENV.md` §4 Step 0 and §6 give the read-only commands and the expected results.
- **Session forgery with the public dev secret** stays possible on any deployment that lacks `OPERATOR_SESSION_SECRET` and is not flagged production. The code change in E2-1 does not address it; only configuration does.
- **Default-deny environment flag** (unset ⇒ production) is the structural fix for OBS-3 and was not attempted: it flips the default for local dev and two test tiers and needs config changes outside this lane.
- **Logout CSRF** is recorded, not changed. The **identity demo fallback** was later mitigated by PR #141 (`64def4d`, issue #135) behind default-OFF `IDENTITY_DEMO_FALLBACK`.
- **Not verified by execution:** the DO and integration tiers under a top-level `WORKER_ENV = "production"`; Wrangler's handling of an `[env.production]` block that reuses the top-level worker name.
- **Flaky assertion — fixed in E2b** (`d10f783`, see §7 F6). Original record:  `tests/e2e/virtual-card.test.ts:144-145` failed in 1 of 3 full unit-tier runs (`expected 'payment' to be 'completed'`). It picks the first history entry with `counter === 1`; `utils/history.ts:48-52` sorts by `created_at` then counter, so when the tap and the callback straddle a timestamp boundary the payment transaction sorts ahead of the tap row. Standalone and in the two reruns it passes. The test's own comment notes the ordering dependence. Fix belongs to whoever owns that file: select the tap row by `status`/`bolt11`, as lines 121-124 already do against the mock namespace.

## 6. Reproducing

```sh
npx vitest run tests/security tests/e2e/virtual-card.test.ts   # 11 files, 122 tests, all green (after E2b)
npx vitest run tests/operatorAuth.test.ts tests/operatorLoginHandler.test.ts tests/fiatRailsCurrency.test.ts
npm run lint && npm run typecheck
npm test && npm run test:do && npm run test:integration
```

Unit E1 removed the build stamp: `npm run lint` passes on a clean checkout
and no sync step is needed before it. The pre-commit hook still regenerates
`static/js/exports.ts`.

Raw red / green outputs: `/root/handoffs/boltcard-campaign-2026-12/evidence/E/`
(`01` … `07`, suffixed `-RED` / `-GREEN`; JSON log lines were filtered from the
later captures).

## 7. Independent review outcome (unit E2b)

**Verdict:** `APPROVE WITH FOLLOW-UPS`
(`reviews/E2.verdict.md`; reviewed range `d5270cc..2e3dcac`, 14 commits,
24 files). The review found the changes "correct, minimal and inside the
security surface they claim" and states that nothing blocks the merge.

**What the reviewer injected and what was killed.** 14 defects were injected
into a scratch copy of the tree (this worktree was never modified). 13 were
effective and every effective one was killed:

| Test | Injected defect | Result |
|---|---|---|
| `testSessionBypass.test.ts` | M1 validator back to truthiness · M2 only the CSRF skip back to truthiness · M13 production guard removed | 26 failed / 2 passed · 13 failed · 2 failed — caught |
| `fakeInvoiceFiatRail.test.ts` | M3 sub-cent refusal removed · M4 non-finite / non-positive refusal removed · M5 `getBtcPrice` accepts `Infinity` again | 3 · 3 · 1 failed — caught |
| `responseHeadersAndCaching.test.ts` | M6 open key endpoint without `no-store` · M7 login success and logout without `no-store` · M8 `form-action` removed | 1 · 2 · 1 failed — caught |
| `operatorLoginRedirect.test.ts` | M9 POST back to the `startsWith` check · M15 GET renders the raw `return` | 5 · 1 failed — caught |
| `cdnOrigin.test.ts` | M10 jsDelivr tag reintroduced in a template | 2 failed — caught |
| `vendoredAssets.test.ts` | M12 one byte appended to `vendor-aes-js.js` | 1 failed — caught |
| `cdnOrigin.test.ts` | M11 the stale `public/` mirror (blind spot, no mutation needed) | **not caught** — F3, closed below |

**Follow-ups and where this unit closes them.**

| Review item | Closed by | Commit |
|---|---|---|
| F1 `/card/info` listed as CMAC-authenticated | threat model corrected from measured behaviour (§4, A18 — narrower than the review stated); `CARD_INFO_REQUIRE_CMAC` prepared, default OFF, both configurations tested, today's default pinned | `c7a633d`, `bbfe39a` |
| F2 fiat rail falls back to hard-coded rates | handler-level pin; owner decision with both options (§8); no behaviour change | `8c68e60` |
| F3 CDN scan blind spot | `public/static/js` re-synced, scan extended, parity test | `8be9d57` |
| F4 unversioned immutable stylesheet | embed page stylesheet URL carries the content hash | `15934bf` |
| F5 no-store missing on four cardholder routes | wrapped at route registration, tests extended red first | `f0a30ad` |
| F6 conditional cache reset; flaky assertion | unconditional reset; assertion selects by invoice — reproduced red with a forced second boundary, 20 of 20 runs green | `a0ccaec`, `d10f783` |
| F7 no verdict per checklist item | `THREAT-MODEL.md` §10 | `6596cd9` |
| F8 lint red at the branch tip (build stamp) | resolved by unit E1 before this unit; `npm run lint` passes on a clean checkout | — |
| F9 flaky test | fixed under F6 instead of only registered | `d10f783` |
| F10 `node-fs.d.ts` ambient declaration · F11 unstated behaviour changes | recorded by the review as acceptable / benign; unchanged | — |

**What the review changed in this document.** F1 showed that one control was
described as stronger than the code. The `/card/info` rows are now written
from measured behaviour, and the same measurement is the characterization
test.

**Not independently reviewed.** The red runs behind this unit's own commits
are this unit's: recorded in the commit messages and in
`evidence/E/e2b-*-RED.log`, not reproduced by a second party.

## 8. Owner decision — the fiat rail prices at a hard-coded rate when the live rates are unavailable

E2 review F2. Not decided in this unit. Recorded here because
`docs/engineering-campaign/SECURITY-FINDINGS.md` is outside this lane's
ownership; the proposed row is at the end of this section.

- **Behaviour (measured, unchanged by this unit).** When `fetchBtcRates()`
  fails, times out after 5 s or gets an unusable payload it returns `null`,
  and `getBtcPrice` answers from `FALLBACK_RATES` (EUR 60 000, USD 65 000, …)
  with a `warn` log (`utils/fiat-rails/currency.ts:26-60`).
  `handlers/fakeInvoiceHandler.ts` then encodes a payable request:
  `GET /api/fake-invoice?amount=10000000&rail=payto&currency=EUR` answers
  `200` with `amount=EUR:6.00` — 10 000 sats at the fallback rate — whether the
  rate source is down or unreachable. Nothing in the response says the rate was
  not live. Pinned by one handler-level test with `fetch` mocked to reject
  (`tests/security/fakeInvoiceFiatRail.test.ts`, "characterizes the open owner
  decision…"). A contrast run with a mocked live rate of 100 000 produced
  `amount=EUR:10.00`, so the pin isolates the fallback table.
- **Why the three "conversion throws" tests do not cover it.** The handler
  refuses when `convertSatsToCurrency` throws or returns a non-finite or
  non-positive value, but that function cannot throw in production because
  `getBtcPrice` falls back first. Those tests pin a defensive branch; this is
  the reachable failure.
- **What is at stake.** The endpoint mints a payment request, not a ledger
  entry (E2-2). A payer who follows the request sends the fallback amount for
  the sats, and the fallback table is a snapshot that drifts from the market.
- **Option 1 — fail closed.** `resolveFiatAmount` answers
  `502 {"status":"ERROR","reason":"Fiat exchange rate unavailable"}` when the
  live rates are unavailable: no payment request, no fallback. Cost: the fiat
  rails are unusable during a rate-source outage or from an environment without
  egress to it.
- **Option 2 — mark the rate.** Keep the `200` and add
  `rateSource: "live" | "fallback"` to the JSON so the caller can refuse or
  warn. Cost: every consumer of `/api/fake-invoice` must read the field; one
  that ignores it is no better off than today.
- **Option 3 — keep as is.** Accept that the fakewallet prices at a snapshot
  during an outage; the `warn` log is the only record.

Consideration for whoever decides, not a decision: the fallback suits a demo
wallet and does not suit anything that settles real value; of the two changes,
option 2 is the smaller one and option 1 the safer one.

Proposed row for `docs/engineering-campaign/SECURITY-FINDINGS.md`:

| ID | Severity | Area | Finding | Status | Regression test | Review |
|---|---|---|---|---|---|---|
| E2-6 | low | `utils/fiat-rails/currency.ts`, `handlers/fakeInvoiceHandler.ts` | Fiat rails answer `200` with a payable request at a hard-coded stale rate when the live rates are unavailable; the response carries no marker | owner decision (fail closed / mark the rate / keep); behaviour unchanged | `tests/security/fakeInvoiceFiatRail.test.ts` (characterization, never red) | pending |
