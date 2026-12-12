# THREAT-MODEL — Boltcard Cloudflare Worker

Lane E2, branch `campaign/E2-threat-model`, base `d5270cc`. Defensive model of
the Worker as it exists after this lane's fixes. Audit of record for the tap /
withdraw crypto and the LNURL flow: `docs/security-audit-2026-11-13.md`; this
document does not re-judge it and does not change its default-OFF posture flags.

Rule for reading this file: a control marked **control** exists in code and was
read; **fixed** was changed by this lane with a regression test; **open** is a
known gap, listed with its owner in `SECURITY-REVIEW.md`.

Unit E2b (follow-ups of the independent review, `reviews/E2.verdict.md`)
corrected one control that this document stated wrongly: `/card/info` is not
CMAC-authenticated (§4, §6 A18). §10 adds a verdict for every checklist item
of the original brief. Posture flags are unchanged: `CARD_INFO_REQUIRE_CMAC`
ships default OFF.

## 1. Assets

| Asset | Where | Why it matters |
|---|---|---|
| Card keys K0–K4, per version | derived from `ISSUER_KEY`; served by key endpoints | possession of K1/K2 lets anyone forge taps for that card |
| Issuer key | secret `ISSUER_KEY` (or public dev `0000…0001`) | derives every card's keys |
| Card balance / ledger | Durable Object per card (SQLite), one instance per UID | money; all debit/credit paths are inside the single-threaded DO |
| Replay counter / bolt11 claim | same DO | first-callback-wins claim prevents double spend (audit of record) |
| Operator session | `op_session` HMAC cookie, 12 h, `HttpOnly; SameSite=Strict; Secure` on https | full control: top-up (creates balance), terminate, wipe, batch |
| Operator PIN | secret `OPERATOR_PIN`, 4+ digits, constant-time compare | only factor for the operator role |
| Session secret | secret `OPERATOR_SESSION_SECRET` | public dev fallback when unset and not flagged production |
| Cardholder profile / enrollment / Nostr pairing | KV `UID_CONFIG` (`card_nostr:<uid>`, identity records) | personal data, linked to a card UID |
| Audit log, shift summaries | KV (`audit_log:`, `shift:`) | financial reporting |
| VC issuer signing keys | KV `vc_issuer_keys` | the service's attestation identity (did:key) |
| Rate source | `GET https://api.coinbase.com/v2/exchange-rates?currency=BTC` | fiat-rail amounts |

## 2. Actors

Internet client (no credentials) · cardholder with an NTAG 424 card · wallet /
POS speaking LNURL-withdraw and LNURL-pay · operator with the PIN · deployed
configuration (vars and secrets, treated as an actor because it can switch
controls off) · third parties: Coinbase, the operator's CLN node, proxy and
Cashu upstreams, LNURL-pay providers, Nostr relays.

## 3. Trust boundaries

| # | Boundary | What crosses it | Control on the Worker side |
|---|---|---|---|
| TB1 | card → reader / wallet | NDEF URL with `p` (AES-ECB of UID+counter under K1) and `c` (CMAC under K2) | SUN verification; audit of record |
| TB2 | Internet → Worker | any HTTP request | route auth map (§4), `withHostPinning` (default open), scan-pattern 404, rate limit (**open**, §6 A3) |
| TB3 | wallet / POS → Worker | LNURL-withdraw callback, LNURL-pay callback | k1 = c convention, atomic bolt11 claim |
| TB4 | cardholder browser → Worker | `p`/`c` from Web NFC | CMAC via `resolveCardIdentity`; advisory on `/card/info` by default (§4) |
| TB5 | operator browser → Worker | PIN, session cookie, CSRF header | `requireOperator`, `withOperatorAuth` double-submit |
| TB6 | Worker → storage | KV and DO calls | DO is single-threaded per card; KV eventual |
| TB7 | Worker → third parties | outbound `fetch` | §5 |
| TB8 | configuration → code | env bindings | **open**: fail-open defaults gated on `WORKER_ENV` (§6 A1–A3) |
| TB9 | browser → page scripts | HTML + `<script>` | CSP `script-src 'self'`, vendored libraries (§6 A11) |

