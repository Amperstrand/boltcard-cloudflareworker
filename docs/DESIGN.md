# Bolt Card Cloudflare Worker — Canonical Design Document

This repository implements an experimental Bolt Card (NTAG 424 DNA) server on Cloudflare Workers (`index.ts`, `wrangler.toml`). Deployed demo balances are synthetic ("credits" in `wrangler.toml`), and the repository ships public dummy issuer keys (`keys/*.csv`, `utils/generatedKeyData.js`). Do not treat this deployment as custody of real funds without completing the open security decisions below.

This document is the canonical design map of the codebase at commit `b6f6c82`. It records what is built, what is proposed, where authoritative state lives, which invariants hold, and which tests pin them. Detailed protocol tables and campaign records stay in their source documents rather than being copied here.

**Labels:** **Implemented** means verified in source code at this commit (every claim names its file). **Proposed** means not in code today (every claim names where it was proposed). **Not verified** marks behavior not exercised in this repository.

**Tier names** follow the Vitest and Playwright configuration: `unit` = `tests/**/*.test.{js,ts}` except `tests/do/**` and `tests/integration/**` (`vitest.config.js`, Node environment, in-memory Durable Object mock); `DO` = `tests/do/**` (`vitest.do.config.js`, real SQLite); `integration` = `tests/integration/**` (`vitest.integration.config.js`, full Worker pipeline); `fault` = `tests/fault/*.fault.ts`; `browser` = `tests/e2e/*.spec.ts` listed in `testMatch` (`playwright.config.ts`).

## Specifications and authorities

| Authority | Scope in this repository | Pinning source / fixture |
|---|---|---|
| NXP AN12196 Rev. 1.8 (Tables 2–6; §4.4.2 PICC padding) | NTAG 424 DNA SUN encryption, PICCData (`0xC7 \|\| UID \|\| Ctr`), SDM CMAC | `tests/conformance/fixtures/published.json`, `docs/engineering-campaign/evidence/B/ORACLE-MATRIX.md` |
| RFC 4493 | AES-128-CMAC primitive | `tests/ntag424Vectors.test.ts`, `tests/conformance/publishedKat.test.ts` |
| `boltcard.org` `DETERMINISTIC.md`, `SPEC.md:39` | Deterministic K0–K4 derivation (`2d003f75`..`2d003f7a`, app `id` `2d003f7b`) and monotonic counter rule | `keygenerator.ts`, `tests/keyDerivationSpec.conformance.test.ts` |
| `Amperstrand/ntag424-vectors` (`vectors.json`) | Cross-language oracle (46 vectors, SHA-256 locked) | `tests/conformance/ntag424-vectors/LOCK`, `tests/ntag424Vectors.test.ts` |
| BOLT 11 | Invoice amount parsing and display decoding | `utils/bolt11.ts`, `tests/conformance/bolt11PublishedKat.test.ts` |
| RFC 9901 / W3C VC-JWT / JCS-EdDSA | Experimental verifiable credentials (ES256, EdDSA, SD-JWT) | `utils/vc.ts`, `tests/vc.test.ts` |
| `boltcard/boltcard` (Go) and `Amperstrand/bolty-rs` (Rust) | Reference implementations for cross-language parity | `tests/conformance/crossLanguage.test.ts`, `docs/engineering-campaign/evidence/B/ORACLE-MATRIX.md` |

## Trust boundaries

| Boundary | Mechanism (**Implemented**) | Authority / limits |
|---|---|---|
| Card to Worker (SUN tap) | AES-128 decrypt `p` with K1, verify 8-byte truncated AES-CMAC `c` with K2 (`boltCardHelper.ts`, `utils/cardAuth.ts`) | Proves possession of card keys for `(uid, ctr)`; UID alone is public in NFC anti-collision |
| Browser to Worker (operator) | `op_session` cookie: HMAC-SHA256-signed `{iat, exp, shiftId}`, `HttpOnly; SameSite=Strict; Max-Age=43200; Path=/`, `Secure` added for HTTPS requests (`middleware/operatorAuth.ts`, `handlers/operatorLoginHandler.ts`); `op_csrf` double-submit cookie (not `HttpOnly`) matched against `X-CSRF-Token` on mutating routes (`middleware/withOperatorAuth.ts`) | Single shared `OPERATOR_PIN` (4 or more characters). With `WORKER_ENV="production"` an unset `OPERATOR_PIN` or `OPERATOR_SESSION_SECRET` throws; otherwise the public `DEV_PIN` `"1234"` and `DEV_SESSION_SECRET` are used (OWNER-2). `__TEST_OPERATOR_SESSION` is honoured only when `WORKER_ENV` is not `production` |
| Host header to LNURL routes | `withHostPinning` (`middleware/withHostPinning.ts`) on `/`, `/boltcards/api/v1/lnurl/cb*`, `/lnurlp/cb` (`routes/public.ts`) | Default-OFF (`ALLOWED_HOSTS` unset); when set, unknown `Host` returns `400` |
| Key-material endpoints | `withKeyEndpointAuth` (`middleware/withKeyEndpointAuth.ts`) on `/api/v1/pull-payments/:pullPaymentId/boltcards` (`routes/api.ts`) and `/api/vc/keys` (`routes/public.ts`); `POST /login` applies the same gate inside its handler (`handlers/loginHandler.ts`, ORCH-1) | Default-OFF (`KEY_ENDPOINTS_AUTH` unset or `"open"`); `"operator"` requires an operator session (`401` otherwise); wrapped routes always send `Cache-Control: no-store` |
| Worker to Durable Object | Per-UID `CardReplayStore` SQLite DO (`durableObjects/CardReplayStore.ts`, `card/doFacade.ts`) | Single-threaded per UID; enforces lifecycle, claim, and balance invariants inside the DO |
| Worker to KV (`UID_CONFIG`) | Card indexes, audit logs, shift records, POS menus, VC keys (`utils/cardIndex.ts`, `utils/auditLog.ts`, `utils/shiftSummary.ts`) | Eventually consistent; never authoritative for balances or claims |
| Worker to `RATE_LIMITS` KV | Fixed-window per-IP limiter on `CF-Connecting-IP` (`rateLimiter.ts`) | Fails open (`allowed: true`) when the `RATE_LIMITS` binding is absent (omitted from `wrangler.toml`, OWNER-1) |
| Worker to external backends | `fetch()` with `FETCH_TIMEOUT_MS` (10s) and `redirect: "manual"` (`handlers/lnurlHandler.ts`, `handlers/proxyHandler.ts`, `handlers/balanceCheckHandler.ts`) | Untrusted upstream; the CLN REST call never follows redirects (D-031) |
| Browser CSP | `default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self'; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'` (`index.ts`) | Active scripts are vendored same-origin (`static/js/registry.ts`); `style-src 'unsafe-inline'` and one inline `<script>` on `/sw-clear` remain (OWNER-6) |

Every posture flag below is default-OFF: unset or an unrecognized value keeps the documented posture (`isFlagOn()` in `utils/envFlags.ts` accepts `"1"`, `"true"`, `"on"`, `"enforce"`; bindings are declared in `types/core.ts`).

