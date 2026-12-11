# SECURITY-FINDINGS — campaign log

Audit of record for the tap/withdraw crypto and LNURL flow: `docs/security-audit-2026-11-13.md`
(fixed #12 and #9; owner-decision items #20, #10, #18, #13 behind default-OFF flags; #19 accepted;
#4 contained). That posture is not changed by this campaign.

This file logs what the campaign finds. Every confirmed defect gets: a minimal local regression test,
a severity, a root cause, a fix, an independent review, and proof that existing behaviour is intact.
A passing scanner is not evidence of security.

Severity scale: `critical` (direct loss of funds or unauthenticated privileged write) · `high` ·
`medium` · `low` · `info` (hardening, documentation).

Detail per finding: `evidence/E/SECURITY-REVIEW.md` and `evidence/E/THREAT-MODEL.md` (unit E2),
`evidence/B/ORACLE-MATRIX.md` (unit B1/B2), `evidence/REVIEWS.md` (independent reviews).

## Findings

"Review" is the independent review state; a finding counts as closed only when that review
returned APPROVE or APPROVE WITH FOLLOW-UPS.

| ID | Severity | Area | Finding | Status | Regression test | Review |
|---|---|---|---|---|---|---|
| E2-1 | high | `middleware/operatorAuth.ts`, `middleware/withOperatorAuth.ts` | Any truthy `__TEST_OPERATOR_SESSION` binding — a string such as `"1"` is the only shape a Wrangler variable can carry — authorized every operator route and switched CSRF off whenever `WORKER_ENV` is not `"production"`. Top-up creates balance out of nothing. Needs the binding to exist; the repository config does not set it and the deployed configuration was not inspected. | Fixed `d3a1ce2` (merged `ed17c64`): the binding must be a well-formed session object; both sites share one predicate | `tests/security/testSessionBypass.test.ts` (26 failing cases before the fix) | APPROVE WITH FOLLOW-UPS — 14 injected defects killed; follow-ups are unit E2b (`reviews/E2.verdict.md`) |
| E2-2 | medium | `handlers/fakeInvoiceHandler.ts`, `utils/fiat-rails/currency.ts` | Fiat rails encoded a payable `payto` / UPI / SPAYD request for `0.00` (any amount under one cent, reachable by anyone) or for a non-finite amount; a rate-source failure was swallowed and produced a zero-amount request. The outbound call is one constant URL with a 5 s timeout and carries no card or operator data. | Fixed `0145914` (merged `ed17c64`): 502 when the rate is unavailable or invalid, 400 when the amount rounds to zero; the Lightning rail is unchanged | `tests/security/fakeInvoiceFiatRail.test.ts` | APPROVE WITH FOLLOW-UPS — 14 injected defects killed; follow-ups are unit E2b (`reviews/E2.verdict.md`) |
| E2-3 | low | three templates, `static/js/virtual-card-sim.js` | jsDelivr and Tailwind CDN script tags plus a CDN fallback loader under `script-src 'self'` (OBS-5). Blocked by the CSP, so dead code — but the bulk-wipe QR code never rendered and the embedded virtual card had no AES library at all. | Fixed `fac55b8` (merged `ed17c64`): vendored same-origin scripts only; a scan test fails on any non-self script origin | `tests/security/cdnOrigin.test.ts` | APPROVE WITH FOLLOW-UPS — 14 injected defects killed; follow-ups are unit E2b (`reviews/E2.verdict.md`) |
| E2-4 | low | `handlers/operatorLoginHandler.ts` | Open redirect after a real login: `/\evil.example` and `/<TAB>/evil.example` passed the `return` check (browsers normalise both); `/<LF>` reached `Headers.append` and produced a 500. | Fixed `5840797` (merged `ed17c64`): same-origin resolution with control-character and backslash refusal | `tests/security/operatorLoginRedirect.test.ts` | APPROVE WITH FOLLOW-UPS — 14 injected defects killed; follow-ups are unit E2b (`reviews/E2.verdict.md`) |
| E2-5 | info | `middleware/**`, `index.ts` | Operator pages, the login 302 that carries the session cookie and both key-material endpoints had no `Cache-Control`; the CSP had no `form-action`. | Fixed `dcf044c` (merged `ed17c64`): `Cache-Control: no-store` on every response leaving the two auth middlewares and on login/logout; `form-action 'self'` | `tests/security/responseHeadersAndCaching.test.ts` | APPROVE WITH FOLLOW-UPS — 14 injected defects killed; follow-ups are unit E2b (`reviews/E2.verdict.md`) |
| OBS-7 / B-F10 | medium | `utils/bolt11.ts` | The BOLT 11 decoder hashed the message twice in signature recovery and did not zero-pad the data part, so the recovered payee was wrong and signature validation could never succeed; tags 5 and 9 were mislabelled. Display and decode API only — no authorization decision used it; withdrawal amount parsing was unaffected. | Fixed `cfc82f5` (merged `eaf32e5`); the known-defect pins now assert the published invoice values | `tests/conformance/bolt11PublishedKat.test.ts` | APPROVE WITH FOLLOW-UPS — scratch-copy mutants all killed; follow-ups are unit B2b (`reviews/B2.verdict.md`) |
| OBS-4 | low | `boltCardHelper.ts`, `handlers/lnurlwHandler.ts`, `handlers/identifyCardHandler.ts`, `handlers/fetchBoltCardKeys.ts` | A 16-character `c=` with one non-hex character answered 500 instead of the 400 the all-non-hex case already gets (audit #9's class, on paths its regression test did not reach). | Fixed `13a2cce`, `f5e57f3` (merged `eaf32e5`); operator handlers keep their 403 contract | `tests/conformance/sunNegatives.test.ts` | APPROVE WITH FOLLOW-UPS — scratch-copy mutants all killed; follow-ups are unit B2b (`reviews/B2.verdict.md`) |
| OBS-6 | low | `tests/crypto-fuzz.test.ts` | Four "HTTP rejects …" tests accepted a 200, so they passed when the tap was ACCEPTED. | Fixed `fc60e72` (merged `eaf32e5`): exact status per case | the changed tests themselves; 21 of 21 injected mutants in `@ntag424/crypto` are killed by the conformance suite | APPROVE WITH FOLLOW-UPS — scratch-copy mutants all killed; follow-ups are unit B2b (`reviews/B2.verdict.md`) |

| C2R-1 | high | `handlers/activateCardHandler.ts` | The operator activation form (`POST /activate/form`, `/experimental/activate/form`; operator session and CSRF) resets replay protection unconditionally, which deletes the tap claims. On a live version-1 fakewallet card nothing else changes, so a recorded callback settles a second time: balance 1000, tap settles 100 to 900, replay 409, activation form 201, the same callback 200 and balance 800. Pre-existing on main; found and reproduced by the independent review of C2. | Open — fix unit C2c (ledger finding 9) | none yet (C2c writes it failing first) | found by the review of C2 (`reviews/C2.verdict.md`) |
| C2R-2 | medium | `handlers/lnurlwHandler.ts` (step 1), `handlers/cardDashboardHandler.ts`, `handlers/cardBatchHandler.ts` | Since `1e63ea2` terminate keeps the tap claims, but the dashboard and batch reprovision paths deliver new keys without resetting them. A card then written with the new keys whose counter restarts has every tap refused with "Tap already claimed" until its counter passes the old high-water mark. Introduced by the ledger F3 fix; the reproduction simulates a restarted counter, which no hardware run has confirmed. | Open — fix unit C2c | none yet (C2c writes it failing first) | found by the review of C2 |
| C2R-3 | low | `handlers/lnurlHandler.ts`, `handlers/lnurlwHandler.ts` | The lifecycle gates compare against two literal states, so an unknown state — one planted through `/import-state`, which binds `card_state.state` verbatim — settles, and a callback response without a state field also settles. | Open — fix unit C2c (one allow-list predicate) | none yet | found by the review of C2 |

## Needs the owner (cannot be closed by the campaign)

The campaign holds no Cloudflare credentials and sent no request to a deployed host, so the
deployed configuration is unknown. Each item states the check.

| ID | Severity if unmitigated | Item | Check the owner can run (read-only) |
|---|---|---|---|
| OWNER-1 | high | **Operator login has no effective throttle in the repository's deploy config.** `wrangler.toml` declares no `RATE_LIMITS` binding and `rateLimiter.ts` returns `allowed: true` when the binding is absent, while still sending `X-RateLimit-Remaining`. The PIN is 4 digits. Whether production has the binding from an earlier deploy is unknown. | Confirm whether the production Worker has a `RATE_LIMITS` KV binding. Campaign follow-up regardless: make the limiter fail safe and evaluate Cloudflare's native rate-limiting binding (queued as a unit). |
| OWNER-2 | high | **Production is not flagged in the repository's deploy config.** Neither `wrangler.toml` block sets `WORKER_ENV`, so three guards fail open unless the variable is supplied out of band: the test-session bypass (E2-1's residual), the public deterministic dev issuer key (`getUidConfig.ts`), and the public dev session secret. With `OPERATOR_SESSION_SECRET` unset, operator session cookies are signed with a constant that is public in this repository and can be forged. | For the production Worker: confirm that `OPERATOR_PIN`, `OPERATOR_SESSION_SECRET` and `ISSUER_KEY` are set, that no variable named `__TEST_OPERATOR_SESSION` or `__TEST_…` exists, and whether `WORKER_ENV` is set. Migration plan with the exact steps: `evidence/E/MIGRATION-WORKER-ENV.md`. |
| OWNER-3 | medium | **Verifiable credentials sign caller-chosen claims.** `handlers/credentialHandler.ts` copies `name`, `role`, `dept`, `level` from the query string into the credential the service signs, so any cardholder can obtain a service-signed credential saying `role: Director`. Demo feature; allow-list or drop. | Decide whether credentials are more than a demo. |
| OWNER-4 | medium | **Identity demo fallback.** `handlers/identityHandler.ts` answers any identity-resolution failure with a demo profile (`demoMode: true`) that a consumer reading only `verified` accepts. | Decide whether the identity page is more than a demo. |
| OWNER-5 | medium (existing audit #20) | Key-material endpoints serve K1/K2 for any UID unless `KEY_ENDPOINTS_AUTH=operator`. Default stays off (owner decision, audit of record). | Decide per deployment. |
| OWNER-7 | medium | **`/card/info` is not CMAC-authenticated.** `handlers/cardDashboardHandler.ts` resolves the card with `skipCmac: true`, so any previously observed `p` (every old counter still decrypts to the UID) plus any even-length hex `c` reads the card's balance, history, analytics and state. Found by the independent review of E2 (its F1); the threat model had listed the route as CMAC-authenticated. | Decide: require the CMAC for balance and history, or withhold them when `cmac_validated` is false. Unit E2b prepares both behind the default-OFF flag `CARD_INFO_REQUIRE_CMAC` and corrects the threat model. |
| OWNER-8 | low | **Fiat rails fall back to hard-coded exchange rates.** A rate-source failure or 5 s timeout is swallowed in `utils/fiat-rails/currency.ts` and the request is answered with a payable amount at a fixed stale rate. Found by the independent review of E2 (its F2). | Decide: 502 when live rates are unavailable, or a visible `rateSource: "fallback"` marker. Unit E2b pins today's behaviour and writes the options; it does not change them. |
| OWNER-9 | medium | **`docs/card-lifecycle-design.md` Q4 still recommends resetting the counter and the taps on termination**, the opposite of the merged behaviour (ledger F3 fix `b892b58`), and the AGENTS.md lifecycle section describes neither. Decide the rule; unit C2c writes the proposed replacement text to `evidence/C/DOC-PROPOSALS.md`. | Read Q4 of the design document against `evidence/C/FINDING-3.md`. |
| OWNER-10 | low | **`AGENTS.md` has drifted from the code in five places; every later lane loads it as the convention source.** (1) It says the card index has a 7-day TTL; the code uses 90 days (`CARD_INDEX_TTL`, `utils/constants.ts:11`). (2) It says `getUidConfig()` falls back to deterministic keys whenever no DO config exists and lists it under graceful degradation; since `95d3cfd` a DO `/get-config` error throws and every caller must answer 5xx — only a missing row falls back. (3) The "Lint gotcha" section says `lint:build-info` compares `BUILD_REVISION` with `git rev-parse`; the stamp is gone and the revision is injected with `--define`. (4) The `lint:static-script` description predates the page-shell audit. (5) It describes a Wrangler `[assets]` binding and a `public/` mirror that `wrangler.toml` does not have. | Owner approval is needed for each edit; units E1, E1b and C3b recorded the proposed wording. |
| OWNER-11 | low | **A card configured with `payment_method: "cashu"` that also carries a stale `proxy.baseurl` changes destination at rollout**: today it is relayed to `proxy.baseurl` with 200; after `c10425b` it goes to `cashu.backend_url` (the documented intent). Such rows can only exist if a set-config body carried both keys. Found by the independent review of C3b. | Read-only audit of `card_config` for rows holding both keys before this branch is deployed. |
| OWNER-6 | low | `style-src 'unsafe-inline'` and three inline scripts in `handlers/testErrorHandler.ts`, `routes/public.ts` (`/nfc-uid`), `routes/static.ts` (`/sw-clear`). Blocked today for scripts by the CSP; tightening needs a template refactor. | — |

## Follow-ups queued inside the campaign

| Item | Where | Unit |
|---|---|---|
| Logout has no CSRF check | `routes/operator.ts` | E follow-up |
| No timeout on two outbound requests (Cashu balance check; CLN REST pay) | `handlers/balanceCheckHandler.ts`, `handlers/lnurlHandler.ts` | B3 (CLN REST), E follow-up (balance check) |
| Login limiter fails open without a KV binding; evaluate a native rate-limiting binding and an always-on per-isolate backstop | `rateLimiter.ts` | E5 |
| Stale tracked copy `public/static/js/virtual-card-sim.js` still contains a CDN URL (not served) | `public/static/js/` | E follow-up (re-copy or delete) |
| `@ntag424/crypto` is pinned to a git tag; the lockfile records the commit and an integrity hash | `package.json`, `pnpm-lock.yaml` | E3 |
| Flaky unit-tier assertion `tests/e2e/virtual-card.test.ts:144-145` (1 of 3 full runs; ordering dependence on a timestamp boundary) | `tests/e2e/virtual-card.test.ts` | A follow-up |
| Flaky browser assertion FLAKY-1 (operator card-audit visibility sampled once) | `tests/e2e/operator-ui.spec.ts` | D1 |
| Stale tracked mirror `public/static/js/` differs from `static/js/` and still contains a CDN loader; the CDN scan does not cover it; `AGENTS.md` describes an `[assets]` binding that `wrangler.toml` does not have | `public/static/js/`, `tests/security/cdnOrigin.test.ts` | E2b (mirror re-sync + parity test + scan); AGENTS.md via the approval-gated proposal |
| Embedded virtual-card page links the immutable one-year stylesheet without a cache-buster | `templates/virtualCardPage.ts` | E2b |
| `no-store` missing on `/card/info`, `POST /login`, `/api/credential`, `/api/balance-check` | `routes/public.ts`, `routes/api.ts` | E2b |
| One shared operator PIN: every operator is the same principal and can act on any shift or card | `middleware/operatorAuth.ts` | owner decision recorded in the threat model (E2b) |
| A card first provisioned during a KV outage never enters the card index; the gap is accepted (DECISION-REINDEX.md, Option C) and the affected UIDs cannot be recovered from telemetry because Workers Logs are off | `card/index.ts`, `POST /operator/cards/repair` | owner decision recorded by C3b; cheapest mitigation proposed: let repair accept a `uids[]` list |
| Step 1 persists an activation or discovery write before the card config read can fail, for `keys_delivered`, `pending`, `new` and `legacy` cards; no counter advances and no tap row is written | `handlers/lnurlwHandler.ts` (`resolveCardVersion` before the config read) | C2c area; record only |
| Flaky unit-tier assertion `tests/e2e/virtual-card.test.ts:144-145` (timestamp-order dependence) | `tests/e2e/virtual-card.test.ts` | E2b |

## Observations (triage history)

| ID | Observed | Outcome |
|---|---|---|
| OBS-1 | Browser test suite defaulted to the production base URL and performs financial operations | **Resolved in 6fd6ba1**: unset, empty or malformed target, or a non-loopback host without `PLAYWRIGHT_ALLOW_REMOTE=1`, refuses before any test runs. Independently reviewed with unit A1. |
| OBS-2 | Fake-invoice handler calls an external currency-conversion service | **Closed as E2-2.** |
| OBS-3 | Development defaults (public dev issuer key, demo PIN, test-session bypass) keyed on `WORKER_ENV` | **Partly closed as E2-1**; characterization tests pin today's behaviour (`tests/security/workerEnvGuards.test.ts`); the structural fix is OWNER-2. |
| OBS-4 | 500 for a 16-character `c=` with one non-hex character | **Closed** (B2). |
| OBS-5 | CDN script tags and loader under `script-src 'self'` | **Closed as E2-3.** |
| OBS-6 | Permissive status assertions in the crypto tests | **Closed** (B2). |
| OBS-7 | BOLT 11 double hashing and missing padding | **Closed** (B2). |