## 4. Entry points and the auth they require

Read from `routes/*.ts` and `index.ts`.

| Class | Routes | Mechanism |
|---|---|---|
| Card surface (host-pinnable) | `GET /?p&c`, `/boltcards/api/v1/lnurl/cb*`, `/lnurlp/cb` | CMAC or deferred-to-upstream; `ALLOWED_HOSTS` default OFF |
| Key material, **open by default** | `GET /api/vc/keys?uid=` (`routes/public.ts:35`), `ALL /api/v1/pull-payments/:id/boltcards` (`routes/api.ts:18`) | `withKeyEndpointAuth`: `"operator"` only if `KEY_ENDPOINTS_AUTH=operator` |
| Operator session | `/operator/pos*`, `/operator/cards*`, `/operator/topup*`, `/operator/refund*`, `/operator/reconciliation*`, `/operator/void*`, `/operator/health/data`, `/operator/pos/menu`, `/api/keys`, `/api/bulk-wipe-keys`, `/api/identify-card`, `/api/identify-issuer-key`, `/api/debug/virtual-card-keys`, `/api/pos/menu`, `/api/receipt/:txnId`, `/debug`, `/test-error`, `/experimental/activate*`, `/experimental/wipe`, `/experimental/bulkwipe`, `/experimental/analytics*` | `withOperatorAuth`: session + CSRF double-submit on mutating methods |
| Operator session lifecycle | `GET|POST /operator/login`, `POST /operator/logout` | none by design; PIN checked in constant time; logout has no CSRF check |
| Card tap (CMAC) | `/api/card/lock`, `/api/card/reactivate`, `/api/balance-check`, `/api/verify-identity`, `/api/identity/profile`, `/api/credential`, `/api/pair-nostr`, `/api/unpair-nostr`, `/2fa` | `resolveCardIdentity` / `validateCardTap`: a failed CMAC is `403` |
| Card dashboard — **possession of a past `p`, CMAC not verified** | `GET /card/info` (`handlers/cardDashboardHandler.ts`) | `resolveCardIdentity` with `skipCmac: true`, so the failed CMAC is not the gate. Measured (`tests/security/cardInfoCmac.test.ts`): a card that is **not terminated** is still refused with `403` unless some key version in the scan window validates `c` (`detectCardVersion`); a tap signed with an **older** key version is answered in full although the configured key no longer matches; a **terminated** card answers `200` with its balance for any past `p` plus any even-length hex `c`. `reactivationAvailable` is the only field gated on `cmac_validated`. **OWNER DECISION** — §6 A18; `CARD_INFO_REQUIRE_CMAC` (default OFF) prepares the fix |
| Unauthenticated | `/status`, `/api/fake-invoice`, `/api/decode`, `/api/client-error`, `/login`, static assets, pages, `/nfc-uid`, `/sw-clear` | none |

Response hardening on every path: `X-Content-Type-Options: nosniff`,
`X-Frame-Options: DENY`, `Referrer-Policy: strict-origin-when-cross-origin`,
`Permissions-Policy: camera=(), microphone=(), geolocation=()`, CSP
`default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self'; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'`.
Session- and key-bearing responses now carry `Cache-Control: no-store`
(**fixed**), and so do the four cardholder routes that carry balance, tap
history or a signed credential — `GET /card/info`, `POST /login`,
`GET /api/credential`, `POST /api/balance-check` (**fixed**, E2b).

## 5. Outbound requests and privacy classification