| Flag | Default | Effect when on | Read in |
|---|---|---|---|
| `REPLAY_ENFORCE` | OFF | A replayed counter is refused with `409` at the three enforcement sites (audit #10) | `utils/validateCardTap.ts`, `handlers/lnurlwHandler.ts`, `handlers/lnurlPayHandler.ts` |
| `K1_FRESH` | OFF | Step 1 issues a random single-use `k1` instead of `k1 = c` (audit #13) | `handlers/lnurlwHandler.ts`, `handlers/lnurlHandler.ts`, `durableObjects/cardReplay/k1ChallengeHandlers.ts` |
| `K1_FRESH_TTL_SECONDS` | `60` | Lifetime of a `K1_FRESH` challenge | `handlers/lnurlHandler.ts` (`k1FreshTtlSeconds`) |
| `REFUSE_WINDOWED_MAC` | OFF | Step 1 refuses a card whose CMAC needs the URL MAC window (issue #132, D-036); no effect under `K1_FRESH` | `utils/envFlags.ts`, `handlers/lnurlwHandler.ts` |
| `CARD_INFO_REQUIRE_CMAC` | OFF | `/card/info` refuses a failed CMAC with `403` (OWNER-7) | `handlers/cardDashboardHandler.ts` |
| `IDENTITY_DEMO_FALLBACK` | OFF | `/api/verify-identity` may answer the demo profile for an unenrolled card (issue #135) | `utils/envFlags.ts` |
| `KEY_ENDPOINTS_AUTH` | unset (`open`) | `operator` requires an operator session on key-material routes (audit #20, OWNER-5) | `middleware/withKeyEndpointAuth.ts`, `handlers/loginHandler.ts` |
| `ALLOWED_HOSTS` | unset | Refuses card-tap routes whose `Host` is not listed (audit #18) | `middleware/withHostPinning.ts` |
| `ENABLE_PERCARD_FALLBACK` | unset (absent from `wrangler.toml`) | Payment paths retry decryption and CMAC with per-card keys | `boltCardHelper.ts`, `docs/percard-fallback.md` |
| `WORKER_ENV` | unset in `wrangler.toml` | `production` fails closed for the dev PIN, dev session secret, dev issuer key and the test session (OWNER-2) | `middleware/operatorAuth.ts`, `keygenerator.ts`, `getUidConfig.ts` |

---

## 1. Card identity and authentication

- **Purpose:** Decrypt NTAG 424 DNA SUN parameters `(p, c)` to identify `(uid, counter)` and authenticate the card tap (**Implemented**, `boltCardHelper.ts`, `utils/cardAuth.ts`).
- **Requirements:** The `c` gate contract (D-014): an odd-length or non-hex `c` answers `400`; an even-length `c` that is not 16 hex characters is refused with `403` by the normal validation path (`isEvenHex` in `utils/cardAuth.ts`, `isValidCmacHex` in `boltCardHelper.ts`). Authenticate taps against K2 with `verifyCmac` from `@ntag424/crypto`; classify key provenance (`utils/keyLookup.ts`).
- **Non-goals:** Hardware tamper detection; per-card mutual EV2 authentication over HTTP.
- **Authoritative state:** `card_config.K2` in `CardReplayStore` (`durableObjects/cardReplay/schema.ts`); `ISSUER_KEY` and `BOLT_CARD_K1` / `BOLT_CARD_K1_0` / `BOLT_CARD_K1_1` env bindings (`getUidConfig.ts`).
- **Invariants:** Every financial endpoint requires a valid CMAC. `POST /login` with `(p, c)` fails closed with `403` and no UID, state or keys when no candidate verifies the CMAC (`handlers/loginHandler.ts`, PR #139, OWNER-12). `getUidConfig()` throws on a DO `/get-config` error; only a missing row falls back to deterministic keys (`getUidConfig.ts`).
- **Normal operation:** `extractUIDAndCounter()` decrypts `p` with each configured K1 candidate and keeps the first plaintext that starts with `0xC7`. `resolveCardIdentity()` loads DO state and config, then `validateCmac()` verifies with `verifyCmac()` and, failing that, with the URL MAC window built by `buildMacWindowData()` (`boltCardHelper.ts`). The `quiet` variant answers the step-1 window check without a second log line.
- **Failure modes and recovery:** Non-hex `p` or `c` returns `400 "Invalid card data"`; a `c` that is not 16 hex digits or does not verify returns `403 "CMAC validation failed"`. When the Durable Object cannot be reached, `getUidConfig()` and `doStrictGet()` throw (`getUidConfig.ts`, `card/doFacade.ts`) and each handler maps the error itself; the HTTP status of that path is **Not verified** here. Under `REFUSE_WINDOWED_MAC`, step 1 refuses a windowed-MAC card with `403` through `needsMacWindow()` (`handlers/lnurlwHandler.ts`), so step 1 and the `k1 = c` callback cannot disagree about a tap.
- **Concurrency assumptions:** Stateless crypto per request; DO config reads serialize per UID.
- **Verification:** `tests/ntag424Vectors.test.ts` (unit), `tests/conformance/sunNegatives.test.ts` (unit), `tests/refuseWindowedMac.test.ts` (unit), `tests/security/cardInfoCmac.test.ts` (unit), `tests/loginHandler.test.ts` (unit), `tests/keyEndpointAuth.test.ts` (unit).
- **Known limitations:** (1) `extractUIDAndCounter()` keeps the first K1 candidate whose plaintext starts with `0xC7`; the block ends in 5 random padding bytes (AN12196 4.4.2), so an unrelated candidate tried ahead of the card's own key is accepted on about 1 read in 256 and the tap is refused with `403`. It fails closed and is exposed on cards whose key is not first in a `BOLT_CARD_K1` list (issue #149, OWNER-16). (2) `/card/info` calls `resolveCardIdentity()` with `skipCmac: !cardInfoRequiresCmac(env)` (`handlers/cardDashboardHandler.ts`); with the flag off, a terminated card answers its balance on a past `p` plus any even-length hex `c`. (3) The UID-only form of `POST /login` returns keys unless `KEY_ENDPOINTS_AUTH=operator` (OWNER-5).
- **Open decisions:** Issue #132 / OWNER-15 (`REFUSE_WINDOWED_MAC` default); issue #149 / OWNER-16 (whether the decoder keeps every `C7` candidate); OWNER-7 (`CARD_INFO_REQUIRE_CMAC` default); OWNER-5 (`KEY_ENDPOINTS_AUTH`).

## 2. Lifecycle and key versioning

- **Purpose:** Govern card states and key-version transitions across provisioning, discovery, activation, wipe, and termination (**Implemented**, `utils/constants.ts`, `durableObjects/cardReplay/cardStateHandlers.ts`, `card/lifecycle.ts`, `handlers/fetchBoltCardKeys.ts`). See `docs/card-lifecycle-design.md`.
- **Requirements:** Monotonic `latest_issued_version`; one allow-list, `canWithdraw()`, gating withdrawals and DO balance writes (D-022); no silent downgrade of keys or payment method by the operator activation form (`handlers/activateCardHandler.ts`, C2R-4).
- **Non-goals:** Automated card expiry or balance age-out (not designed in this repository).
- **Authoritative state:** `card_state` table in `CardReplayStore` (`state`, `latest_issued_version`, `active_version`, timestamps, provenance) (`durableObjects/cardReplay/schema.ts`). `card_idx:<uid>` in KV is a 90-day search index, not authority (`utils/cardIndex.ts`).

```mermaid
stateDiagram-v2
  [*] --> new : no Durable Object row
  new --> pending : /mark-pending (row created)
  new --> discovered : first tap with a known issuer key
  new --> keys_delivered : /deliver-keys (version 1)
  pending --> discovered : first tap with a known issuer key
  legacy --> discovered : first tap with a known issuer key
  pending --> keys_delivered : programming flow (version 1)
  discovered --> keys_delivered : re-program (version + 1)
  terminated --> keys_delivered : re-program (version + 1)
  wipe_requested --> keys_delivered : re-program (version + 1)
  active --> keys_delivered : cardholder reactivate or batch action
  keys_delivered --> active : first tap proves the newest keys
  active --> wipe_requested : reset flow (onExisting=KeepVersion)
  active --> terminated : cardholder lock, operator wipe, batch
```

- **Invariants:** `canWithdraw()` admits only `active`, `discovered`, `keys_delivered`, `pending`, `new` and `legacy` (`utils/constants.ts`). `terminated` and `wipe_requested` are refused with `403` by `withdrawLifecycleRefusal()` (`handlers/lnurlHandler.ts`) and by `lifecycleRefusal()` inside DO `/credit` and `/debit` (`durableObjects/cardReplay/balanceHandlers.ts`). `/deliver-keys`, `/activate`, `/request-wipe`, `/terminate` and `/discover` are unconditional SQL upserts in `durableObjects/cardReplay/cardStateHandlers.ts`; their preconditions live in the handlers. The operator activation form refuses with `409` and writes nothing when a submission would change `latest_issued_version` or `active_version` above 1, a stored `K2` that is not the version-1 key, or a stored `payment_method` other than `fakewallet` (`handlers/activateCardHandler.ts`).
- **Normal operation:** The programming flow (`onExisting=UpdateVersion`) answers `409` for an `active` card, returns the current version's keys again for a `keys_delivered` card, and otherwise calls `markPending()` (creates the row only when none exists) and then `deliverKeys()`, which increments `latest_issued_version`, clears `active_version` and stores the derived K2 (`handlers/fetchBoltCardKeys.ts`, `card/lifecycle.ts`). The reset flow (`onExisting=KeepVersion`) requires an `LNURLW` tap and calls `requestWipe()`. The first tap of a `keys_delivered` card that proves the newest keys calls `activateCardProvingKeys()` (`handlers/lnurlwHandler.ts`, `utils/validateCardTap.ts`).
- **Failure modes and recovery:** A card that was not re-written after `deliverKeys()` keeps its previous keys; version detection scans back within `VERSION_SCAN_RANGE` (10) (`utils/versionDetection.ts`). If a KV index write fails during a transition, `POST /operator/cards/repair` re-indexes cards the registry already knows (`handlers/cardAuditHandler.ts`).
- **Concurrency assumptions:** DO serializes state transitions per UID. A card terminated between a handler's state check and its write still cannot be debited, because the allow-list is repeated inside the DO (D-022).
- **Verification:** `tests/integration/lifecycle.test.ts` (integration), `tests/integration/withdrawal-lifecycle.test.ts` (integration), `tests/integration/activationForm.test.ts` (integration), `tests/activateCardHandler.test.ts` (unit), `tests/fault/fault-6-terminate-toctou.fault.ts` (fault), `tests/do/cardReplayDO.real.test.ts` (DO), `tests/property/cardLifecycle.property.test.ts` (unit).
- **Known limitations:** `handleVoid` has no lifecycle gate, so the POS charge of a terminated card can still be voided and its balance credited (C3HR-3). Delivering keys is no proof that the card holds them; only a tap that proves the newest keys activates the version (`handlers/fetchBoltCardKeys.ts`).
- **Open decisions:** OWNER-9 (confirm that nothing resets on termination and nothing deletes a claim); C3HR-3 (void on a terminated card).

## 3. Dummy-key policy and recoverability

- **Purpose:** Keep physical test cards recoverable and wipeable while segregating public dummy keys from payment authentication (**Implemented**, `scripts/build_keys.js`, `utils/keyLookup.ts`, `handlers/getKeysHandler.ts`, `handlers/identifyCardHandler.ts`). See `docs/percard-fallback.md`, `docs/KEY-RECOVERY.md`.
- **Requirements:** Compile public issuer and legacy per-card CSVs at build time (`keys/*.csv` -> `utils/generatedKeyData.js`, run by `prebuild`); gate the per-card payment fallback behind `ENABLE_PERCARD_FALLBACK`; keep operator recovery and wipe endpoints able to resolve all five keys K0–K4 (D-035).
- **Non-goals:** Protecting real funds on cards keyed from git-tracked CSVs.
- **Authoritative state:** Git-tracked `keys/*.csv` compiled into `utils/generatedKeyData.js`; runtime `ISSUER_KEY`, `RECOVERY_ISSUER_KEYS` and `ENABLE_PERCARD_FALLBACK` bindings (`utils/keyLookup.ts`, `types/core.ts`); per-card `key_provenance`, `key_fingerprint` and `key_label` in DO `card_state`.
- **Invariants:** `ENABLE_PERCARD_FALLBACK` is absent from `wrangler.toml`, so payment paths (`boltCardHelper.ts`) never consult per-card keys by default. Diagnostic and recovery paths (`handlers/getKeysHandler.ts`, `handlers/identifyCardHandler.ts`, `utils/cardMatching.ts`) resolve legacy keys unconditionally. `resolvePerCardKeyset()` derives missing K3/K4 from the matching bundled issuer key and refuses with `422` rather than fabricating K3=K1/K4=K2 (D-035).
- **Normal operation:** `classifyIssuerKey()` labels a key `public_issuer`, `env_issuer`, `percard`, `user_provisioned` or `unknown`; `/card/info` reports the provenance and sets `programmingRecommended` for `public_issuer` (`handlers/cardDashboardHandler.ts`). Operators reach legacy keys through `/api/keys` and wipe through `/experimental/wipe` and `/experimental/bulkwipe`.
- **Failure modes and recovery:** A card burned with keys outside `keys/*.csv` and `ISSUER_KEY` cannot be wiped without the original key (`docs/troublesome-cards.md`). A card whose CMAC cannot be validated no longer shows keys on `/login`, and there is no operator-only bypass (`docs/KEY-RECOVERY.md`, OWNER-12).
- **Concurrency assumptions:** Read-only key tables in the Worker bundle; no shared mutable state.
- **Verification:** `tests/getKeysHandler.percard.test.ts` (unit), `tests/keyLookup.test.ts` (unit), `tests/conformance/percardFallback.test.ts` (unit), `tests/security/workerEnvGuards.test.ts` (unit).
- **Known limitations:** The repository is public and exposes bundled issuer keys and per-card key material (OWNER-14). Without `WORKER_ENV="production"`, a missing `ISSUER_KEY` falls back to a public deterministic dev key (`keygenerator.ts`, `getUidConfig.ts`).
- **Open decisions:** OWNER-14 (confirm that production `ISSUER_KEY` is not a bundled key and that no card keyed from bundled keys holds real funds); OWNER-2 (supply `WORKER_ENV="production"`).

## 4. Replay protection

- **Purpose:** Prevent double-spending of NFC card taps across LNURL-withdraw, LNURL-pay, and operator flows (**Implemented**, `durableObjects/cardReplay/tapHandlers.ts`, `durableObjects/cardReplay/k1ChallengeHandlers.ts`, `handlers/lnurlHandler.ts`). See `docs/engineering-campaign/evidence/C/CLAIMS-LIFECYCLE.md`.
- **Requirements:** Never delete withdrawal claims or counter marks (D-019); file each claim under the key version that authenticated the tap; decide first-callback-wins before any balance check; offer opt-in strict counter enforcement (`REPLAY_ENFORCE`) and random `k1` challenges (`K1_FRESH`).
- **Non-goals:** Rejecting repeated step-1 LNURL queries or operator tap retries under the default posture.
- **Authoritative state:** `tap_claims (key_version, counter)`, `counter_marks (key_version, last_counter)`, `replay_state`, `taps`, `k1_challenges` and the one-shot backfill marker `claim_versions` in `CardReplayStore` (`durableObjects/cardReplay/schema.ts`).
- **Invariants:** DO `/reset` is retired (`404`). The callback checks `tap_claims` first, then `counter_marks` (`durableObjects/cardReplay/tapHandlers.ts`). A claim is filed before settlement, so a replay after a first callback that failed for lack of balance still receives `409 "Tap already claimed"`. A `taps` row with `key_version IS NULL` counts as a claim for every key version (over-refusal only, C3ER-1).
- **Normal operation:** Under the default posture a replayed counter is logged at `warn` and the request continues at step 1, the LNURL-pay callback and the operator routes (`handlers/lnurlwHandler.ts`, `handlers/lnurlPayHandler.ts`, `utils/validateCardTap.ts`). Double settlement is prevented by the claim: `/boltcards/api/v1/lnurl/cb*` calls `recordTap()` and, when the counter is not accepted, `claimTap()`, both before `processWithdrawalPayment()` (`handlers/lnurlHandler.ts`). Under `K1_FRESH`, step 1 stores a 16-byte random challenge in `k1_challenges`; the callback verifies and deletes it before any tap or claim state changes (`handlers/lnurlHandler.ts`, `durableObjects/cardReplay/k1ChallengeHandlers.ts`).
- **Failure modes and recovery:** When tap recording throws, the withdraw callback and the LNURL-pay callback answer `500 "Replay protection unavailable"` and nothing is paid (`handlers/lnurlHandler.ts`, `handlers/lnurlPayHandler.ts`). Re-programming opens a new `(key_version, counter)` namespace without erasing the claims of earlier versions.
- **Concurrency assumptions:** One single-threaded DO per card makes check-and-claim atomic; two callbacks for one card cannot interleave.
- **Verification:** `tests/replayEnforce.test.ts` (unit), `tests/k1Fresh.test.ts` (unit), `tests/claimSchema.test.ts` (unit), `tests/authenticatingKeyVersion.test.ts` (unit), `tests/integration/claimOrder.test.ts` (integration), `tests/integration/claimVersions.test.ts` (integration), `tests/fault/concurrent-lifecycle.fault.ts` (fault).
- **Known limitations:** What a physical card's counter does after re-programming is **Not verified** on hardware (`docs/engineering-campaign/HARDWARE-READINESS.md`).
- **Open decisions:** Audit #10 (`REPLAY_ENFORCE` production posture); audit #13 (`K1_FRESH` production posture); OWNER-9 (confirm the claim-retention rule).

## 5. Payment authorization and settlement

- **Purpose:** Authorize and settle card payments across the configured payment methods and operator terminals (**Implemented**, `handlers/lnurlwHandler.ts`, `handlers/lnurlHandler.ts`, `handlers/proxyHandler.ts`, `handlers/lnurlPayHandler.ts`, `handlers/topupHandler.ts`, `handlers/posChargeHandler.ts`). See `docs/engineering-campaign/evidence/C/PAYMENT-INTENTS.md`.

| Method (`PAYMENT_METHOD`) | Settlement path (**Implemented**) | Ledger / balance | Settlement guards |
|---|---|---|---|
| `fakewallet` | DO `/debit` from the withdraw callback (`handlers/lnurlHandler.ts`); `/credit`, `/debit`, `/void` from `/operator/topup/apply`, `/operator/pos/charge`, `/operator/refund/apply`, `/operator/void/apply` | DO `card_state.balance` | Atomic DO balance within `0..MAX_BALANCE`, tap claim, operator `idempotencyKey` |
| `clnrest` | `POST <node>/v1/pay` with the `Rune` header (`handlers/lnurlHandler.ts`) | External CLN node | `/find-settled-invoice` dedupe, `/mark-transmitted` before the call, `retry_for`, header+body timeout, `redirect: "manual"` |
| `proxy` | HTTP relay through `handleProxy()` (`handlers/proxyHandler.ts`) | Downstream LNBits or server | HTTPS-only `baseurl`, header allow-lists, `FETCH_TIMEOUT_MS`, `redirect: "manual"` |
| `cashu` | HTTP relay to lnforward through `handleProxy()` (`handlers/proxyHandler.ts`); balance via `handlers/balanceCheckHandler.ts` | Cashu mint (no DO balance) | Rejected on operator `withCardTap()` routes (`utils/cardHandler.ts`); `FETCH_TIMEOUT_MS`, `redirect: "manual"` |
| `lnurlpay` | Step 1 answers a `payRequest` (`constructPayRequest()` in `handlers/lnurlPayHandler.ts`, called from `handlers/lnurlwHandler.ts`); `GET /lnurlp/cb` fetches an invoice from the Lightning Address | External Lightning provider | `canWithdraw()` via `withdrawLifecycleRefusal()`, min/max sendable range, `503` when no Lightning Address is configured |
| `twofactor` | `GET /2fa` returns HOTP/TOTP values (`handlers/twoFactorHandler.ts`) | N/A | N/A |

- **Requirements:** Operator top-up and POS charge are idempotent when the request carries an `idempotencyKey` of 1–128 characters (`durableObjects/cardReplay/balanceHandlers.ts`, D-020). A lost or pending external outcome is recorded `unknown`, never `failed` (D-021, D-031, D-032, D-033). The CLN REST path asks `/find-settled-invoice` before paying (B3-1).
- **Non-goals:** Production mainnet Lightning settlement (issue #16); server-side verification of POS line-item sums (`handlers/posChargeHandler.ts` debits the client's `amount`).
- **Authoritative state:** DO `card_state.balance`, `transactions` (partial unique index `transactions_idempotency_key`) and `taps` (index `taps_settled_bolt11` on completed rows) (`durableObjects/cardReplay/schema.ts`).
- **Invariants:** `0 <= balance <= MAX_BALANCE` (`2147483647`, `utils/constants.ts`). Only a negative transaction whose note starts with `pos:` and that is not yet voided can be voided (`handlers/voidHandler.ts`, `durableObjects/cardReplay/balanceHandlers.ts`). The CLN REST payment is not sent unless `/mark-transmitted` reports `updated: true` (`handlers/lnurlHandler.ts`). A stored `idempotencyKey` names exactly one operation: the same key with another amount or direction answers `409`; a malformed key answers `400`.
- **Normal operation:** `static/js/pos.js` and `static/js/topup.js` generate a UUID `idempotencyKey` per submission and keep it across retries. A replay returns the original transaction with `idempotentReplay: true` and applies nothing (`idempotentReplayResponse()`, `durableObjects/cardReplay/balanceHandlers.ts`). On the CLN REST path the Worker sends `retry_for: CLN_RETRY_FOR_SECONDS` (`clnRetryForSeconds(FETCH_TIMEOUT_MS)`, 8 seconds at the default) and records `completed`, `failed` or `unknown` from the node's answer (`handlers/lnurlHandler.ts`).
- **Failure modes and recovery:** A dropped response on top-up or charge is retried by the page with the same key. A lost CLN REST response leaves the tap `unknown` with the marker kept, for reconciliation against the node. `MAX_TOPUP_AMOUNT` that is not a positive integer answers `500` (D-024).
- **Concurrency assumptions:** The single-threaded DO serializes debits, credits, voids and idempotency lookups per card.
- **Verification:** `tests/do/idempotencyConcurrency.real.test.ts` (DO), `tests/do/voidRule.real.test.ts` (DO), `tests/settlementOutcome.test.ts` (unit), `tests/adapters/clnrest.contract.test.ts` (unit), `tests/adapters/clnrest.timeout.test.ts` (unit), `tests/fault/fault-2-ambiguous-retry.fault.ts` (fault), `tests/fault/fault-3-external-outcome-unknown.fault.ts` (fault), `tests/e2e/idempotency.spec.ts` (browser).
- **Known limitations:** `retry_for: 8` makes the node stop searching earlier than its 60 s default; the trade-off is unmeasured (C3FR-6). The `taps_settled_bolt11` query plan is pinned on desktop SQLite, not on workerd SQLite (C3FR-11). The `pos:` predicate is duplicated in the route, the DO and the mock (C3HR-4). Fiat-rail amounts fall back to hard-coded rates in `utils/fiat-rails/currency.ts` when Coinbase is unreachable (OWNER-8).
- **Open decisions:** C3FR-6 (`retry_for` against the Worker timeout); OWNER-8 (fiat-rail fallback rates); OWNER-11 (audit `cashu` rows that also carry a stale `proxy.baseurl`); issue #16 (real Lightning).

## 6. Accounting and reconciliation

- **Purpose:** Maintain per-card transaction ledgers in Durable Objects and cross-check venue and shift totals and the audit trail in KV (**Implemented**, `durableObjects/cardReplay/balanceHandlers.ts`, `utils/auditLog.ts`, `utils/shiftSummary.ts`, `handlers/reconciliationHandler.ts`, `handlers/reportsHandler.ts`).
- **Requirements:** One authoritative ledger per card in the DO; append-only shift records (`shift_op:<encodedShiftId>:<timestamp>-<uuid>`) with totals derived on read (D-023); an explicit truncation signal when a KV listing stops at its page or time bound.
- **Non-goals:** Treating KV shift totals as the authoritative balance ledger.
- **Authoritative state:** Per-card DO `transactions` and `card_state.balance`. KV `audit_log:*` and `shift_op:*` (90-day TTL) are derived cross-checks (`utils/auditLog.ts`, `utils/shiftSummary.ts`).
- **Invariants:** Every DO balance mutation (credit, debit, void) inserts a `transactions` row carrying `balance_after`. Shift summaries are appended under unique keys, so concurrent shifts do not overwrite one another. `/operator/reconciliation/data` answers `truncated: true` when the listing stops at its page bound. `/operator/audit/export` stops at `AUDIT_EXPORT_MAX_PAGES` (20) or `AUDIT_EXPORT_TIME_BUDGET_MS` (25000) and names the reason (`handlers/reportsHandler.ts`).
- **Normal operation:** Top-up, POS charge, refund and void call `recordAuditEvent()` (`utils/auditLog.ts`), which appends the shift record. `/operator/reconciliation/data` sums the shift summaries into `venueTotals`, including `outstandingBalance` and `netCashIn` (`handlers/reconciliationHandler.ts`).
- **Failure modes and recovery:** Audit and shift records are written after the Durable Object call; a KV failure there cannot roll back the DO ledger. An idempotent replay writes an audit entry again (`handlers/topupHandler.ts`, `handlers/posChargeHandler.ts`), so audit counts can exceed applied operations.
- **Concurrency assumptions:** Append-only keys remove read-modify-write races in KV (D-023, `tests/integration/f7-shift-summary-concurrency.test.ts`).
- **Verification:** `tests/integration/ledger/ledgerModel.test.ts` (integration; reference ledger in `tests/ledger/referenceLedger.ts`), `tests/integration/f7-shift-summary-concurrency.test.ts` (integration), `tests/integration/f6-void-charges-only.test.ts` (integration), `tests/integration/void-cap.test.ts` (integration), `tests/integration/audit-and-shift-reports.test.ts` (integration), `tests/auditLog.test.ts` (unit), `tests/e2e/shift-report.spec.ts` (browser).
- **Known limitations:** **Refund sign conflict (FINDING-1).** `handlers/refundHandler.ts` credits the card through `creditCard()`, while `handlers/reconciliationHandler.ts` subtracts `refundTotal` from both `outstandingBalance` and `netCashIn`, a cash-out model. *Older-doc note:* `docs/engineering-campaign/TEST-MATRIX.md` lists `GET /operator/audit/export` and `GET /operator/shift/report` as untested (measured at `campaign/integration@1e98f76`); at this commit `tests/integration/audit-and-shift-reports.test.ts` and `tests/e2e/shift-report.spec.ts` exercise both routes.
- **Open decisions:** `docs/engineering-campaign/evidence/C/REFUND-SEMANTICS-DECISION.md` (FINDING-1); issue #34 (shift report); issue #35 (accounting audit export).

## 7. Backup and restoration

- **Purpose:** Export and restore one card's Durable Object SQLite tables as a versioned JSON document (**Implemented**, `handlers/cardBackupHandler.ts`, `durableObjects/cardReplay/stateExportHandlers.ts`, `card/export.ts`).
- **Requirements:** Operator-authenticated `GET /operator/cards/:uid/export` and `POST /operator/cards/:uid/restore` (`routes/operator.ts`). A `version` other than `1` answers `400 "Unsupported export version"`.
- **Non-goals:** Cross-card atomic snapshots; exporting `tap_claims`, `counter_marks` or `k1_challenges`. The `version: 1` payload covers `replay_state`, `card_state`, `card_config`, `taps` and `transactions`.
- **Authoritative state:** The JSON snapshot of those five tables in `CardReplayStore`; the restore is written to the operator audit log (`handlers/cardBackupHandler.ts`).
- **Invariants:** Five gates run before any `DELETE`: rowid binds (`validateImportRowidBinds`), required NOT NULL fields (`validateImportRequiredFields`), numeric bounds (`validateImportNumericFields`), duplicate rowid keys (`validateImportDuplicateRowids`) and reserved keys in `card_config.config_json` (`RESERVED_CONFIG_KEYS` = `K2`, `payment_method`, `pull_payment_id`). Each returns `400` and leaves the card untouched. In real workerd SQLite an invalid rowid bind or a constraint failure throws a `jsg.Error` that escapes the DO's `try/catch`; the gates turn the known classes into controlled refusals.
- **Normal operation:** Export selects the five tables. Import runs the gates, then deletes `taps`, `transactions`, `replay_state`, `card_state` and `card_config` and inserts the payload rows.
- **Failure modes and recovery:** Restored `taps` rows keep `transmitted` but are inserted without `key_version`, so they count as claims for every version and a settled tap does not reopen (`tests/integration/claimVersions.test.ts`, the restore case recorded under D-028).
- **Concurrency assumptions:** The single-threaded DO runs the delete-and-insert sequence for one card without interleaving.
- **Verification:** `tests/cardBackupHandler.test.ts` (unit), `tests/do/mockConformance.test.ts` (DO), `tests/integration/restore-contract.test.ts` (integration), `tests/integration/f8-restore-numeric-contract.test.ts` (integration), `tests/integration/restore-keeps-marker.test.ts` (integration), `tests/integration/restore-k2-tap.test.ts` (integration).
- **Known limitations:** (1) A `transactions` row with a null `id` takes its id from the persisted `sqlite_sequence` high-water mark, which a body-only pass cannot simulate; only explicit duplicates are rejected (`validateImportDuplicateRowids`, `durableObjects/cardReplay/stateExportHandlers.ts`). (2) The `transactions` insert restores `id, counter, amount, balance_after, created_at, note, voided_at` but not `idempotency_key`, so a key that was absorbed before a restore is not recognised after it. The column list is read from the code; no test I read pins the consequence.
- **Open decisions:** None recorded for an export `version: 2`.

## 8. NFC and browser state

- **Purpose:** Hold one Web NFC reader across page interactions, accept desktop USB keyboard-wedge readers, and stop Android Chrome from handing a tap to the OS URL dispatcher (**Implemented**, `static/js/nfc.js`, `static/js/nfc-gate.js`, `static/js/tap-input.js`, `static/js/pos.js`). See `docs/nfc-reader-hold.md`.
- **Requirements:** One `NDEFReader` owner, `window.BoltcardNfc` (`static/js/nfc.js`). Zero `innerHTML`; no inline `on...=` attributes or inline script blocks in `handlers/`, `routes/`, `templates/` or `static/js/` except the allowlisted `/sw-clear` (`scripts/check-innerhtml.js`). Every `/static/js/` tag goes through `staticScript()` (`npm run lint:static-script`).
- **Non-goals:** Programming an NTAG 424 from a browser (Web NFC exposes NDEF messages, not ISO 7816-4 command APDUs).
- **Authoritative state:** Browser-local only: the `BoltcardNfc` state machine in `static/js/nfc.js` (states seen in the code: `held`, `released`, `unavailable`, `idle`, `refused`, `lost`); the hold toggle `#nfc-hold-toggle`, kept in memory for the page lifetime; `localStorage` keys `pos_mode`, `pos_input_mode`, `pos_wedge_prefix`, `pos_wedge_suffix`, `terminal_id` (`static/js/pos.js`), the last card's `p` and `c` (`static/js/card-dashboard.js`) and `virtual_boltcard` (`static/js/virtual-card-widget.js`).
- **Invariants:** Only `static/js/nfc.js` (and the generated `static/js/exports.ts`) constructs `NDEFReader` (`tests/nfcHoldSource.test.ts`). `static/js/nfc-gate.js` navigates to `/?p&c` only when `window._nfcPageHandler` is false; `static/js/credential.js`, `static/js/nostr-pairing.js` and `static/js/two-factor.js` set it to `true` because they handle the tap themselves.
- **Normal operation:** `BoltcardNfc.acquire()` starts one `NDEFReader.scan()` and fans decoded NDEF URLs out to armed subscribers. Without Web NFC, `inputMode` defaults to `wedge` and `createWedgeCapture()` in `static/js/tap-input.js` reads the typed card URL (`static/js/pos.js`).
- **Failure modes and recovery:** A denied permission reports `refused`; a lost reader schedules a retry and resumes on page focus or visibility. *Older-doc notes:* (1) `docs/engineering-campaign/ISSUE-STATUS.md` lists issue #33 (USB keyboard-wedge input) as not started and `pos.js` as having no keyboard listener; `static/js/tap-input.js`, `static/js/pos.js` and `tests/e2e/pos-keyboard-wedge.spec.ts` implement and test it. (2) `docs/engineering-campaign/SECURITY-FINDINGS.md` (OWNER-6) and `docs/engineering-campaign/evidence/E/THREAT-MODEL.md` list three inline scripts (`/nfc-uid`, `/test-error`, `/sw-clear`); `/nfc-uid` and `/test-error` now load `static/js/nfc-uid.js` and `static/js/test-error.js` (`routes/public.ts`, `tests/e2e/inline-script-pages.spec.ts`), leaving `/sw-clear`.
- **Concurrency assumptions:** One browser event loop; one `NDEFReader` per document.
- **Verification:** `tests/nfcHoldSource.test.ts` (unit), `tests/nfcPermission.test.ts` (unit), `tests/e2e/nfc-hold.spec.ts` (browser), `tests/e2e/nfc-ui.spec.ts` (browser), `tests/e2e/pos-keyboard-wedge.spec.ts` (browser), `tests/e2e/inline-script-pages.spec.ts` (browser).
- **Known limitations:** Real Android Web NFC is **Not verified** in CI (the browser suite runs without NFC hardware and injects reading events). `style-src 'unsafe-inline'` stays and `GET /sw-clear` keeps one inline `<script>` that the CSP blocks (OWNER-6).
- **Open decisions:** OWNER-6 (remove the `/sw-clear` inline script and tighten `style-src`); issue #37 (QR payment links without NFC).

## 9. Virtual cards and hardware simulation

- **Purpose:** Provide deterministic software NTAG 424 models from the browser widget down to APDU level and behind a virtual PC/SC reader (**Implemented**, `static/js/virtual-card-widget.js`, `static/js/virtual-card-sim.js`, `tools/ntag424/card.ts`, `tools/ntag424/vpcd-bridge.mjs`, `tools/vpcsc/virtual_ntag424.py`). See `docs/VIRTUAL-NTAG424-MODEL.md`, `docs/HARDWARE-TESTING.md`.
- **Requirements:** Browser simulator on the same-origin vendored `aes-js` (`static/js/vendor-aes-js.js`). A stateful card model (`Ntag424Card`, `tools/ntag424/card.ts`) that answers EV2 authentication, `ChangeKey`, `ChangeFileSettings` and NDEF reads with SUN. A thin `vpcd` adapter (`tools/vpcsc/virtual_ntag424.py`) that delegates every APDU to `tools/ntag424/vpcd-bridge.mjs` and can inject transport faults.
- **Non-goals:** Emulating RF timing, anti-collision collisions, or chip side channels.
- **Authoritative state:** Browser `localStorage` key `virtual_boltcard` for the widget; the in-memory file, key and session state of one `Ntag424Card` instance.
- **Invariants:** `Ntag424Card.boltcard()` is the factory both the journeys and the bridge use (`tools/ntag424/card.ts`). Vendored browser libraries match pinned SHA-256 digests (`tests/security/vendoredAssets.test.ts`). Synthetic test UIDs carry lane prefixes (`04B1..`–`04B6..`, `04C0..`, D-007).
- **Normal operation:** The widget exposes `_vcTap()` and `_vcGetKeys()` and a floating tap button on every page (`static/js/virtual-card-sim.js`). `tools/vpcsc/up.sh` starts a lane-private `pcscd` and the virtual card process, which spawns `tools/ntag424/vpcd-bridge.mjs` (Node 22.15 or later).
- **Failure modes and recovery:** The round trip runs nine error models (`docs/HARDWARE-TESTING.md`). Six are card-side models in `tools/vpcsc/virtual_ntag424.py` (`card_removed_mid_read`, `malformed_cc`, `truncated_ndef` and three more); the rest are driven by `tools/vpcsc/roundtrip.py`. `resetField()` clears the card's selection, session and pending-authentication state as a field reset does (`tools/ntag424/card.ts`). *Older-doc note:* `docs/engineering-campaign/ISSUE-STATUS.md` (issue #65) says the rig does not model key change; the card model underneath it answers `ChangeKey`, and `tests/journeys/cards.ts` programs it over APDUs. The round trip itself reads NDEF only.
- **Concurrency assumptions:** One card session per `Ntag424Card` instance.
- **Verification:** `tests/ntag424/knownAnswer.test.ts` (unit), `tests/ntag424/lifecycle.test.ts` (unit), `tests/ntag424/commands.test.ts` (unit), `tests/ntag424/vpcdBridge.test.ts` (unit), `tests/vpcsc/roundtripScript.test.ts` (unit), `tests/security/vendoredAssets.test.ts` (unit), `tests/e2e/virtual-card.spec.ts` (browser).
- **Known limitations:** Physical card and USB reader specs (`tests/e2e/hardware-lifecycle.spec.ts`, `tests/e2e/hardware-financial.spec.ts`, `tests/e2e/hardware-selfservice.spec.ts`) are **Not verified** in CI; they skip in virtual mode.
- **Open decisions:** Issue #64 and issue #65 with `Amperstrand/bolty-rs#101` (closing the vertical test rig with the external `bolty-rs` leg).

## 10. Interoperability

- **Purpose:** Keep wire and cryptographic compatibility with `boltcard/boltcard` (Go), `Amperstrand/bolty-rs` (Rust), `bolt-card-programmer`, LNURL wallets, CLN REST, LNBits proxy and lnforward Cashu (**Implemented**, `boltCardHelper.ts`, `keygenerator.ts`, `handlers/fetchBoltCardKeys.ts`, `handlers/withdrawHandler.ts`, `handlers/proxyHandler.ts`).
- **Requirements:** Pass the 46 reference-locked vectors in `tests/conformance/ntag424-vectors/vectors.json`. Match the Go and Rust key derivation and SUN verification. Serve the `NEW_BOLT_CARD_RESPONSE` document (`PROTOCOL_NAME`, `PROTOCOL_VERSION: "1"`, `Version`, `K0`–`K4`, `LNURLW_BASE`) built by `buildBoltCardResponse()` (`utils/responses.ts`).
- **Non-goals:** A native mobile programmer app inside this repository.
- **Authoritative state:** Vendored `tests/conformance/ntag424-vectors/vectors.json` with its `LOCK`; `tests/conformance/fixtures/cross-language.json`; `tests/conformance/fixtures/bolt11-oracles.json`.
- **Invariants:** Cryptographic truth is a published vector or an independent implementation, never the implementation under test (D-010). `fetchBoltCardKeys()` supports `onExisting=UpdateVersion` (programming) and `onExisting=KeepVersion` (wipe and reset, needs an `LNURLW` tap). A Cashu card is relayed before any `K1_FRESH` code runs; boltcard issues and verifies no `k1` for it (`handlers/lnurlwHandler.ts`).
- **Normal operation:** `/experimental/activate` shows a `boltcard://program?url=` deep link to `/api/v1/pull-payments/:pullPaymentId/boltcards?onExisting=UpdateVersion` (`handlers/activatePageHandler.ts`, `tests/journeys/browser.ts`). The page itself has no NFC write layer; an external programmer fetches the keys and writes the card.
- **Failure modes and recovery:** Adapter contract tests map every answer of a CLN REST node, a proxy relay, a Cashu backend and a Lightning Address server to a status, a recorded outcome and a wallet reply (`tests/adapters`, in-process fakes).
- **Concurrency assumptions:** External services are stateless HTTP counterparties; the Worker never retries a non-idempotent external payment by itself.
- **Verification:** `tests/ntag424Vectors.test.ts` (unit), `tests/conformance/crossLanguage.test.ts` (unit), `tests/conformance/bolt11PublishedKat.test.ts` (unit), `tests/conformance/bolt11FeatureOracles.test.ts` (unit), `tests/adapters/cashu.contract.test.ts` (unit), `tests/adapters/lnurlpay.contract.test.ts` (unit).
- **Known limitations:** The real-node lane (`tests/regtest/`, Core Lightning in Docker on regtest) is opt-in and local only. A real Cashu mint is **Not verified** in CI. `bolty-rs` fixtures come from an offline build-time generator (`tests/conformance/generators/bolty-producer/`); no CI job runs `bolty-rs` itself (unit B4 is `todo` in `docs/engineering-campaign/TASKS.md`).
- **Open decisions:** Issue #52 (retire the proxy relay or not); `docs/engineering-campaign/TASKS.md` B4 (cross-language parity job against `bolty-rs`).

### Host-side card programming with bolty-rs (**Proposed**)

- **Status:** **Proposed.** Nothing in this repository runs a `bolty-rs` binary. The repository references it as an oracle source (`docs/engineering-campaign/evidence/B/ORACLE-MATRIX.md`), as the missing leg of the vertical test rig (`docs/engineering-campaign/HARDWARE-READINESS.md`, `Amperstrand/bolty-rs#101`) and as the consumer of the `boltcard://program?url=` deep link (`tests/journeys/browser.ts`).
- **Proposed design:** A host-side programmer fetches `K0`–`K4` and `LNURLW_BASE` from `GET /api/v1/pull-payments/:pullPaymentId/boltcards?onExisting=UpdateVersion`, then writes the NTAG 424 DNA over a PC/SC reader with `bolty-rs` and verifies the first tap against a local Worker. This repository would keep serving the key document and the verification endpoints and would gain no card-writing code.
- **Verification status:** **Not verified.** The `bolty-rs` leg was not run in the campaign recorded in `docs/engineering-campaign/ISSUE-STATUS.md` (issues #64 and #65).

## 11. Shared E2E journeys (`tests/journeys/`)

- **Purpose:** Declare end-to-end journeys once as validated data and replay them unchanged on the node, integration and browser tiers against recorded wire transcripts (**Implemented**, `tests/journeys/journeys.json`, `tests/journeys/schema.ts`, `tests/journeys/runner.ts`, `tests/journeys/cards.ts`, `tests/journeys/ports.ts`, `tests/journeys/browser.ts`, `tests/journeys/golden.ts`).
- **Requirements:** Validate journey declarations with `valibot` (`tests/journeys/schema.ts`). Derive a deterministic UID from `(seed, journeyId, slot)` so runs never share a card. Produce a byte-exact wire transcript that ends in a `digest=sha256:…` line and redact volatile values by shape (`K0: <32 hex>`, `pr=<redacted:invoice.pr>`).
- **Non-goals:** Replacing unit, DO or fault tests; driving the virtual PC/SC reader or a physical reader (the `JourneyCard` implementations are `ArithmeticCard`, `ModelCard`, `WidgetCard` and `ProgrammingPageCard`).
- **Authoritative state:** `tests/journeys/journeys.json` (three journeys: `provision-topup-charge`, `withdraw-refuse-replay`, `terminate-reprovision`) and `tests/journeys/golden.ts` (`GOLDEN_SEED = "f4w-journeys-v1"`; one recorded transcript per journey and card slot, `sun` and `model`).
- **Invariants:** An executor must reproduce the golden transcript text for its slot. An executor that lacks a capability reports the steps it cannot run instead of passing silently.
- **Normal operation:** `runJourney()` drives a `JourneyCard` and an HTTP port. The node tier calls the Worker's `fetch` with an in-memory Durable Object (`tests/journeys/journeys.test.ts`); the integration tier goes through the real router (`tests/integration/journeys.test.ts`); the browser tier uses the virtual-card widget or the programming page with the card model (`tests/e2e/journeys.spec.ts`). `JOURNEY_RECORD=1` rewrites `tests/journeys/golden.ts`.
- **Failure modes and recovery:** `tests/e2e/journeys.spec.ts` adds negative controls: without an operator session the operator steps are reported as not run, a programmer that sends no APDU leaves nothing to tap, and corrupted K2 written to the card makes the Worker refuse the tap.
- **Concurrency assumptions:** Each `(seed, journeyId, slot)` hashes to a distinct UID.
- **Verification:** `tests/journeys/journeys.test.ts` (unit), `tests/integration/journeys.test.ts` (integration), `tests/e2e/journeys.spec.ts` (browser).
- **Known limitations:** Three journeys are declared. *Older-doc note:* `docs/engineering-campaign/TEST-MATRIX.md` says a shared scenario definition was planned (unit A5) and not built; `tests/journeys/` now shares declarations across the node, integration and browser tiers. The reader suites still carry their own steps.
- **Open decisions:** None recorded.

## 12. PWA and offline

- **Purpose:** Let a cardholder install `/card` as a standalone PWA and show recently cached card status when offline (**Implemented**, `static/pwa-assets.ts`, `routes/static.ts`, `static/js/sw-register.js`, `static/js/card-dashboard.js`, `templates/cardDashboardPage.ts`).
- **Requirements:** Serve `/sw.js` (`Cache-Control: public, max-age=0`, `Service-Worker-Allowed: /`), `/static/manifest.webmanifest` (`max-age=3600`) and `/static/icons/bolt.svg` from the Worker bundle (`routes/static.ts`). Version the cache name by build (`boltcard-<BUILD_REVISION>`). Expire a cached `/card/info` entry after `MAX_CARD_INFO_AGE` (3600000 ms). Show `#offline-banner` when `navigator.onLine` is false (`static/js/card-dashboard.js`).
- **Non-goals:** Offline payments, offline top-ups, offline balance mutation, push notifications (issue #15).
- **Authoritative state:** Browser Cache Storage under the build-specific cache name: the shell (`/card`, icon, manifest), `/static/*` responses and `/card/info` responses stamped with `sw-cached-at` (`static/pwa-assets.ts`).
- **Invariants:** `activate` deletes every cache with another name. A `/card/info` cache miss while offline returns `503 {"error":"offline"}`. The service worker has no branch for mutating requests, so they always go to the network.
- **Normal operation:** `static/js/sw-register.js` (loaded by `templates/cardDashboardPage.ts`) registers `/sw.js`. `/card/info` is stale-while-revalidate, `/static/*` is cache-first, and a failed navigation falls back to the cached `/card`. `/sw-clear` unregisters service workers (`routes/static.ts`).
- **Failure modes and recovery:** A deploy changes `BUILD_REVISION` and the new service worker deletes the old cache; `/sw-clear` does the same by hand. *Older-doc notes:* (1) `docs/VENUE-DEPLOYMENT.md` states the system has no offline mode; read-only cached viewing of `/card` and `/card/info` is implemented, while every tap and mutation still needs the network. (2) `static/sw.js` is an unserved template with a fixed cache name; `routes/static.ts` serves `SW_JS` from `static/pwa-assets.ts`.
- **Concurrency assumptions:** One service worker per origin; `skipWaiting()` and `clients.claim()` activate a new version at once.
- **Verification:** `tests/e2e/pwa.test.ts` (unit, despite its directory: it calls the Worker's `fetch` in-process and checks the manifest, the `/sw.js` headers and body, and the `/card/info` branch), `tests/security/responseHeadersAndCaching.test.ts` (unit). Offline behaviour in a real browser is **Not verified**: `tests/e2e/pwa-playwright.mjs` is not matched by `testMatch` in `playwright.config.ts`.
- **Known limitations:** (1) `SW_JS` caches `/card/info` although `routes/public.ts` sends `Cache-Control: no-store` on that route; the service worker writes to Cache Storage regardless, so a shared device keeps the last card status for up to an hour. (2) `SW_JS` keeps a branch for `cdn.tailwindcss.com`, an origin the CSP no longer allows (`static/pwa-assets.ts`). (3) `/sw-clear` carries an inline `<script>` that the CSP blocks (OWNER-6).
- **Open decisions:** Issue #15 / `docs/engineering-campaign/TASKS.md` D6 (cardholder PWA caching review).

## 13. Deployment and operational safety

- **Purpose:** Fail-closed local testing, gated CI/CD promotion, a coverage ratchet, zero-observability cost control and build-revision verification (**Implemented**, `wrangler.toml`, `.github/workflows/ci-fast.yml`, `.github/workflows/ci.yml`, `.github/workflows/coverage.yml`, `.github/workflows/posture-watch.yml`, `playwright.config.ts`, `scripts/dev/playwright-target.mjs`). See `docs/engineering-campaign/evidence/E/CI-TIERS.md`.
- **Requirements:** Tier 0 (`.github/workflows/ci-fast.yml`, pull requests) runs `scripts/sync-js-exports.mjs`, typecheck, lint and the vectors. Tier 1 (`.github/workflows/ci.yml`, pull requests to `main` and pushes to `main`) runs the `test` job and the `e2e-local` job before either deploy job. Playwright refuses to run when `PLAYWRIGHT_BASE_URL` is unset, malformed, or names a non-loopback host without `PLAYWRIGHT_ALLOW_REMOTE=1` (D-004). Observability stays off (`wrangler.toml`).
- **Non-goals:** Deploying from pull-request branches; a persistent self-hosted CI runner.
- **Authoritative state:** `wrangler.toml` (production `boltcard-poc` on `boltcardpoc.psbt.me`, staging `boltcard-poc-staging` on `boltcard-staging.psbt.me`, DO migration tags `v1`–`v3`, KV `UID_CONFIG`), `.github/workflows/*.yml`, `tests/coverage/baseline.json` and the injected `__BUILD_REVISION__` (`utils/buildInfo.ts`).
- **Invariants:** `deploy-staging` needs `[test, e2e-local]` and `deploy-production` needs `deploy-staging`; both run only on a push to `main` (`tests/ci/workflows.test.ts` pins the gate sets). The production job deploys with `wrangler deploy --define "__BUILD_REVISION__:…"` and checks the deployed revision with `scripts/ci/check-deploy-version.sh`. `scripts/ci/check-test-results.mjs` fails a run whose test report is missing or empty (`tests/ci/checkTestResults.test.ts`). `npm run coverage:check` (`scripts/coverage/run.mjs`) compares merged coverage with `tests/coverage/baseline.json`.
- **Normal operation:** `npm run dev` starts an isolated local Worker on a free loopback port (`scripts/dev/worker.mjs`); `npm run test:e2e:local` runs Playwright against it. `.github/workflows/posture-watch.yml` runs `scripts/live-flag-verify.mjs --expect default-off` daily. `.github/workflows/coverage.yml` runs the coverage ratchet on a schedule. `.github/workflows/ci-hardware.yml` is manual only, needs the runner label `nfc-hardware-lab` and an explicit `I_AUTHORIZE_CARD_WRITES=YES` for write tiers.
- **Failure modes and recovery:** A failed revision read-back or smoke check fails the deploy job. `rateLimiter.ts` answers `allowed: true` when `RATE_LIMITS` is not bound (OWNER-1). *Older-doc notes:* (1) `docs/engineering-campaign/TEST-MATRIX.md` says the coverage ratchet (unit A3) was planned and not started; `scripts/coverage/run.mjs`, `package.json` (`coverage:check`) and `.github/workflows/coverage.yml` implement it. (2) `AGENTS.md` says only `public/static/css/tailwind.css` remains under `public/`; `public/static/js/nfc-uid.js`, `public/static/js/test-error.js` and `public/static/js/shift-report.js` are also on disk and unserved.
- **Concurrency assumptions:** `ci.yml` groups runs by pull request or ref with `cancel-in-progress` true for pull requests and false for pushes, so pushes to `main` are serialised (D-027).
- **Verification:** `tests/ci/workflows.test.ts` (unit), `tests/ci/wranglerConfig.test.ts` (unit), `tests/ci/deployReadback.test.ts` (unit), `tests/ci/checkTestResults.test.ts` (unit), `tests/dev/playwrightTarget.test.ts` (unit), `tests/dev/e2eLocal.test.ts` (unit), `tests/buildProvenance.test.ts` (unit). A live GitHub Actions run, the deployed Cloudflare configuration and its secrets are **Not verified** from this repository.
- **Known limitations:** `wrangler.toml` sets neither `WORKER_ENV = "production"` (OWNER-2) nor a `RATE_LIMITS` binding (OWNER-1). The `hardware-lab` environment referenced by `ci-hardware.yml` has no confirmed protection rule (OWNER-13).
- **Open decisions:** OWNER-1 (`RATE_LIMITS` binding or a fail-safe limiter); OWNER-2 (`WORKER_ENV` migration, `docs/engineering-campaign/evidence/E/MIGRATION-WORKER-ENV.md`); OWNER-13 and D-027 (CI posture changes); PR #113 and issue #50 (`docs/engineering-campaign/FINAL-REPORT.md`).

---

## Traceability

| Area | Design statement | Code entry point | Pinning test file | Tier |
|---|---|---|---|---|
| 1. Identity and auth | SUN decrypt and AES-CMAC match the 46 locked vectors | `boltCardHelper.ts`, `keygenerator.ts` | `tests/ntag424Vectors.test.ts` | unit |
| 1. Identity and auth | Malformed SUN input is refused | `utils/cardAuth.ts` | `tests/conformance/sunNegatives.test.ts` | unit |
| 1. Identity and auth | `REFUSE_WINDOWED_MAC` refuses a windowed card at step 1 | `handlers/lnurlwHandler.ts`, `utils/envFlags.ts` | `tests/refuseWindowedMac.test.ts` | unit |
| 1. Identity and auth | `CARD_INFO_REQUIRE_CMAC` turns a failed CMAC on `/card/info` into 403 | `handlers/cardDashboardHandler.ts` | `tests/security/cardInfoCmac.test.ts` | unit |
| 1. Identity and auth | `POST /login` with `(p, c)` fails closed when no candidate verifies | `handlers/loginHandler.ts` | `tests/loginHandler.test.ts` | unit |
| 1. Identity and auth | `KEY_ENDPOINTS_AUTH=operator` gates key-material routes | `middleware/withKeyEndpointAuth.ts` | `tests/keyEndpointAuth.test.ts` | unit |
| 2. Lifecycle | The `canWithdraw()` allow-list gates handlers and DO balance writes | `utils/constants.ts`, `durableObjects/cardReplay/balanceHandlers.ts` | `tests/integration/withdrawal-lifecycle.test.ts` | integration |
| 2. Lifecycle | A terminate between handler check and write cannot be debited | `durableObjects/cardReplay/balanceHandlers.ts` | `tests/fault/fault-6-terminate-toctou.fault.ts` | fault |
| 2. Lifecycle | The activation form refuses a key downgrade and a payment-method change | `handlers/activateCardHandler.ts` | `tests/integration/activationForm.test.ts` | integration |
| 3. Dummy keys | Per-card recovery derives missing K3/K4 or refuses with 422 | `handlers/getKeysHandler.ts` | `tests/getKeysHandler.percard.test.ts` | unit |
| 3. Dummy keys | The per-card payment fallback is gated on `ENABLE_PERCARD_FALLBACK` | `boltCardHelper.ts` | `tests/conformance/percardFallback.test.ts` | unit |
| 3. Dummy keys | `WORKER_ENV=production` guards the dev defaults | `keygenerator.ts`, `middleware/operatorAuth.ts` | `tests/security/workerEnvGuards.test.ts` | unit |
| 4. Replay | Claims are scoped by key version and survive lifecycle changes | `durableObjects/cardReplay/schema.ts` | `tests/integration/claimVersions.test.ts` | integration |
| 4. Replay | The claim is checked before settlement; first callback wins | `handlers/lnurlHandler.ts`, `durableObjects/cardReplay/tapHandlers.ts` | `tests/integration/claimOrder.test.ts` | integration |
| 4. Replay | `REPLAY_ENFORCE` turns a replayed counter into 409 | `utils/validateCardTap.ts` | `tests/replayEnforce.test.ts` | unit |
| 4. Replay | `K1_FRESH` issues single-use, time-bound challenges | `durableObjects/cardReplay/k1ChallengeHandlers.ts` | `tests/k1Fresh.test.ts` | unit |
| 5. Settlement | Operator top-up and POS charge are idempotent per key | `durableObjects/cardReplay/balanceHandlers.ts` | `tests/do/idempotencyConcurrency.real.test.ts` | DO |
| 5. Settlement | A retried submission after a dropped response is applied once | `handlers/topupHandler.ts`, `handlers/posChargeHandler.ts` | `tests/e2e/idempotency.spec.ts` | browser |
| 5. Settlement | An uncertain CLN REST outcome is recorded `unknown` | `handlers/lnurlHandler.ts` | `tests/settlementOutcome.test.ts` | unit |
| 5. Settlement | External answers map to status, outcome and wallet reply | `handlers/proxyHandler.ts`, `handlers/lnurlPayHandler.ts` | `tests/adapters/clnrest.contract.test.ts` | unit |
| 6. Accounting | Ledger invariants hold over random operation sequences | `durableObjects/cardReplay/balanceHandlers.ts`, `tests/ledger/referenceLedger.ts` | `tests/integration/ledger/ledgerModel.test.ts` | integration |
| 6. Accounting | Concurrent shifts do not lose shift records | `utils/shiftSummary.ts` | `tests/integration/f7-shift-summary-concurrency.test.ts` | integration |
| 6. Accounting | Only a POS charge can be voided, once | `handlers/voidHandler.ts`, `durableObjects/cardReplay/balanceHandlers.ts` | `tests/do/voidRule.real.test.ts` | DO |
| 6. Accounting | Audit export and shift report enforce auth and bounds | `handlers/reportsHandler.ts` | `tests/integration/audit-and-shift-reports.test.ts` | integration |
| 7. Backup and restore | Bad rowids, nulls, bounds and reserved keys are refused before any delete | `durableObjects/cardReplay/stateExportHandlers.ts` | `tests/integration/f8-restore-numeric-contract.test.ts` | integration |
| 7. Backup and restore | The in-memory mock and the real DO agree on import contracts | `durableObjects/cardReplay/stateExportHandlers.ts` | `tests/do/mockConformance.test.ts` | DO |
| 8. NFC and browser | One `NDEFReader` owner in `static/js/nfc.js` | `static/js/nfc.js` | `tests/nfcHoldSource.test.ts` | unit |
| 8. NFC and browser | NFC hold states and indicators | `static/js/nfc.js` | `tests/e2e/nfc-hold.spec.ts` | browser |
| 8. NFC and browser | USB keyboard-wedge input charges like a tap without Web NFC | `static/js/tap-input.js`, `static/js/pos.js` | `tests/e2e/pos-keyboard-wedge.spec.ts` | browser |
| 8. NFC and browser | `/nfc-uid` and `/test-error` run with no inline script and no CSP violation | `routes/public.ts`, `handlers/testErrorHandler.ts` | `tests/e2e/inline-script-pages.spec.ts` | browser |
| 9. Virtual and sim | The APDU-level card model answers EV2 and SDM commands | `tools/ntag424/card.ts`, `tools/ntag424/vpcd-bridge.mjs` | `tests/ntag424/lifecycle.test.ts` | unit |
| 9. Virtual and sim | Vendored browser libraries match their SHA-256 pins | `static/js/vendor-aes-js.js`, `static/js/vendor-qrcodejs.js` | `tests/security/vendoredAssets.test.ts` | unit |
| 10. Interop | Go, Rust and JS agree on SUN and derivation | `boltCardHelper.ts`, `keygenerator.ts` | `tests/conformance/crossLanguage.test.ts` | unit |
| 10. Interop | The BOLT 11 decoder matches published invoices and outside decoders | `utils/bolt11.ts` | `tests/conformance/bolt11PublishedKat.test.ts` | unit |
| 10. Interop | Host-side programming with `bolty-rs` (**Proposed**) | none | Not verified | none |
| 11. Journeys | The node tier reproduces the golden transcripts | `tests/journeys/runner.ts` | `tests/journeys/journeys.test.ts` | unit |
| 11. Journeys | The browser tier reproduces the golden transcripts | `tests/journeys/browser.ts`, `tests/journeys/ports.ts` | `tests/e2e/journeys.spec.ts` | browser |
| 12. PWA and offline | Manifest, `/sw.js` headers and body, `/card/info` branch | `static/pwa-assets.ts`, `routes/static.ts` | `tests/e2e/pwa.test.ts` | unit |
| 12. PWA and offline | Offline service-worker behaviour in a real browser | `static/pwa-assets.ts` | Not verified | browser |
| 13. Deploy safety | Deploy jobs need every gate job; pushes to `main` are serialised | `.github/workflows/ci.yml` | `tests/ci/workflows.test.ts` | unit |
| 13. Deploy safety | An empty or missing test report fails the run | `scripts/ci/check-test-results.mjs` | `tests/ci/checkTestResults.test.ts` | unit |
| 13. Deploy safety | Playwright fails closed without an explicit target, and against a loopback Worker its browser reaches no other host; a local Worker names its loopback address in every link | `playwright.config.ts`, `scripts/dev/playwright-target.mjs`, `scripts/dev/lib.mjs` (`wranglerDevArgs`) | `tests/dev/playwrightTarget.test.ts`, `tests/dev/worker.test.ts`, `tests/activatePageHandler.test.ts`, `tests/e2e/link-attributes.spec.ts` | unit, browser |
| 13. Deploy safety | `Cache-Control: no-store` on auth, key and cardholder responses | `middleware/withOperatorAuth.ts`, `routes/public.ts` | `tests/security/responseHeadersAndCaching.test.ts` | unit |