| Destination | Trigger | Data sent | Classification |
|---|---|---|---|
| Coinbase exchange rates (`utils/fiat-rails/currency.ts`) | fiat rail of `/api/fake-invoice`; cached 5 min; `AbortSignal.timeout(5000)` | constant URL, no headers, no body, no amount, no currency, no UID | non-sensitive metadata (egress IP, timing); pinned by `tests/security/fakeInvoiceFiatRail.test.ts` |
| CLN REST (`handlers/lnurlHandler.ts:201`) | clnrest cards | invoice, amount, node credentials | payment data, first-party node |
| Proxy / Cashu upstream (`handlers/proxyHandler.ts`) | proxy and cashu cards | `p`, `c`, body, `X-BoltCard-UID`, selected request headers | card identifiers; HTTPS enforced, `redirect: "manual"`, header allow-lists; operator-configured |
| Cashu backend (`handlers/balanceCheckHandler.ts:26`) | balance check | `p`, `c` | card identifiers; no explicit timeout (outside ownership) |
| LNURL-pay providers (`utils/lightningAddress.ts`) | POS cards | amount, callback URL | payment data |
| Nostr relays `wss://relay.damus.io`, `wss://nos.lol` (`utils/nostrRelay.ts`) | VC issue for a paired card | pubkey of the paired npub | identity linkage metadata; 5 s timeout, 1 h KV cache |

Browser-side data: `op_session` (HttpOnly), `op_csrf` (readable by same-origin
scripts by design of the double-submit pattern), `virtual_boltcard` in
localStorage holding a virtual card's K1/K2 (development tool).

Logs: `index.ts:78-83` logs the client IP (`CF-Connecting-IP`) at `info` on
every request and handlers log `uidHex`. Workers Logs ingestion is disabled
account-wide at present; if it is re-enabled, budget for IP and UID retention.

## 6. Abuse cases

| # | Abuse case | Control | Status |
|---|---|---|---|
| A1 | Operator access through the test-session binding | shape validation in `getTestOperatorSession`; ignored when `WORKER_ENV=production` | **fixed** (E2-1); root cause — the flag is unset — **open** (OBS-3) |
| A2 | Forged `op_session` cookie signed with the public dev secret | requires `OPERATOR_SESSION_SECRET`; enforced only under `WORKER_ENV=production` | **open** — see `MIGRATION-WORKER-ENV.md` §4 Step 0 |
| A3 | Online PIN brute force | `checkRateLimit` on `/operator/login` | **open** — `RATE_LIMITS` is not bound (`wrangler.toml:10-12`), so the limiter fails open; 4-digit PIN |
| A4 | CSRF on operator mutations | double-submit `op_csrf` vs `X-CSRF-Token`, timing-safe; skipped only for a valid test session | **control**; `/operator/logout` unprotected (low) |
| A5 | Open redirect after a valid login | `sanitizeReturnUrl` on GET and POST | **fixed** (E2-4) |
| A6 | Tap replay / double spend | atomic bolt11 claim, counter advance | **control** (audit of record); `REPLAY_ENFORCE` default OFF by decision |
| A7 | Key disclosure for any UID | `KEY_ENDPOINTS_AUTH=operator` | **open by decision** — a UID is public to anyone who has seen the card; with a private `ISSUER_KEY` this endpoint is a key oracle |
| A8 | Zero-amount or non-finite fiat payment request | fiat rail fails closed (502 / 400, no `pr`) | **fixed** (E2-2) |
| A9 | SSRF through configured URLs | HTTPS-only proxy, operator-configured targets, `redirect: "manual"`, header allow-lists | **control**; missing timeouts on two paths (outside ownership) |
| A10 | Markup injection | `rawHtml` auto-escapes interpolations, zero-`innerHTML` lint, `jsString` for JS contexts | **control**; `style-src 'unsafe-inline'` remains |
| A11 | Third-party script supply chain | same-origin vendored libraries, sha256 pins, no CDN origins | **fixed** (E2-3); three inline/CDN pages remain outside `templates/` (outside ownership); the `public/static/js` mirror is byte-identical to `static/js` and parity-tested (**fixed**, E2b F3) |
| A12 | Caching of key-, session- or balance-bearing responses | `Cache-Control: no-store` via `withNoStore` | **fixed** (E2-5; four cardholder routes added in E2b F5) |
| A13 | Resource exhaustion through unauthenticated endpoints | rate limit | **open** (same cause as A3); `/api/fake-invoice` is unauthenticated and can trigger one outbound rate call per isolate per 5 min |
| A14 | Identity "verified" for an unknown card | `GET /api/verify-identity` fails closed (`verified: false`) unless `IDENTITY_DEMO_FALLBACK` is explicitly enabled (`handlers/identityHandler.ts:138-152`, `utils/envFlags.ts:31-33`) | **mitigated** by PR #141 (`64def4d`, issue #135) — default-OFF flag; demo fallback returns `verified: true, demoMode: true` only when `IDENTITY_DEMO_FALLBACK` is set |
| A15 | Service signs caller-chosen role claims | none — `name`, `role`, `dept`, `level` query params are copied into the VC (`handlers/credentialHandler.ts:36-43`) | **open** — attestation integrity of the demo VC feature |
| A16 | Host header reflected into origin-derived URLs | `ALLOWED_HOSTS` default OFF | **open**, low — bounded by the account host binding |
| A17 | Replay of the fiat conversion against a hostile rate source | fixed URL, non-finite rates rejected, result must be positive and ≥ 0.01 | **fixed** (E2-2) |
| A18 | Balance, state and history of a card read without proving possession of it | `/card/info` does not gate on the CMAC (`skipCmac: true`, §4). Not terminated → `403` unless some key version validates `c`; older-version tap → `200` in full; **terminated → `200` with the balance for a past `p` plus any even-length hex `c`**. History and analytics are empty on the terminated path by construction. Every answer is `no-store` (**fixed**, E2b F5) | **OWNER DECISION** — below. `CARD_INFO_REQUIRE_CMAC` default OFF |

**A18 — owner decision, not decided in this unit.** A `p` value is static per
counter and is broadcast by the card in every NDEF URL, so "possession of a
past `p`" is true for anyone who has ever relayed the card's URL.

- *Keep today's behaviour* — `CARD_INFO_REQUIRE_CMAC` unset. A cardholder
  whose card was terminated can still look up its (refundable) balance and
  state from an old scan; so can anyone who ever saw one `p` of that card.
- *Option 1 — require the CMAC* — `CARD_INFO_REQUIRE_CMAC` set to `1`, `true`,
  `on` or `enforce` (`utils/envFlags.ts`). A failed CMAC answers
  `403 {"status":"ERROR","reason":"CMAC validation failed"}`: the refusal this
  endpoint already gives for a card that is not terminated and every other
  card endpoint gives. Balance, history and analytics are withheld whole.
  Prepared and tested in unit E2b (`tests/security/cardInfoCmac.test.ts`);
  the flip is a binding, not a code change. Consequence: a terminated card is
  answered only for a current valid tap, and a tap signed with keys from
  before a re-key is refused.
- *Option 2 — withhold in a partial answer* — keep `200` with the state and
  the non-financial fields, and return `balance: null`, `history: []`,
  `analytics: null` when the CMAC fails. Not prepared:
  `static/js/card-dashboard.js:45` renders a missing balance as
  `0 <currency>`, so the cardholder would read "balance gone"; it needs a
  change outside this lane and has no response shape today.

Today's default is pinned by 13 characterization tests so that the flip is a
deliberate change.

## 7. Third-party code

| Component | Version / provenance | Risk and control |
|---|---|---|
| `static/js/vendor-aes-js.js` | aes-js 3.1.2, MIT, sha256 `579277f6…9bf103d` | served same-origin; digest pinned by `tests/security/vendoredAssets.test.ts` |
| `static/js/vendor-qrcodejs.js` | qrcodejs 1.0.0, MIT, sha256 `c541ef06…8484f36` | same |
| `aes-js` | 3.1.2 (dev dependency, server-side crypto helpers in tests) | pinned |
| `@noble/hashes` / `@noble/secp256k1` | 2.5.0 / 3.2.0 | exact pins; hash injection requirement documented in AGENTS.md |
| `@ntag424/crypto` | git dependency at tag `v1.4.0` | tag, not commit hash — a moved tag would be silently accepted (outside ownership) |
| `@scure/base`, `itty-router`, `valibot` | `^1`, 5.0.24, `^1.6.0` | no script delivered to browsers |
| CI | `.github/workflows/gitleaks.yml` present | no lockfile-integrity or dependency-vulnerability gate observed; token permissions described in §10 row 18 |

Vendored digests are checked by a unit test, not at build time; the registry
ETag is computed from the file as it is, so a modified file still ships — the
test is what stops it.

## 8. Severity for this lane's defects

Scale from `docs/engineering-campaign/SECURITY-FINDINGS.md`. Likelihood and
difficulty are this lane's judgement, stated with the reasoning.

| ID | Defect | Severity | Likelihood | Difficulty | Status |
|---|---|---|---|---|---|
| E2-1 | Any truthy `__TEST_OPERATOR_SESSION` authorizes the operator surface and skips CSRF | high — unauthenticated privileged write (top-up creates balance, terminate, wipe) if the binding is present; the deployed config does not set it | low — needs a binding of that name; a string value was enough | none — every request is an operator | fixed, `tests/security/testSessionBypass.test.ts` |
| E2-2 | Fiat rail answers `200` with a payable request for `0.00` (sub-cent amounts, any rate) or a non-finite amount | medium — wrong amount presented as a payment request; the ledger is not debited by this endpoint | medium — `amount=1` msat reproduces it on every rail, no credentials | trivial | fixed, `tests/security/fakeInvoiceFiatRail.test.ts` |
| E2-3 | Four script tags and one loader point at `cdn.jsdelivr.net` / `cdn.tailwindcss.com` under `script-src 'self'` | low — blocked by the CSP today; dead code that would become live if the CSP were relaxed | n/a | n/a | fixed, `tests/security/cdnOrigin.test.ts` |
| E2-4 | `return` target `/\\evil.example`, `/\t/evil.example` passes the `startsWith("/") && !startsWith("//")` check; CR/LF variants return `500` | low — phishing of an operator who has just entered a valid PIN on the real page | low-medium — needs the operator to follow a crafted link and log in | low | fixed, `tests/security/operatorLoginRedirect.test.ts` |
| E2-5 | No `Cache-Control` on session / key responses; CSP without `form-action` | info | n/a | n/a | fixed, `tests/security/responseHeadersAndCaching.test.ts` |

## 9. Cross-references

- `docs/security-audit-2026-11-13.md` — audit of record (#9, #10, #13, #18, #20); posture unchanged here.
- `docs/engineering-campaign/SECURITY-FINDINGS.md` — OBS-2, OBS-3, OBS-5 are this lane's E2-2, E2-1/A1–A3, E2-3; OBS-4 and OBS-6 belong to lane B2 and are not touched.
- `docs/engineering-campaign/evidence/B/ORACLE-MATRIX.md` — crypto conformance; no overlap with this lane's changes.
- `docs/KEY-RECOVERY.md` — decommissioned-service recovery; unaffected.
- `MIGRATION-WORKER-ENV.md` — the plan that turns the dormant guards on.

## 10. Verdict per checklist item (unit E2b)

One row per item of the original unit E2 brief. "clean" means the item was
checked against the code and nothing was found; anything else names the gap
and where it is tracked. "Measured" rows were executed against the local
in-memory DO with a synthetic card (`evidence/E/e2b-07-factcheck.txt`).

| # | Checklist item | Verdict | Evidence and residual |
|---|---|---|---|
| 1 | Authentication and authorization of every public and privileged route | not clean | §4 read against `routes/*.ts`. Owner decisions: A7 (two key endpoints open by default; measured: K1/K2 and K0–K4 for any UID, no session), A18 (`/card/info`), A14 (identity demo fallback — mitigated by PR #141 behind default-OFF `IDENTITY_DEMO_FALLBACK`), A15 (caller-chosen VC claims). Since `dddb510` the UID-only form of `POST /login` is behind `KEY_ENDPOINTS_AUTH=operator`. The decryptable-`p` form with a non-validating `c` previously answered `200` (`cmacValid: false`) with `k0` to `k4` (OWNER-12); PR #139 closed it on the standing instruction to fix defects so an unverified `p`/`c` tap now fails closed with `403` and no keys (confirmation requested on issue #133; `SECURITY-FINDINGS.md`, `docs/KEY-RECOVERY.md`). Every other route matches the table in `AGENTS.md` |
| 2 | Operator session lifecycle, cookie flags, CSRF | not clean | fixed E2-1. control: `op_session` is HMAC-signed, `HttpOnly; SameSite=Strict; Secure` on https, 12 h (`middleware/operatorAuth.ts:94`). open: A2, A3, logout without CSRF; `exp` of a well-formed test session is not re-checked |
| 3 | XSS and CSP | not clean | control: `rawHtml` escaping, zero-`innerHTML` lint, CSP in §4. fixed: E2-3, E2b F4. open: `style-src 'unsafe-inline'`; three inline scripts and one `onclick` outside `templates/` (`routes/public.ts:63`, `routes/static.ts:48`, `handlers/testErrorHandler.ts:60,64`), blocked by the CSP today |
| 4 | Request validation | clean for every path that changes state | control: valibot schemas on card-tap and operator bodies (`utils/schemas.ts`), `parsePositiveInt`, `validateUid`, hex gate before any crypto (`utils/cardAuth.ts:51`, audit #9). one low pass-through outside the fiat rail: `iban`, `pa`, `pn`, `acc` on `/api/fake-invoice` are copied into the caller's own payment request unvalidated; no state is touched |
| 5 | Open redirects | clean | fixed E2-4. Every other redirect is a literal path or the request's own origin (`routes/admin.ts`, `index.ts:47`, `handlers/statusHandler.ts:10`); no target is caller-chosen. Origin reflection is A16 |
| 6 | Outbound URL restrictions and SSRF | clean — no SSRF found | six `fetch(` call sites read: `utils/fiat-rails/currency.ts:30` (constant URL), `handlers/lnurlHandler.ts:215`, `handlers/proxyHandler.ts:79`, `handlers/balanceCheckHandler.ts:26`, `utils/lightningAddress.ts:70` (all operator-configured; proxy enforces HTTPS, `redirect: "manual"`, header allow-lists), `utils/nostrRelay.ts:76` (constant relays). No host comes from a request. open, low: no timeout on two of them (SECURITY-REVIEW §4 item 8) |
| 7 | Secret handling | not clean | control: secrets arrive only as bindings; `gitleaks.yml` runs on push, pull request and daily. open: fail-open defaults — public dev issuer key, demo PIN and public session secret are live wherever `WORKER_ENV` is unset (A1, A2, OBS-3) |
| 8 | Logging and privacy | not clean | control: error answers are generic; the rate-source call carries no card data. open: `index.ts:78-83` logs the client IP on every request and handlers log `uidHex`; harmless while Workers Logs ingestion is off (it is, account-wide), a retention item the day it is re-enabled |
| 9 | Rate limiting | not clean | Every limiter goes through `checkRateLimit`, which answers `allowed: true` when `RATE_LIMITS` is not bound (`rateLimiter.ts:20-21`); `wrangler.toml` ships without it. The 4-digit PIN therefore has no effective throttle (A3, A13) |
| 10 | Replay protection | clean | control: atomic bolt11 claim, first callback wins, counter advance (audit of record). The one open point is the recorded owner decision `REPLAY_ENFORCE` (audit #10), not a defect |
| 11 | Key-recovery authorization | not clean — owner decision | measured: `POST /login` with `p`/`c` now requires a valid CMAC and refuses unverified taps with `403` (PR #139, closing OWNER-12 on the standing instruction to fix defects; confirmation requested on issue #133); UID-only `POST /login`, `GET /api/vc/keys?uid=` and `POST /api/v1/pull-payments/:id/boltcards` return keys for any UID unless `KEY_ENDPOINTS_AUTH=operator` (A7). With a private `ISSUER_KEY` those UID-only endpoints are a key oracle. Default stays open by decision |
| 12 | VC issuance and verification | not clean | control: issuance needs the CMAC (`handlers/credentialHandler.ts:28`), is holder-bound, 1 h TTL; verification allow-lists `ES256`/`EdDSA`, checks `exp` and the signature (`utils/vc.ts:249-290`). trust: the only built-in verifier is the issuer, so a pass proves "signed by this service" and nothing about the subject; a third party must take the did:key from `/api/credential/issuer` out of band; `iss` is not compared with the key and there is no audience or replay check. open: A15 |
| 13 | Nostr binding authorization | clean | control: bind and unbind both need the card's CMAC (`handlers/nostrPairingHandler.ts:29,64`). note: the server does not check that the cardholder controls the npub, so any npub can be bound to the cardholder's own card — a false `nostrNpub` claim in that cardholder's own credentials, same family as A15 |
| 14 | Card lifecycle authorization | not clean | control: top-up, refund, void, terminate, wipe, reprovision and batch need an operator session and CSRF; cardholder lock and reactivation need the CMAC. open: key delivery through the pull-payment endpoint is unauthenticated by default and creates card rows (A7) |
| 15 | Payment amount validation | clean | control: the Durable Object refuses non-integer and non-positive amounts and enforces `MAX_BALANCE` (`durableObjects/cardReplay/balanceHandlers.ts:12,50-55`); fiat rails fail closed (E2-2). open owner decision: a fiat rail prices at a hard-coded rate when the live rates are unavailable (SECURITY-REVIEW §8) |
| 16 | Ownership of financial transactions | not clean — owner decision | measured: one shared `OPERATOR_PIN`; a session is `{iat, exp, shiftId}` with a fresh `shiftId` per login (`middleware/operatorAuth.ts:172-180`); audit rows record only that `shiftId` (`utils/auditLog.ts:28`). Every operator is the same principal: any operator can top up, refund, void or terminate any card and act on any shift, and no transaction can be attributed to a person. For multi-operator venues the owner decides: per-operator identities with an operator id on the session and on audit rows, or single-operator venues only |
| 17 | Virtual-card and debug endpoints | not clean — owner decision | control: `/debug`, `/test-error`, `/api/debug/virtual-card-keys` and `/experimental/*` need an operator session; `getBoltCardK1` refuses the dev K1 under `WORKER_ENV=production` (`tests/security/workerEnvGuards.test.ts`). open: `/api/vc/keys` is open by default; the operator-only key endpoints derive keys for any UID — the A7 decision |
| 18 | Dependency integrity and CI permissions (describe only) | not clean | integrity: vendored libraries are digest-pinned by a unit test, not at build time (§7); `@ntag424/crypto` is pinned to a git tag; no lockfile-integrity or vulnerability gate in CI. permissions: only `conflict-sentinel.yml` declares `permissions` (`contents: read`, `pull-requests: write`); `ci.yml`, `gitleaks.yml`, `posture-watch.yml` and `publish-evidence.yml` declare none, so `GITHUB_TOKEN` runs with the repository default, which cannot be read from here. `ci.yml` uses `CLOUDFLARE_API_TOKEN` in `deploy-staging` and `deploy-production`, both gated on push to `main`; `publish-evidence.yml` writes `PUBLISH_NSEC` to disk and calls external hosts on every push to `main`; `gitleaks.yml` and `conflict-sentinel.yml` call reusable workflows pinned to the moving `@main` branch of another repository. Fix belongs to units E3/E4 |

Deliverables 2 to 4 of the same brief, for completeness:

| Deliverable | Verdict | Evidence |
|---|---|---|
| 2 — regression tests and minimal fixes for every confirmed defect | delivered | E2-1 to E2-5, each red then green (`SECURITY-REVIEW.md` §1); 14 injected defects killed by the independent review |
| 3 — `WORKER_ENV` migration proposal, default unchanged in code | delivered | `MIGRATION-WORKER-ENV.md`; today's behaviour pinned by `tests/security/workerEnvGuards.test.ts` |
| 4 — `SECURITY-REVIEW.md`: findings, what was verified clean, what could not be verified | delivered | `SECURITY-REVIEW.md` §1 to §6; review outcome in its §7 |
