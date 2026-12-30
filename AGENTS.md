# Boltcard Cloudflare Worker — Agent Context

## Architecture

- **Runtime**: Cloudflare Workers (no Node.js APIs)
- **Routing**: itty-router v5, split into domain modules under `routes/` (`public.ts`, `operator.ts`, `api.ts`, `admin.ts`, `static.ts`)
- **Route registration**: Each route module exports a `register*Routes(router)` function called from `index.ts` (~108 lines: rate limiting, security headers, catch-all: 404 for `/api`, `/static` and `/boltcards` paths and for scanner paths, 204 for well-known noise paths such as `/favicon.ico`, and a redirect to `/` for other unknown pages)
- **Auth middleware**: `withOperatorAuth` from `middleware/withOperatorAuth.ts` — wraps handlers with CSRF validation + session cookie injection
- **Storage**: Durable Objects (SQLite-backed) for card config + replay protection + balance + card state (`getUidConfig.ts` reads `/get-config`); KV namespace `UID_CONFIG` for the card index, audit log and shift summaries
- **DO facade**: `card/doFacade.ts` — shared transport helpers (getCardStub, doPost, doStateTransition, etc.) used by all `card/*.ts` domain modules
- **Card domain modules**: `card/taps.ts`, `card/balance.ts`, `card/lifecycle.ts`, `card/config.ts`, `card/analytics.ts`, `card/export.ts`, `card/k1Challenges.ts` — barrel re-exported via `replayProtection.ts` for backward compatibility
- **Handler factory**: `withCardTap()` from `utils/cardHandler.ts` — eliminates boilerplate (method check, body parse, card validation, try/catch) across financial handlers
- **Static assets**: Compiled Tailwind CSS served from Worker (`static/tailwind-css.ts`); JS served via `static/js/exports.ts` + `registry.ts` with SHA-256 ETags
- **Cashu integration**: Optional payment method (`payment_method: "cashu"`) that proxies card taps to lnforward for Cashu/Lightning settlement — see [Cashu Payment Method](#cashu-payment-method) section below
- **DO concurrency**: Each card maps to one Durable Object instance (keyed by UID, `card/doFacade.ts`). An instance runs one request at a time only until its handler's first `await`; after that, other requests to the same card can interleave. Correctness does not rest on single-threading: after parsing the request body, each Durable Object route (`durableObjects/cardReplay/`) runs its read-check-write as synchronous SQL with no `await` in between (`tap_claims`, unique per key version and counter; `counter_marks`; `replay_state`; the idempotency-key lookup in `balanceHandlers.ts`); the withdrawal callback claims the tap before it checks the balance (`handlers/lnurlHandler.ts`: record, claim, `409` when unclaimed, then debit); operator top-up, the login page's top-up and POS charge accept an idempotency key (`utils/schemas.ts`). Not covered by that: the audit log and the shift summary are written to KV after the ledger has answered and not atomically with it: the audit log at least once, the shift summary once per operation that carries an idempotency key (D-039) (`utils/auditLog.ts`, `utils/shiftSummary.ts`). Report an interleaving together with the code path that produces it.
- **Crypto**: `@ntag424/crypto` (re-exported via `cryptoutils.ts`) for Worker AES-ECB/CMAC; `aes-js` (`devDependencies`, vendored as `static/js/vendor-aes-js.js`) for the browser virtual card simulator and tests; `@noble/secp256k1` + `@scure/base` + `@noble/hashes` for bolt11
- **Key derivation**: deterministic from UID + ISSUER_KEY via `keygenerator.ts`
- **Architecture map**: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) — trust boundaries, routing, card authentication, lifecycle, state ownership, financial operations, browser code, simulators, the deploy path and known limitations, each statement tied to its source file

## Experimental deployment and dummy keys (owner policy, 2026-12-13)

- **The deployment is experimental.** `https://boltcardpoc.psbt.me` (Worker `boltcard-poc`) and `https://boltcard-staging.psbt.me` (the `staging` environment) are not a production financial service. Balances are synthetic: the default payment method `fakewallet` keeps an integer in the card's Durable Object and nothing backs it (`getUidConfig.ts`, `card/balance.ts`, `PAYMENT_METHOD` in `utils/constants.ts`).
- **A change reaches the deployment only through a verified, independently reviewed pull request to `main`.** `.github/workflows/ci.yml` runs the jobs `test` and `e2e-local` on every pull request. A push to `main` then runs `deploy-staging` (`wrangler deploy --env staging`) and, after it, `deploy-production`; each reads the revision back from `GET /status` (`scripts/ci/check-deploy-version.sh`), and production also runs `scripts/live-smoke-test.mjs`. Nobody deploys by hand (`npm run deploy` exists and is not the way a change reaches the deployment). Before a merge: the regression suite is green; an independent review covered authentication, balances, settlement, lifecycle, migrations and the deploy configuration; the change keeps the dummy keys working; a schema or migration change is safe for existing Durable Object data; the previous known-good deployment is identified. After a deploy: `GET /status` answers on both hosts, the service is available, and the pipeline's `Production smoke test` (`scripts/live-smoke-test.mjs https://boltcardpoc.psbt.me`) passed with its output kept as evidence, as was `node scripts/live-flag-verify.mjs <base>` (`live-flag-verify.mjs` records the flag posture and asserts it only with `--expect default-off`). A material regression is fixed by a pull request on `main` that reverses the change; the defect is then reproduced and fixed on a local checkout.
- **Routine tests run locally or against an isolated local Worker.** `npm run dev`, `npm run test:e2e:local` and the in-process tiers (`npm test`, `npm run test:do`, `npm run test:integration`) do not reach the deployment (`scripts/dev/e2e-local.mjs` refuses any target that is not loopback). A test against the deployment is an explicit opt-in (`scripts/live-*.mjs`; the browser suite needs `PLAYWRIGHT_BASE_URL` and, for a host that is not loopback, `PLAYWRIGHT_ALLOW_REMOTE=1`), is named as a test against the deployment, and uses its own synthetic card identities. No load or stress test runs against the deployment.
- **Dummy keys are mandatory.** They come from `keys/*.csv` through `node scripts/build_keys.js` into `utils/generatedKeyData.js`, or from the deterministic derivation in `keygenerator.ts` (`getDeterministicKeys(uidHex, env, version)`: UID, `ISSUER_KEY` and key version). They are not random secrets and are not generated at run time, so a restart cannot lose them. Without `ISSUER_KEY` the derivation uses the public development key `00000000000000000000000000000001` and refuses to run when `WORKER_ENV` is `production`. Before and after a card is programmed, record its lifecycle state and key provenance; the Durable Object keeps `state`, `latest_issued_version`, `active_version`, `key_provenance`, `key_fingerprint` and `key_label` (`durableObjects/cardReplay/schema.ts`). Keep K0 known: without it the card cannot be programmed again (`docs/KEY-RECOVERY.md`, `docs/troublesome-cards.md`).
- **A physical card is written to only with its configuration known first**: key set, access rights, key-change permissions, file settings and counter behaviour. Never turn on an irreversible setting on a reusable card (the NTAG 424 random-identifier setting, a configuration lock) and never run a destructive endurance test on one. A risky experiment runs on a virtual card (the `/virtual` page, `tools/ntag424/`, `tools/vpcsc/`) or on a card the owner has named as expendable. A server-side transition (`keys_delivered`, `active`, `wipe_requested`) records an instruction, not a proof that the chip changed.
- **The card test keys are public on purpose.** The repository is public and contains `keys/` and `utils/generatedKeyData.js` (`docs/engineering-campaign/SECURITY-FINDINGS.md`, OWNER-14; `docs/engineering-campaign/DECISIONS.md`, D-035). Every other credential is protected: an issuer key that is not bundled, the `ISSUER_KEY` of a real deployment, session secrets, API tokens, Cloudflare credentials and the Lightning `Rune`. This policy weakens nothing; authentication, authorization, replay protection and accounting stay as tested.
- **Before real funds are used, each of the following is required. None of it is done; it is outside the campaign.** Confidential issuer keys outside the public repository, with a new key family. Keys that cannot be derived from public data. The per-card fallback left off (`ENABLE_PERCARD_FALLBACK`, `utils/keyLookup.ts`; off unless the binding is `"1"` or `"true"`). Reconciliation against the Lightning node. A custody, rotation and compromise procedure for keys. A review of the deployed configuration. Amounts and limits reviewed as real money.

## Payment Methods

| Method | Flow | Balance source | Ledger | Real Lightning | Multi-currency |
|--------|------|---------------|--------|----------------|----------------|
| `fakewallet` | Internal accounting via DO balance | DO balance | Yes (DO) | No | No |
| `clnrest` | POST to Core Lightning REST API | CLN node | No (CLN) | Yes | No |
| `proxy` | Relay to downstream LNBits | Upstream | No | Yes | No |
| `cashu` | Proxy to lnforward Cashu backend | Cashu mint proofs | No (mint) | Yes (via mint) | Yes (BTC, USD, EUR) |
| `lnurlpay` | LNURL-pay flow (POS cards) | Lightning provider | No | Yes | No |
| `twofactor` | NFC-based 2FA | N/A | N/A | N/A | N/A |

### Cashu Payment Method

When `payment_method: "cashu"`, boltcard acts as a stateless NFC frontend. All payment settlement is handled by lnforward (a separate Cloudflare Worker at `lnurl.psbt.me`). boltcard does NOT maintain a DO balance for cashu cards — the Cashu mint IS the ledger.

**Architecture:**
```
Card tap → boltcard decrypts CMAC → detects cashu mode
  → proxies p,c params to lnforward /boltcard endpoint
  → lnforward validates, queries Cashu proof balance via coco Manager
  → returns withdrawRequest JSON with callback pointing to lnforward
  → boltcard passes JSON through to wallet
  → wallet pays → calls lnforward callback directly
  → lnforward melts Cashu proofs → Lightning settles
  → boltcard has zero DO state for this card
```

**Card config:**
```json
{
  "payment_method": "cashu",
  "cashu": { "backend_url": "https://testnet.lnurl.psbt.me/boltcard" }
}
```

**What works with cashu mode:**
- Card tap → LNURL-withdraw (proxied to lnforward)
- Balance check (`/api/balance-check` — queries upstream)
- CMAC validation (deferred to lnforward)

**What does NOT work with cashu mode:**
- POS charges (`/operator/pos/charge`) — cashu cards rejected with clear error
- Top-up (`/operator/topup/apply`) — use Lightning payment to fund Cashu wallet instead
- Refund (`/operator/refund/apply`) — use lnforward admin API to export Cashu tokens
- Event mode (reconciliation, void, shift reports) — cashu cards invisible to DO-based reports

**Deployment requirements:**
1. lnforward must be deployed with `BOLTCARD_K1` and `BOLTCARD_ISSUER_KEY` secrets matching boltcard's `ISSUER_KEY`
2. Card must be registered on BOTH services (boltcard DO + lnforward D1)
3. Cashu wallet must be funded (Lightning payment to card's lnforward Lightning Address)
4. Both services must share the same K1/K2 key derivation (same `ISSUER_KEY`)

**Multi-currency support:**
Cashu mints can hold BTC (sat), USD, EUR, etc. Configure lnforward routes with the desired mint+unit. The `stablenut.cashu.network` mint supports USD and EUR today.

## Card Lifecycle States

```
(no DO row) ──────────────────────────────────────────────→ legacy (fallback)
     │                                                         │
     │ key fetch (fetchBoltCardKeys)                            │ first tap with known issuer key
     ↓                                                         ↓
   pending ──────── first tap (CMAC validates) ──────→ discovered
     │                                                         │
     │ operator programs via /experimental/activate             │ treated like active for taps
     ↓                                                         │
   keys_delivered ──── first tap ────→ active
     │                                    │
     │                                    ├── wipe_requested → active (re-provisioned)
     │                                    ├── terminated
     │                                    └── legacy (no longer created for new cards)
     └── active_version set on activation
```

- `getUidConfig()` falls back to deterministic key generation only when no DO config row exists (`doStrictGet` returns `null`); a DO `/get-config` read error throws so callers fail closed (503) rather than silently falling back to fakewallet
- `new`/`legacy` state: no DO row, first tap triggers auto-discovery via CMAC scan
- `pending`: keys fetched but card never tapped — upgraded to `discovered` on first tap
- `discovered`: card tapped with known issuer key, not user-provisioned — treated like `active` at taps, by the login page (its wipe section on a URL tap: request-wipe; the wipe confirmation on a blank tap: terminate), by batch wipe and by the keep-version reset flow (which needs the card's own tap and marks it for wiping); batch reprovision still requires terminated (D-045, #208)
- `keys_delivered`: operator has programmed keys, first tap activates
- `wipe_requested` is a transient state; card returns to `active` after re-provisioning

### Key Provenance

Every card DO row tracks `key_provenance` indicating where its keys came from:

| Provenance | Meaning | `programmingRecommended` |
|---|---|---|
| `public_issuer` | Key is in `generatedKeyData.js` (git-tracked, auto-generated) | `true` |
| `env_issuer` | Matches `env.ISSUER_KEY` and not public | `false` |
| `percard` | Per-card import from CSV | `false` |
| `user_provisioned` | Explicitly programmed by user | `false` |
| `unknown` | Neither public nor env key | `false` |

- `classifyIssuerKey(env, hex)` from `utils/keyLookup.ts` — classifies any issuer key hex
- `fingerprintHex(hex)` — first 16 chars of sha256(key_hex), used as stable identifier
- Provenance stored in DO `card_state` table: `key_provenance`, `key_fingerprint`, `key_label`

## Dependencies — Known Quirks

### @noble/secp256k1 v3
- Requires explicit hash injection at module load:
  ```js
  import { sha256 } from "@noble/hashes/sha2.js";
  import { hmac } from "@noble/hashes/hmac.js";
  secp.hashes.sha256 = sha256;
  secp.hashes.hmacSha256 = (key, data) => hmac(sha256, key, data);
  ```

### @noble/hashes
- Import path MUST include `.js` extension: `"@noble/hashes/sha2.js"` (not `"@noble/hashes/sha2"`)

### @scure/base (not @scure/bech32)
- bech32 lives inside `@scure/base`: `import { bech32 } from "@scure/base"`
- `bech32.encode()` has a 90-char default limit — pass a large number as 3rd arg for bolt11: `bech32.encode(hrp, words, 1024)`

### @cloudflare/vitest-plugin
- Miniflare's `sql.exec()` does NOT reliably return `rowsAffected` — use `RETURNING` clause instead
- In a real workerd DO, `request.json()` on a malformed body throws a jsg.SyntaxError that ESCAPES every try/catch inside the DO and rejects the stub RPC — the dispatcher-level SyntaxError→400 catch was therefore unobservable there (ops#27 parked family) and has been removed entirely (ops#57 disposition: remove; all body-parsing handlers own the 400 directly). DO route handlers parse bodies with `parseJsonBody()` from `durableObjects/cardReplay/bodyParse.ts` (`await request.text()` + `JSON.parse`, ops#35 safe-parse decision), which keeps the failure a catchable JS SyntaxError and returns the documented `400 {error:"Invalid JSON body"}`
- In a real workerd DO, binding a non-integer value to an INTEGER PRIMARY KEY (rowid alias) — e.g. an `/import-state` tap `counter:"abc"` or `5.5` — throws `jsg.Error: datatype mismatch: SQLITE_MISMATCH` that likewise ESCAPES the DO's catch and rejects the stub RPC (ops#37 wave 3 parked family). The same escaped class covers insert-time constraint failures: a NOT NULL violation surfaces as `jsg.Error: NOT NULL constraint failed ... SQLITE_CONSTRAINT_NOTNULL` that ALSO escapes the catch (ops#65 finding — the "catchable dispatcher 500" premise was wrong), and a duplicate rowid bind as `SQLITE_CONSTRAINT_PRIMARYKEY` with the import PARTIALLY applied (ops#71 finding). Per the ops#42/ops#65/ops#71 pre-validate decisions, `handleImportState` (`durableObjects/cardReplay/stateExportHandlers.ts`) validates rowid-alias binds (`taps[].counter`, `transactions[].id`/`.counter`: null, JS integer, or losslessly-integer-coercible decimal string — hex/octal/binary literals excluded), required NOT NULL fields (`replay_state.last_counter`, `card_state.state`/`.latest_issued_version` — balance is `?? 0`-defaulted, taps `created_at`/`updated_at`, transactions `amount`/`balance_after`/`created_at`), AND duplicate effective rowid keys (coercion-equal forms plus the body-deterministic taps auto-assignment simulation — SQLite assigns largest-so-far+1, so negatives pull the next null down; transactions dedupe explicit ids only, since AUTOINCREMENT nulls read the persisted sequence high-water) BEFORE the DELETE phase, returning dispatcher-controlled `400 {error:"Invalid import body: ..."}`; `tests/replayNamespace.ts` imports the same validators (ops#67 dedupe — parity by construction, not hand-syncing), and the formerly parked conformance cases assert full mock-vs-real parity
- DO integration tests use unique DO IDs per test (auto-incrementing counter) — no state leakage
- Tests run in `vitest.do.config.js` with `cloudflareTest` plugin — NOT in the main vitest config

## Bolt11 Invoice Format (BOLT #11)

- HRP: `lnbc` + amount (e.g. `lnbc20u`, `lnbc500n`, `lnbc10p`) + `1` separator
- Data: 5-bit words encoding timestamp (35 bits) + tagged fields + signature (65 bytes)
- Tag types: 1=payment_hash, 13=description, 6=expiry, 19=payee, 23=purpose_hash
- Signature: r(32) || s(32) || footer(1) where footer bit 0 = recovery flag

## Fakewallet POS Flow

1. Card tap → `GET /?p=XXX&c=YYY` → `handleLnurlw()` → `constructWithdrawResponse()`
2. POS receives `{tag:"withdrawRequest", callback, k1, minWithdrawable, maxWithdrawable}`
3. POS calls `GET /api/fake-invoice?amount=XXXX` → `{pr: "lnbc..."}`
4. POS calls callback: `GET /boltcards/api/v1/lnurl/cb/PVALUE?k1=K1VALUE&pr=lnbc...&amount=XXXX`
5. Handler: decrypt p, validate CMAC, record tap, `processWithdrawalPayment()` → `debitCard()`

### k1=c Convention

The LNURL-withdraw response sets `k1` to the card's CMAC value (`c` parameter), not a random challenge. This is a boltcard convention: the callback includes `k1` which the server matches against the original `c` to verify the callback is for the correct card tap. See `constructWithdrawResponse()` in `handlers/withdrawHandler.ts`.

**`K1_FRESH` (audit #13, default OFF)**: env flag switching the fakewallet/clnrest withdraw flow to a random server-stored challenge (Go parity) — 16 random bytes hex, per-card DO (`card/k1Challenges.ts`, DO `/k1-issue` + `/k1-verify`), single-use, TTL `K1_FRESH_TTL_SECONDS` (default 60s, Go `lnurlw_request_timeout_sec`). Under the flag the callback authorizes on possession of the challenge (CMAC skipped at callback, exactly like Go's `Get_payment_k1`); wallet re-queries of step 1 each keep their own outstanding challenge. Unset keeps `k1=c` — the HIL/bench convention.

**`REFUSE_WINDOWED_MAC` (issue #132, default OFF)**: a card whose SDM MAC input is not empty (`SDMMACInputOffset = 7`, what `scripts/pcscd-bridge.py` writes) passes step 1 through the MAC-window fallback in `validateCmac()`, but the `k1 = c` callback verifies the CMAC again with no window (the callback address carries the CMAC as `k1`, so `buildMacWindowData` finds none) and refuses it. Fails closed; standard Bolt Cards (empty window) are not affected. Unset keeps that (step 1 `200`, callback `403`). Truthy makes step 1 of the fakewallet/clnrest flow refuse the same tap with `403` before anything is recorded: `needsMacWindow()` in `handlers/lnurlwHandler.ts` asks the callback's own check with the callback's inputs, so the two steps cannot disagree. No effect under `K1_FRESH`. Whether to refuse early or rebuild the window at the callback is the owner's decision (issue #132); the Go reference and bolty-rs implement no window and refuse such a card.

**Cashu cards are outside `K1_FRESH`**: `routeByPaymentMethod()` in `handlers/lnurlwHandler.ts` returns `handleProxy(...)` on the proxy and cashu branches before it reaches the `K1_FRESH` code, which applies to fakewallet/clnrest cards only. boltcard issues no k1 for a cashu card and never verifies one — lnforward's `withdrawRequest` passes through, and the wallet calls lnforward's callback directly. That k1 is **lnforward's, and already fresh-by-default**: a fresh random 32-hex per request since its first boltcard commit, D1-backed and single-use since migration 0010. No `K1_FRESH` flag is needed on lnforward — it never had a legacy `k1 = c` mode for a flag to preserve. Its lifetime is a hardcoded 300 s until lnforward#29 lands the `K1_TTL_SECONDS` knob (default 300). The callbacks diverge by decision (amperstrand-ops#75; the division note under the audit-#13 table): a consumed k1 presented again gets 400 "Unknown or already used k1" here, and 200 `{"status":"OK"}` from lnforward, which spends nothing a second time.

## Identity / Access Control Demo

1. User taps card on `/identity` page → Web NFC reads NDEF URL → extracts p and c params
2. Page calls `GET /api/verify-identity?p=XXX&c=YYY`
3. Handler: decrypt UID via `extractUIDAndCounter()`, validate CMAC, check KV enrollment
4. Returns `{ verified: true, uid, maskedUid, profile }` or `{ verified: false, reason }` (missing/malformed params return HTTP 400 with `{ verified: false, reason }`; KV errors return HTTP 500 with `{ verified: false, reason }`)
5. Page shows deterministic fake profile (name, role, department, clearance) derived from UID; a refusal shows the denied state with the reason and disables emoji saving
6. Only cards with explicit KV entries pass identity check (deterministic fallback cards are rejected)
7. **`IDENTITY_DEMO_FALLBACK` (unit C9w, issue #135, default OFF)**: env flag (`utils/envFlags.ts` `identityDemoFallbackEnabled`, declared in `types/core.ts`). Unset fails closed on every invalid, missing, or unenrolled tap (production and staging both run with it unset in `wrangler.toml`). For a live demo without KV enrollment, enable it by setting `IDENTITY_DEMO_FALLBACK` to a quoted string — `"1"`, `"true"`, `"on"`, or `"enforce"` — in `[vars]` / Worker environment variables (or `npx wrangler dev --host 127.0.0.1:8787 --var IDENTITY_DEMO_FALLBACK:1`); `POST /api/identity/profile` never uses the demo fallback.

## Routes

| Method | Path | Handler | Purpose |
|--------|------|---------|---------|
| GET | `/` | `handleLnurlw()` / `handleIdentityPage()` / `handleLoginPage()` | Card tap entry point (LNURL-withdraw when `p` & `c` non-HTML, identity page when `p` & `c` HTML, login page otherwise) |
| GET | `/status` | `handleStatus()` | Health check + KV and DO connectivity |
| ALL | `/boltcards/api/v1/lnurl/cb*` | `handleLnurlpPayment()` | LNURL-withdraw payment callback |
| GET | `/lnurlp/cb` | `handleLnurlPayCallback()` | LNURL-pay callback (POS cards) |
| GET | `/2fa` | `handleTwoFactor()` | TOTP + HOTP one-time passwords |
| GET | `/login` | `handleLoginPage()` | Login page |
| POST | `/login` | `handleLoginVerify()` | Login verification |
| GET | `/pos` | redirect → `/operator/pos` | Fakewallet POS payment |
| GET | `/debug` | `handleDebugPage()` | Tabbed debug console (Console, Identify, Wipe, 2FA, Identity, POS, Virtual Card) |
| GET | `/test-error` | `handleTestErrorPage()` | Operator test error page |
| GET | `/identity` | `handleIdentityPage()` | Identity/access control demo |
| GET | `/credential` | `handleCredentialPage()` | Verifiable Credential demo (NFC tap → issue VC-JWT) |
| GET | `/verify` | `handleVerifyPage()` | Standalone VC verifier (paste JWT/DI/SD-JWT, no NFC needed) |
| GET | `/card` | `handleCardPage()` | Cardholder dashboard (NFC scan) |
| GET | `/card/info` | `handleCardInfo()` | Card status API (JSON) — returns unified history, analytics, payment method |
| GET | `/virtual` | `handleVirtualCardPage()` | Virtual card simulator (create, view keys, simulate taps, auto-test lifecycle) |
| GET | `/decode` | `handleDecodePage()` | BOLT11 invoice decoder page |
| GET | `/nfc-uid` | inline | Minimal Web NFC UID reader page |
| POST | `/api/card/lock` | `handleCardLock()` | Cardholder self-service card lock (CMAC auth) |
| POST | `/api/card/reactivate` | `handleCardReactivate()` | Cardholder self-service re-provision (NFC tap, version advance) |
| GET | `/api/fake-invoice` | `handleFakeInvoice()` | Generate fake bolt11/SPAYD/UPI/payto for fakewallet |
| GET | `/api/verify-identity` | `handleIdentityVerify()` | Identity verification API |
| POST | `/api/identity/profile` | `handleIdentityProfileUpdate()` | Identity profile update |
| GET | `/api/vc/keys` | `handleVirtualCardKeys()` | Virtual card key generation (`withKeyEndpointAuth`) |
| GET | `/api/credential` | `handleCredentialIssue()` | Issue VC-JWT (card CMAC auth, `?alg=ES256\|EdDSA`) |
| GET | `/api/credential/issuer` | `handleCredentialIssuer()` | VC issuer did:key identifier |
| POST | `/api/verify-credential` | `handleCredentialVerify()` | Verify a VC-JWT signature + expiry |
| GET | `/pair-nostr` | `handlePairingPage()` | Nostr identity pairing page (NIP-07) |
| POST | `/api/pair-nostr` | `handlePairNostr()` | Link card UID to Nostr npub in KV |
| POST | `/api/unpair-nostr` | `handleUnpairNostr()` | Remove Nostr identity pairing from card |
| POST | `/api/identify-card` | `handleIdentifyCard()` | Operator card identification |
| POST | `/api/identify-issuer-key` | `handleIdentifyIssuerKey()` | Tap-to-detect issuer key + version |
| POST | `/api/balance-check` | `handleBalanceCheck()` | Card balance query |
| GET | `/api/pos/menu` | `handleMenuGet()` | POS menu retrieval (JSON) |
| GET | `/api/receipt/:txnId` | `handleReceipt()` | Transaction receipt |
| GET | `/api/keys` | `handleGetKeys()` | Key listing (GET) |
| POST | `/api/keys` | `handleGetKeys()` | Key listing (POST) |
| GET | `/api/bulk-wipe-keys` | `handleBulkWipeKeys()` | Bulk wipe key candidates (GET) |
| POST | `/api/bulk-wipe-keys` | `handleBulkWipeKeys()` | Bulk wipe key candidates (POST) |
| GET | `/api/debug/virtual-card-keys` | `handleVirtualCardKeys()` | Virtual card key generation (operator auth) |
| POST | `/api/client-error` | `handleClientError()` | Client-side error reporting |
| POST | `/api/client-log` | `handleClientLog()` | Client-side log reporting |
| OPTIONS | `/api/client-log` | `handleClientLogOptions()` | CORS preflight for client log reporting |
| GET | `/api/decode` | `handleDecodeApi()` | BOLT11 invoice decode (JSON) |
| ALL | `/api/v1/pull-payments/:pullPaymentId/boltcards` | `fetchBoltCardKeys()` | Pull-payment boltcard keys (`withKeyEndpointAuth`) |
| GET | `/operator/login` | `handleOperatorLoginPage()` | Operator PIN login page |
| POST | `/operator/login` | `handleOperatorLogin()` | Operator PIN verify |
| POST | `/operator/logout` | `handleOperatorLogout()` | Operator session logout |
| GET | `/operator` | redirect → `/operator/pos` | Operator dashboard |
| GET | `/operator/cards` | `handleCardAuditPage()` | Card registry audit page |
| GET | `/operator/cards/data` | `handleCardAuditData()` | Card registry data (JSON) |
| POST | `/operator/cards/batch` | `handleCardBatchAction()` | Batch card operations (terminate/wipe/activate/reprovision) |
| POST | `/operator/cards/repair` | `handleIndexRepair()` | Card index repair (sync KV with DO state) |
| GET | `/operator/cards/:uid/export` | `handleCardExport()` | Export card DO state (JSON) |
| POST | `/operator/cards/:uid/restore` | `handleCardRestore()` | Restore card DO state from export |
| GET | `/operator/health` | `handleHealthPage()` | Operator health dashboard page |
| GET | `/operator/health/data` | `handleHealthData()` | Operator health dashboard data (JSON: system, latency, financial totals, recent events; `cards` is null; an unread figure is `null`, never zero) |
| GET | `/operator/health/cards` | `handleHealthCards()` | Health dashboard card figures, one page of the card index per request (JSON, `cursor` names the next page) |
| GET | `/operator/audit/export` | `handleAuditExport()` | Operator audit log export |
| GET | `/operator/shift/report` | `handleShiftReportPage()` | Operator shift report page |
| GET | `/operator/pos` | `handlePosPage()` | POS terminal |
| POST | `/operator/pos/charge` | `handlePosCharge()` | POS charge submit |
| GET | `/operator/pos/menu` | `handleMenuEditorPage()` | Menu editor page |
| PUT | `/operator/pos/menu` | `handleMenuPut()` | Menu update |
| GET | `/operator/topup` | `handleTopupPage()` | Card top-up page |
| POST | `/operator/topup/apply` | `handleTopupApply()` | Top-up submit |
| GET | `/operator/refund` | `handleRefundPage()` | Card refund page |
| POST | `/operator/refund/apply` | `handleRefundApply()` | Refund submit |
| GET | `/operator/reconciliation` | `handleReconciliationPage()` | Reconciliation dashboard |
| GET | `/operator/reconciliation/data` | `handleReconciliationData()` | Reconciliation data (JSON) |
| GET | `/operator/void` | `handleVoidPage()` | Void transaction page |
| POST | `/operator/void/apply` | `handleVoidApply()` | Void transaction submit |
| GET | `/operator/void/transactions` | `handleVoidTransactions()` | Card charge transactions (JSON) |
| GET | `/experimental/nfc` | redirect → `/debug#console` | Redirects to unified console |
| GET | `/experimental/activate` | `handleActivatePage()` | Card programming + activation |
| GET | `/experimental/activate/form` | `handleActivateForm()` | Activation form page |
| POST | `/experimental/activate/form` | `handleActivateCardSubmit()` | Card activation submit |
| GET | `/experimental/wipe` | inline | Single card wipe |
| GET | `/experimental/bulkwipe` | `handleBulkWipePage()` | Batch card operations |
| GET | `/experimental/analytics` | `handleAnalyticsPage()` | Per-card analytics |
| GET | `/experimental/analytics/data` | `handleAnalyticsData()` | Analytics data (JSON) |
| GET | `/wipe` | inline | Short → `/experimental/wipe` (or reset when `?uid=`) |
| GET | `/nfc` | redirect → `/debug#console` | Short URL redirect |
| GET | `/activate` | redirect → `/experimental/activate` | Short URL redirect |
| GET | `/activate/form` | redirect → `/experimental/activate/form` | Short URL redirect |
| POST | `/activate/form` | `handleActivateCardSubmit()` | Short URL card activation submit |
| GET | `/bulkwipe` | redirect → `/experimental/bulkwipe` | Short URL redirect |
| GET | `/analytics` | redirect → `/experimental/analytics` | Short URL redirect |
| GET | `/analytics/data` | `handleAnalyticsData()` | Short URL per-card analytics data (JSON) |
| GET | `/static/js/:file` | `serveStaticJs()` | Bundled static JS assets with SHA-256 ETag |
| HEAD | `/static/js/:file` | `serveStaticJs()` | Static JS asset headers/ETag |
| GET | `/sw.js` | `SW_JS` | PWA service worker |
| GET | `/static/manifest.webmanifest` | `MANIFEST_JSON` | PWA web app manifest |
| GET | `/static/icons/bolt.svg` | `BOLT_ICON_SVG` | PWA SVG icon |
| GET | `/static/css/tailwind.css` | `TAILWIND_CSS` | Compiled Tailwind stylesheet |
| GET | `/sw-clear` | inline | Service worker cache-clear helper page |
| GET | `/favicon.ico` | 204 | Empty favicon |

## Conventions

- `errorResponse()` from `utils/responses.ts` for all error paths
- `redirect()` from `utils/responses.ts` for all HTTP redirects
- `renderTailwindPage()` + `rawHtml` tagged template for all HTML pages (auto-escapes interpolations; use `safe()` for known-safe HTML, `jsString()` for JS contexts)
- `replayProtection.ts` is a barrel re-export over `card/` domain modules (`card/taps.ts`, `card/balance.ts`, `card/lifecycle.ts`, `card/config.ts`, `card/analytics.ts`, `card/export.ts`, `card/k1Challenges.ts`); transport helpers live in `card/doFacade.ts`
- `withCardTap()` from `utils/cardHandler.ts` — handler factory for card-tap endpoints: handles method check, body parsing, card validation, try/catch; `handleOpFailure()` and `logSuccess()` for consistent error/audit patterns
- `validateCardTap()` from `utils/validateCardTap.ts` for card-tap validation (used by `withCardTap()` internally)
- **Cache busting**: `staticScript("file.js")` from `utils/rawTemplate.ts` (and `getStaticScriptCacheKey()` / `TAILWIND_CSS_HASH` for non-deferred shell assets in `templates/pageShell.ts`) — enforced by `lint:static-script` CI check
- **ECO browser executor**: `npm run test:e2e:ecosystem` (`node scripts/dev/ecosystem-browser.mjs`) runs the ecosystem journey (ECO-03/04/05) in the browser tier on wrangler `createTestHarness()` — the Worker runs in the test process and its outbound fetches route through the process `fetch`, where `makeStubbedBackends()` answers; the verdict must equal the node-tier golden digest, and the stubs' own record must show both stand-ins served the Worker and that no other host was asked. The spec (`tests/e2e/ecosystem.spec.ts`) skips itself unless `ECOSYSTEM_BROWSER=1`. The runner is green only on its JSON report (one passed, none skipped, none flaky; tier `ecosystem-browser` in `scripts/ci/skip-allowlist.json`). `scripts/dev/harness-outbound-probe.mjs`, run by the unit tier, holds the wrangler property the executor rests on. CI reaches it only by hand: `ci-ecosystem-browser.yml`, inside a network namespace with no network (decision M-001).
- **Architecture rules**: `npm run lint` ends with `lint:arch` (dependency-cruiser, `.dependency-cruiser.cjs`): browser code may not import Worker internals; the durable object and the card domain stay below the HTTP layer; `utils/` is a leaf — it may not import the HTTP layer, the card and durable-object domains, or the `replayProtection.ts` barrel (the four modules that predate the rule are exempt by name, pinned by `tests/dependencyRules.test.ts`); templates never reach the card or durable-object domain; no cycles; no orphans. Baseline: `npm run arch:baseline`.
- **CardStore seam**: `card/cardStore.ts` is the application-facing seam over the card Durable Object. `CardStore` is what a caller may use: `getBalance` answers `null` for a card with no row and throws for any failure — a missing binding, a stub without the method, a rejected call — never a zero balance. `rpcCardStore` meets it through the typed Durable Object RPC (`CardReplayStore.getBalanceRpc`, listed in `CardReplayRpc`); `httpCardStore` is the facade read as deployed (zero for an absent card, an absent binding or an error answer; a call that throws rejects) and is not a `CardStore`; nothing falls back from one to the other. No production caller uses either store yet, and writes stay on the HTTP routes (M-007).
- **E2E coverage is not optional**: every user-visible feature (new page, new UI section, new endpoint driving UI) ships with Playwright coverage in `tests/e2e/` — auth protection + API shape + UI render parity with the API — and the spec file must be added to `testMatch` in `playwright.config.ts` (it is an allowlist; unlisted specs silently never run, enforced by `lint:testmatch`; `ecosystem.spec.ts` is listed but skips itself unless `ECOSYSTEM_BROWSER=1`)
- **Static assets**: there is NO `[assets]` binding (removed in `4845682`). The Worker serves every script from the bundle (`routes/static.ts`, `static/js/exports.ts`, `static/js/registry.ts`), the stylesheet from `static/tailwind-css.ts`, and the service worker, icon and manifest from `static/pwa-assets.ts`. The unserved `public/static/js/`, `public/static/icons/`, and `public/static/manifest.webmanifest` mirror files and `tests/security/publicMirrorParity.test.ts` have been removed; only `public/static/css/tailwind.css` remains on disk as the intermediate output of `npm run build:css` (`scripts/sync-tailwind-css.mjs`, verified against `static/tailwind-css.ts` by `tests/buildProvenance.test.ts`, and required there to equal a fresh build: after the Tailwind version changes, or any file its scanner reads gains or loses a utility (every template and every script under `static/js/`; the scan is automatic, so any other file that is not gitignored counts too, prose and tests included), run `npm run build:css` and commit both files)
- **Route inventory guard check**: `tests/security/routeInventory.test.ts` checks the live route registrations against `docs/engineering-campaign/ROUTE-INVENTORY.md` (route set, Guard column vs wrapper, catch-all row, and `withOperatorAuth` on every `/operator/*` route except login/logout). Any route addition/removal or auth-wrapper change must regenerate it: `python3 scripts/route-inventory.py > docs/engineering-campaign/ROUTE-INVENTORY.md`.
- **POS menu line contract (C3FR-8)**: `static/js/pos.js` sends `{ name, qty, price }` matching `posChargeBodySchema` (`utils/schemas.ts`), pinned by `tests/posClientContract.test.ts` and `tests/e2e/pos-menu-items.spec.ts`. `handlers/posChargeHandler.ts` records menu lines in the transaction note as `pos:<shift>:<terminal>:<name>:<qty>@<price>,...` (`@<price>` omitted when `price` is absent).
- `replayProtection.ts` uses generic DO facade helpers (`doCounterPost`, `doPost`, `doOptionalGet`, `doOptionalPost`, `doSafeGet`, `doOptionalVoidPost`) — avoids repetitive getStub→doPost→parseJSON
- All NFC pages auto-start scanning on page load; `/operator/pos` auto-starts after amount is entered (debounced 1s)
- CSRF: double-submit cookie (`op_csrf`) on operator pages; `withOperatorAuth` validates on mutating methods; test bypass via `__TEST_OPERATOR_SESSION`
- `POST /login` privileged actions (top-up, terminate, request-wipe) require operator auth via `requireOperator()`
- Withdrawal claims: the callback checks its claim first (`claimTap`: `tap_claims` keyed by key version and counter), then the counter. Nothing deletes a claim: not terminate, not an activation, not delivering keys; Durable Object `/reset` is retired (`404`). Each key version has its own counter mark (`counter_marks`). Full rule: `docs/engineering-campaign/evidence/C/CLAIMS-LIFECYCLE.md`
- **Replay enforcement is intentionally DISABLED (default)** at all 3 sites (`validateCardTap`, `lnurlwHandler`, `lnurlPayHandler`). The counter is still advanced and replays are logged at `warn` level, but requests continue. This is a deliberate design decision:
  - **Operator handlers** (`validateCardTap`): same tap must work for multiple ops (top-up then POS charge, retry after network error). Security via operator session + CSRF + atomic DO balance.
  - **LNURL Step 1** (`lnurlwHandler`): wallets query the withdraw response multiple times before sending callback. Must be idempotent.
  - **LNURL-pay callback** (`lnurlPayHandler`): wallets retry callbacks on network errors. Double-spend prevented by atomic bolt11 claim in DO (`claimTap`), not by counter enforcement.
  - **Witnessed semantics (2026-08-25, production, percard-burned card)**: step-1 replay → 3× identical tap → 3× `200 withdrawRequest` (idempotent as designed). Callback claim is **first-callback-wins even when the first attempt fails** — a replay after an "Insufficient balance" rejection still gets `"Tap already claimed"`. The bolt11 claim commits before balance checks; double-spend via replay is impossible. Ordering is load-bearing — do not move the claim after balance validation.
  - **`REPLAY_ENFORCE` (audit #10, default OFF)**: env flag (`utils/envFlags.ts` `isFlagOn` spellings) — when set, each of the 3 sites rejects `!replayResult.accepted` with 409 (SPEC.md:39 / Go reference behavior). The owner flips the binding; code ships default-off (#87 flag pattern).
- **Percard key handling** (see docs/percard-fallback.md): identification (`extractUIDAndCounter` K1 retry) and authentication (`validateCmacWithPercardFallback` K2 retry in `lnurlwHandler`, `validateCardTap`, `resolveCardIdentity`) are gated on `ENABLE_PERCARD_FALLBACK` (retired in production 2026-08-26; default OFF). Diagnostic/recovery paths (`matchCardIssuer` → login, identify-issuer; `identifyLegacyCard` → `POST /api/identify-card`; `handleGetKeys` → `/api/keys`) are percard-aware **unconditionally** — deliberate: `identify-card` reports `legacy_family` metadata without raw keys and `/login` requires valid CMAC. The KEYS_DELIVERED version-detection probe in `validateCardTap` stays deterministic-only — percard cards never enter that state (it is set by pull-payment programming, which derives deterministic keys). **A refused-by-chance tap (issue #149)**: `extractUIDAndCounter` keeps the first K1 candidate whose decryption of `p` starts with `C7`, so with an unrelated candidate ahead of the card's own key about 1 in 256 taps is refused with `403 CMAC validation failed` (every per-card card under the fallback; a card whose key is not first in a `BOLT_CARD_K1` list). Fail closed. Tests that decode a model card's `p` must keep the card's own K1 first, or they are flaky by construction.
  - **To re-enable enforcement**: set the `REPLAY_ENFORCE` env flag (single binding flip — `reject when !replayResult.accepted` is implemented behind it at each site). Payment-level protection (bolt11 claim) remains regardless.
- **Who may forget a withdrawal claim** (C3e, 2026-12): nobody. Terminate, every activation (step 1, the operator taps, batch `activate`), the programming flow and the operator activation form keep the claims and the counter marks, and Durable Object `/reset` is retired (`404`). A claim is filed under the key version that authenticated the tap (`tap_claims`); each key version has its own counter mark (`counter_marks`); `replay_state.last_counter` stays the global mark. The callback checks the claim first, before the counter. Full rule: `docs/engineering-campaign/evidence/C/CLAIMS-LIFECYCLE.md`, "C3e design".
- **Lifecycle gates**: Step 1 and the callback refuse any state that is not on the `canWithdraw()` allow-list (`403`), and the Durable Object's `/credit` and `/debit` enforce the same allow-list where the balance is written.
- `matchCardIssuer()` from `utils/cardMatching.ts` for shared card issuer detection across loginHandler and identifyIssuerKeyHandler
- `CARD_STATE` and `PAYMENT_METHOD` enums from `utils/constants.ts` — use instead of raw strings
- Card state predicates from `utils/constants.ts`: `isCardUsable()`, `isCardTerminated()`, `canAutoActivate()`, `isCardNew()`, `canTransact()`, `canWithdraw()` — use instead of raw `=== CARD_STATE.X` comparisons
- `UID_VALIDATION_MSG` from `utils/constants.ts` — shared error message for all UID validation failures
- `parseJsonBody()` from `utils/responses.ts` for JSON request body parsing (returns null on failure, no need for `.catch()`)
- `parsePositiveInt(raw, max)` from `utils/validation.ts` for positive integer validation with optional max
- `resolveCardIdentity()` from `utils/cardAuth.ts` — shared decrypt→state→config→CMAC pipeline with `skipCmac`/`requireState`/`forcedVersion`/`context` options
- `constantTimeEqual()` from `utils/cookies.ts` for timing-safe string comparison (CSRF tokens, PINs)
- `checkReplayAndRecordTap()` from `handlers/lnurlwHandler.ts` for replay check + tap recording (shared by proxy, cashu, and fakewallet/clnrest paths)
- `handleProxy()` from `handlers/proxyHandler.ts` for HTTP relay to upstream payment backends (used by both `proxy` and `cashu` payment methods — header filtering, X-BoltCard-* headers, response passthrough)
- Cashu cards (`payment_method: "cashu"`) are rejected from `withCardTap()` handlers (POS, topup, refund) with a clear error — these operations require DO balance which cashu cards don't have — and by the login page's top-up (`handleTopUpAction` in `handlers/loginActions.ts` has no tap: it reads the card's configuration first and refuses with the same message, `CASHU_OPERATOR_REFUSAL`)
- `discoverUnknownCard()` from `handlers/lnurlwHandler.ts` for auto-discovery of unknown cards via CMAC scan across all issuer key candidates
- `setCardK2()` from `replayProtection.ts` for targeted K2-only update in DO card_config (used during discovery to persist correct K2 without overwriting payment_method)
- `markPending()` and `discoverCard()` from `replayProtection.ts` for DO row creation during key fetch and first tap
- DO `handleDiscover` upgrades `pending`, `new`, and `legacy` states to `discovered`; `new`/`legacy` with no DO row take the INSERT path instead
- DO `/set-k2` endpoint for targeted K2-only update (preserves existing `payment_method` and `config_json`); called via `setCardK2()` during card discovery
- DO `/import-state` rejects `card_config.config_json` whose parsed object contains reserved keys (`K2`, `payment_method`, `pull_payment_id`) with `400 {error, reserved_keys}` BEFORE its table DELETEs — state untouched on refuse; unparseable config_json still imports verbatim (ops#43: import was the only path that could plant reserved keys where the get-config extras spread would override the typed columns, falsy included, unrecoverable via set-k2)
- `indexCard()`, `_deindexCard()`, `_getIndexedCard()`, `listIndexedCards()`, `repairCardIndex()` from `utils/cardIndex.ts` for KV-backed card registry (prefix `card_idx:`, TTL 90 days — `CARD_INDEX_TTL`)
- `replayProtection.ts` calls `await indexCard()` on all 6 state transitions: `markPending`, `discoverCard`, `deliverKeys`, `activateCard`, `terminateCard`, `requestWipe`
- `recordAuditEvent()` from `utils/auditLog.ts` for persistent operator action log (prefix `audit_log:`, TTL 90 days). Called from topup (the operator page, and the login page: `POST /login` with `action: "top-up"` writes the same `topup` record with `via: "login_page"` and counts in the shift totals, D-046; it keeps that page's Cashu refusal and top-up limit, and, since #239, carries an idempotency key that the page keeps per card and amount across retries, so a retry after a lost answer is answered with the original result and counted once, D-047), refund, POS charge, void, batch operations, and the three single-card operator actions (wipe page terminate, login page terminate and request-wipe: actions `terminate` / `request_wipe`, no amount so no shift totals). Also updates shift summaries via `updateShiftSummary()`.
- `listNewestAuditEvents()` from `utils/auditLog.ts` for the newest events a page shows as recent activity (the health page): the store lists a prefix from its oldest key, so `newestKeyNames()` in `utils/kvNewest.ts` reads backwards from the clock within `AUDIT_NEWEST_MAX_LISTINGS` listings; cut short, or when the store hides a range that may hold the newest, the reader throws and the page shows the figure as unread; a hidden first page of a wider range is passed, and asked for again and followed when fewer events than are wanted are found — hidden only if it then stays empty (D-043, issues #203 and #214). `listAuditEventsWithStatus()` lists from the oldest key and is for cursor-paged listings
- `updateShiftSummary()` / `getShiftSummary()` / `listShiftSummaries()` / `listShiftSummariesWithStatus()` from `utils/shiftSummary.ts` for KV-backed per-shift financial totals (TTL 90 days). Every audited operation APPENDS one record under `shift_op:<shiftId>:<timestamp>-<uuid>` and the totals are derived on read (legacy `shift:` keys are merged). A top-up or POS charge that carries an idempotency key is counted once: its record is named `shift_op:<shiftId>:idem-<hash>` and the shift that counted it leaves `shift_owned:<hash>` (D-039), so an absorbed retry, in the same shift or another, adds nothing. `aggregateVenueTotals()` sums every shift; only the per-shift table is capped at `MAX_SHIFT_SUMMARIES` (200) and the reconciliation data answers `totalShifts` and `shiftsOmitted`. The record listing stops at 100 pages; the reconciliation data answers `truncated: true` when it did and `/operator/shift/report` repeats it in the `X-Shift-Report-Truncated` header and a banner. A listed record that cannot be read is counted, not dropped (issue #204, D-044): the listing answers `unread`, the reconciliation data carries it and its page says so, `/operator/shift/report` repeats it in `X-Shift-Report-Unread` and a banner, and `/operator/health/data` leaves `financials` absent when `unread` is above zero or the listing is truncated. A listing that could read no record although it listed some, or while the store says there is more, throws. The audit export answers `X-Audit-Export-Unread` the same way and answers 500 when it could read no event. `listShiftSummariesWithStatus()` / `getShiftSummaryWithStatus()` are the report readers and throw on a failed store read (the handlers answer 500); `listShiftSummaries()` / `getShiftSummary()` are for hints and answer empty. A cross-check only: never a source of truth for balances.
- `handleAuditExport()` from `handlers/reportsHandler.ts` (`/operator/audit/export`): the JSON download is an object `{ events, truncated, reason, pages }`, not a bare array, and a download cut at its bounds (20 listings or 25 seconds; on the deployed store a page costs about 2.3 s, and the time budget ended the earlier reader after about 11 pages, so a cut lacks the oldest events) ends its CSV with `# truncated: <reason> after <N> pages; the oldest events are not in this file`. The headers `X-Audit-Export-*` are unchanged. A test that reads the events takes them from `.events`; the tiers' store is in memory, so a cut is reached there only through the handler's bounds (issue #216, D-048). `truncated: false` means that no bound ended the download; `?limit=N` narrows `events` and the object does not say so. `pages` counts listings; a range that was being read when the budget ended counts as it was listed, and the keys of it that were not read are in neither the file nor `X-Audit-Export-Unread`. The line is the last one of a file whose rows run newest first: a CSV reader that requires the same number of fields in every row refuses a cut file, and a spreadsheet shows the line as a last row with one cell. The read is newest first: the store lists a prefix from its oldest key, so `newestKeyPager()` in `utils/kvNewest.ts` answers the widest range of the export's clock that one page holds whole and walks back from there, one whole range at a time; the walk makes no listing once its bound is reached. A range's keys are read newest first in batches of 100, and the read can stop between them, so a cut by the clock can hold part of its last range. Either way a cut lacks the oldest events. An event recorded after the export's clock is not in the download. A bound that ends the read before one range is answered is 500, not an empty file that says it is cut; so is a listing that says there is more and gives no cursor.
- `voidTransaction()` from `replayProtection.ts` for voiding POS charges (credits back debit amount, marks original `voided_at`).
- `getCardProgrammingEndpoint()` from `handlers/loginActions.ts` for card config → pull payment → programming endpoint lookup (shared by 4 call sites)
- `safeGetBalance()` exported from `replayProtection.ts` — graceful balance fetch fallback (used by `loginHandler.ts` and `cardDashboardHandler.ts`)
- `durableObjects/CardReplayStore.ts` is a thin Durable Object shell/dispatcher; SQL schema and route handlers live under `durableObjects/cardReplay/` grouped by responsibility (schema, tap/replay, card state, config, balance/transactions)
- All DO callers must wrap in try/catch with specific error messages (see #10 audit)
- `processWithdrawalPayment` uses `normalizedUid` local variable — never mutate parameters
- `handleVirtualCardKeys()` from `handlers/virtualCardHandler.ts` generates deterministic card keys for the virtual card simulator (`/api/debug/virtual-card-keys` requires operator auth; `/api/vc/keys` is behind `withKeyEndpointAuth`)
- Virtual card simulator: `static/js/virtual-card-widget.js` (roughly 700 lines) + `static/js/virtual-card-sim.js` (roughly 390 lines, loaded on every page); provides real AES-ECB/CMAC tap simulation, localStorage persistence, mock NDEFReader, floating tap button; `/virtual` page for management; `?embed=1` mode for iframe embedding; `_vcTap()`/`_vcGetKeys()` hooks for E2E tests; `aes-js@3.1.2` **vendored same-origin** as `/static/js/vendor-aes-js.js` via `staticScript()` (required by virtual card simulator on all pages); `qrcodejs` likewise (`vendor-qrcodejs.js`) — no third-party CDN, CSP is `script-src 'self'` (see static/js/VENDOR-README.md); `performVirtualTap()` checks page-specific hooks (`_vcTapCredential`, `_vcTapPair`) before falling back to URL navigation; `_nfcPageHandler = true` set by credential.js, nostr-pairing.js, two-factor.js to prevent nfc-gate.js from creating a competing reader that navigates on tap
- `handleClientError()` from `handlers/clientErrorHandler.ts` accepts client-side error reports with rate limiting (`checkRateLimit`, 30 requests per 60-second window per client IP, via the `RATE_LIMITS` KV namespace; no limit when that binding is absent)
- `checkRateLimit()` from `rateLimiter.ts` keeps one counter per limiter: a limiter other than the request-wide one passes `customKey` naming itself and who it counts (`login:<ip>`, `client-error:<ip>`, `tap:<uid>`), and the request-wide limiter keeps the bare address. Never key a limiter by address alone — two limiters whose windows start together would hold one counter (issue #209; `tests/integration/rateLimitKeys.test.ts` holds it)
- Verifiable Credentials: centralized issuer model with three proof formats — `issueVcJwt()` (ES256 P-256 / EdDSA Ed25519), `issueDataIntegrityProof()` (JCS + Ed25519, cryptosuite `jcs-eddsa-2025`), `issueSdJwt()` (RFC 9901 selective disclosure) — all from `utils/vc.ts`; issuer keys auto-generated, stored in KV (`vc_issuer_keys`); did:key encoding for both curves; `buildCredentialProfile()` extracts deterministic claims from UID; `/credential` page with NFC tap → issue → display + verify + algorithm toggle; VC-JWT embedded in LNURL withdraw responses (best-effort); `verifyVcJwt()` auto-detects alg from JWT header; `verifySdJwt()` validates disclosure hashes; `verifyDataIntegrityProof()` checks JCS canonicalized signature; `VcAlgorithm` type (`"ES256" | "EdDSA"`); `_resetCachedIssuerKeys()` for test-only cache clearing
- VC attestation model: the deployed service acts as a **centralized VC issuer** — it holds the signing keys and makes attestations about cards/cardholders. Two attestation types: **service-initiated** (card enrolled, balance, tap history, card state — automatically included in every VC) and **user-requested** (external claims the cardholder asks the service to attest — e.g., NIP-05 verified identity, age verification, event ticket). VCs are short-lived (1 hour TTL), holder-bound to card UID, and presented via NFC tap (CMAC proves card possession). Third-party verifiers can validate VCs against the service's did:key without contacting the service.
- Nostr identity pairing: cardholder links their bolt card to a Nostr npub via NIP-07 browser extension (`window.nostr.getPublicKey()`). Tap card → server links UID → npub in KV (`card_nostr:<uid>` → `{ npub, paired_at }`). VCs issued for a paired card include `nostrNpub` in credentialSubject across all three proof formats (JWT, Data Integrity, SD-JWT). Unpair via `DELETE card_nostr:<uid>`. `getNostrNpub()` from `handlers/nostrPairingHandler.ts` — used by `credentialHandler.ts` to enrich VCs with Nostr identity. `pairNostrBodySchema` / `unpairNostrBodySchema` from `utils/schemas.ts`. `/pair-nostr` page with NIP-07 login + NFC tap. `_vcTapPair()` hook for virtual card testing.
- Tests use `makeReplayNamespace()` (in-memory DO mock) from `tests/replayNamespace.ts`
- Commit style: semantic (`feat:`, `fix:`, `refactor:`, `test:`, `chore:`, `docs:`)
- Never commit without explicit user request
- Keep `aes-js` — do not switch to `node:crypto`-dependent libraries

## Test Baseline — 3-Tier Architecture

### Tier 1: Unit Tests
- Run: `npm test` (Vitest, node environment, mock DO)
- Fast, isolated, no network — tests individual functions and handlers with mocked storage

### Tier 2a: DO Integration Tests
- Run: `npm run test:do` (Vitest, `@cloudflare/vitest-plugin` with real SQLite)
- Tests Durable Object logic directly with real SQLite storage

### Tier 2b: Integration Tests (NEW)
- Run: `npm run test:integration` (Vitest, `@cloudflare/vitest-plugin`, full Worker pipeline)
- Config: `vitest.integration.config.js` with `cloudflareTest` plugin
- Uses `exports.default.fetch()` from `cloudflare:workers` — runs full router → handlers → DO → KV pipeline in-process via miniflare
- Zero network egress — all storage is in-memory KV + real SQLite DO
- Helpers: `tests/integration/helpers.ts` — `apiFetch()`, `operatorLogin()`, `provisionCard()`, `topUp()`, `posCharge()`, `cardTap()`, `virtualTap()`, `fakeInvoice()`, etc.
- Suites: the files in `tests/integration/`, among them `lifecycle.test.ts`, `adversarial.test.ts`, `load.test.ts`, `csrf.test.ts`, `nfc-flow.test.ts`

### Tier 2c: Playwright E2E Tests
- **Local runs (the default for development): `npm run test:e2e:local`** — starts an isolated local Worker on a loopback port from the `DEV_PORTS` pool (default 8890-8898), runs the suite against it and stops it
- A bare `npx playwright test` does not run: `playwright.config.ts` fails closed when `PLAYWRIGHT_BASE_URL` is unset, malformed, or names a non-loopback host without `PLAYWRIGHT_ALLOW_REMOTE=1` (`scripts/dev/playwright-target.mjs`). There is no default target (it used to fall back to the production Worker), and against a loopback Worker the suite's browser reaches no other host (`loopbackOnlyUseOptions()`: no name but the Worker's own and `localhost` resolves; `tests/e2e/loopback-only.spec.ts` reads it back through the browser)
- Against a Worker you started yourself: `PLAYWRIGHT_BASE_URL=http://127.0.0.1:<port> npx playwright test`
- **globalSetup**: `tests/e2e/auth.setup.ts` — logs in as operator once via `globalSetup`, saves `storageState` to `test-results/.auth/operator.json`. All tests inherit the operator session — avoids hitting the login rate limit (5 req/15min per IP). Auth protection tests override with `test.use({ storageState: { cookies: [], origins: [] } })`.
- Provider architecture in `tests/e2e/providers/`:
  - `provider.ts` — `CardProvider` interface: `setup()`, `tap()`, `getCardInfo()`
  - `virtual-provider.ts` — Browser JS hooks (`_vcTap()`/`_vcGetKeys()`) for CI; creates card via `/virtual` page
  - `usb-provider.ts` — pcscd bridge HTTP API for Omnikey reader
  - `index.ts` — Factory: `TEST_PROVIDER=virtual` (default) or `TEST_PROVIDER=usb`
- Shared helpers in `tests/e2e/helpers.ts`: `operatorLogin()`, `makeApiHelpers()`
- Playwright test suites (the allowlist is `testMatch` in `playwright.config.ts`; among them):
  - `financial-flows.spec.ts` — Top-up, POS charge, refund, void, reconciliation (uses provider)
  - `virtual-card.spec.ts` — Virtual card simulator UI, auto-test lifecycle
  - `operator-ui.spec.ts` — Login flow, page rendering, auth protection
  - `credential-flows.spec.ts` — VC issuance (JWT, Data Integrity, SD-JWT), verification, Nostr pairing
  - `user-stories.spec.ts` — 25 user stories (US1-US25) covering full card lifecycle
  - `dashboard.spec.ts` — Evidence pipeline verification: relay queryability, event structure, dashboard UI rendering
  - `nostr-pairing.spec.ts` — NIP-07 UI flow tests with mocked `window.nostr` (4 tests)
  - `hardware-lifecycle.spec.ts` — Physical burn/wipe tests (skipped in virtual mode)
  - `identity-2fa.spec.ts` — Identity page, 2FA page, OTP endpoint tests
  - `nfc-ui.spec.ts` — NFC scanning UI with mock NDEFReader (custom fixtures)
- USB reader bridge: `scripts/pcscd-bridge.py` — reads NTAG424 via pyscard + ndeflib

### Tier 2c.1: Evidence Publishing Pipeline
- Publish script: `scripts/publish/publish_evidence.py` — uploads screenshots to Blossom, renders dashboard HTML, publishes Nostr kind 30078 event with structured JSON content (`{passed, failed, files: [{url, path, mime, sha256}]}`)
- **Critical**: Run publish IMMEDIATELY after tests — Playwright cleans `outputDir` between runs, deleting screenshots
- Blossom server: `https://blossom.psbt.me` (free tier, no Cashu needed under 1MB)
- Relays: `wss://relay.damus.io`, `wss://nos.lol`
- CI auto-publish: `.github/workflows/publish-evidence.yml` — runs on every push to main, requires `PUBLISH_NSEC` secret
- Dashboard: [tests.tollgate.me](https://tests.tollgate.me) — Boltcard tab shows evidence with inline screenshots

### Scheduled posture watch (K3, ops#70)
- `.github/workflows/posture-watch.yml` — daily 05:37 UTC + `workflow_dispatch`: runs `scripts/live-flag-verify.mjs https://boltcardpoc.psbt.me --expect default-off` (fresh tap 200 with k1===c, replay 200, :8443 200, /status 200 — the ops#26 live-proven invariants)
- **This is the ONE workflow allowed to go red by design**: divergence fails the run with the observed-vs-expected table; green runs are silent (the owner's fleet board reads the conclusion). Production only — staging posture is session-scoped (ops#26) and never asserted.
- Manual: `node scripts/live-flag-verify.mjs <base>` records posture without asserting — it exits 0 when its three assertions hold (`/status`, the fresh tap, `/status` on :8443) and each of the three rows it only records shows a posture it names, and 1 otherwise: an answer that is no posture (a 500, a request that cannot connect) fails the record. `--expect default-off` (also written `--expect=default-off`, before or after the base URL) hardens it. An `--expect` it cannot assert, without a value, any other argument, or a second, an empty or a blank base URL is a usage error (exit 2) before anything is requested.
- Its tests (`tests/ci/liveFlagVerify.test.ts`) run it under `tests/ci/liveFlagVerifyPreload.mjs`, which answers its requests from a list; the guard that refuses the network is `tests/ci/harnessNetworkGuard.mjs`, shared with the smoke script's harness.

### Tier 3: Smoke Tests
- Run: `npm run live:smoke -- <BASE_URL>` (post-deploy; 6 checks against the deployment named, a failing one retried — the pipeline runs `node scripts/live-smoke-test.mjs https://boltcardpoc.psbt.me` as its last step, bounded at 10 minutes and given no credential)
- The base URL is required: without one the script refuses (exit 2) — a run cannot reach production by default
- Minimal health check — verifies deploy is alive + cache busting on script tags; checks login page and card dashboard for `?v=` on all `/static/js/` script tags
- A failing check is tried again for up to `SMOKE_SETTLE_MS` (60 s), every `SMOKE_RETRY_DELAY_MS` (5 s): an edge may answer from the previous deploy for a moment. No request is waited for longer than `SMOKE_REQUEST_TIMEOUT_MS` (15 s). A failed check prints the answer's headers with every value that is not safe to log masked
- Its tests (`tests/ci/liveSmoke.test.ts`) run it under `tests/ci/liveSmokePreload.mjs`, which answers its requests from a list and guards the network modules; never run the script by hand

### Commands
- Run all: `npm run test:all` (unit → DO → integration → fault)
- Local Worker: `npm run dev` (loopback, free port, isolated storage), `npm run dev:status`, `npm run dev:logs`, `npm run dev:stop`, `npm run dev:reset`
- Browser suite against an isolated local Worker: `npm run test:e2e:local`
- Fault suite: `npm run test:fault` (`npx vitest run --config tests/fault/vitest.fault.config.js`; `FAULT_STRICT=1` asserts the documented outcome instead of the observed one). It runs before every merge as the `Fault-injection suite` step of `ci.yml`, judged by the results check, and is the last tier of `npm run test:all`
- Ledger model: `bash tests/ledger/run-ledger-model.sh` (`LEDGER_STRICT=1 ... -t FINDING` runs the finding reproductions; `LEDGER_SEED`, `LEDGER_NUM_RUNS`, `LEDGER_STRESS=1`)
- Adapter contracts: `npx vitest run tests/adapters` (in-process fakes). Real node, opt-in, local only: `tests/regtest/run-clnrest-contract.sh` (Docker, regtest)
- Virtual reader: `tools/vpcsc/up.sh`, `tools/vpcsc/roundtrip.py`, `tools/vpcsc/down.sh` (as root, or as a user with passwordless sudo, which is how the `vpcsc-roundtrip` job runs them on the hosted runner). Hardware discovery: `bash tools/hw/discover.sh`
- Phone-as-reader bench harness: `tests/hil/` (Python 3.12 + pytest, stdlib only; `labgrid-client`/`adb`/`ssh`/`node` only as subprocesses). Fake suite, no hardware and no network: `PYTHONDONTWRITEBYTECODE=1 python3 -m pytest tests/hil/ -v`; mutation check: `python3 tests/hil/defect_injection.py`. The hardware tests are skipped unless `--hil` is passed and run by hand only, from the coordinator host (where `labgrid-client places` works; defaults invoke `labgrid-client` locally and reach `adb` and the Worker on `--bench-host` over `ssh`; running directly on the small/phone host with `--local-adb --local-site` is not supported today) — never from a scheduled job. From CI only by hand, through `.github/workflows/ci-hil.yml` (`CI Tier 4b`), on the HP's job VM: the virtual card round trip on a `node-nfc` kind, and the phone-as-reader session under a labgrid lease that the broker holds for the VM's life (label `hw-<place>`, environment `hardware-lab`). Until the HP carries that kind and broker the jobs end as skipped, naming what the VM lacked; the harness owes a Worker served inside the VM before `phone-as-reader` can run (`docs/HIL-CI-ON-THE-HP.md`). See `tests/hil/README.md` and the "Phone-as-Reader Harness" section of `docs/HARDWARE-TESTING.md`.
- Run Playwright against a running local Worker: `PLAYWRIGHT_BASE_URL=http://127.0.0.1:<port> npx playwright test` (headless), `HEADED=1` for a visible browser
- Run with USB reader: `TEST_PROVIDER=usb HEADED=1 npx playwright test` (same `PLAYWRIGHT_BASE_URL` requirement)
- Deploy: `npm run deploy` (all tests → build_keys → wrangler deploy → live smoke test)
- Lint: `npm run lint` (innerHTML zero-tolerance + staticScript enforcement + build-info + Playwright `testMatch` audit + dependency-cruiser architecture rules)
  - `npm run lint:innerhtml` — zero innerHTML tolerance, enforced by `scripts/check-innerhtml.js`
  - `npm run lint:static-script` — all `/static/js/` script tags must use `staticScript()`, enforced by `scripts/check-static-script.js`; also verifies registry completeness (every `staticScript()` ref exists in `registry.ts` and `sync-js-exports.mjs`). It reads every place whose TypeScript can produce a page or a script's address — `PRODUCER_SOURCES` in the script: `templates/`, `handlers/`, `routes/`, `middleware/`, `utils/`, `card/`, `durableObjects/` and the root `.ts` files — and its twin test `tests/staticScriptAddressing.test.ts` reads the same list
- Sync JS exports: `node scripts/sync-js-exports.mjs` (auto-regenerates `static/js/exports.ts` with SHA-256 hashes)

### Totals
- Counts per layer, what each proves and cannot prove: `docs/engineering-campaign/TEST-MATRIX.md` (measured from the integration gate; do not copy numbers here)
- TypeScript: `tsc --noEmit` passes with `strict: true`, 0 errors (source + tests)
- Source `: any` count: 0; source `as any` count: 0; no `// @ts-nocheck` in the repository

## Engineering campaign patterns (2026-12)

Where the truth lives: `docs/engineering-campaign/` — `TEST-MATRIX.md` (what each test layer proves and cannot
prove), `ROUTE-INVENTORY.md`, `ARCHITECTURE.md`, `SECURITY-FINDINGS.md`, `DECISIONS.md`, `TASKS.md` (machine-readable
in `tasks.json`). Read those before changing money, keys or routes.

**"Green" means the whole integration gate**: typecheck, lint, unit, Durable Object, integration, vectors, the fault
suite and the browser suite against a local Worker. A change is known-good only at a commit that passed all of them
(`tasks.json` → `known_good`). Never edit a tree while a gate is running on it.

**Simulator ladder — use the lowest level that can answer the question:**

1. In-memory Durable Object mock (`tests/replayNamespace.ts`) for unit tests, kept in parity with the real one
   (`tests/do/mockConformanceCases.ts` runs the same steps on both).
2. Real Durable Object tier (`npm run test:do`): SQLite, upgrade in place, concurrency.
3. Full pipeline (`npm run test:integration`): real router and Durable Object with in-process fakes of the four
   external payment adapters (`tests/adapters/fakes/`).
4. A real node, opt-in and local only: `tests/regtest/` (Docker, regtest; never mainnet).
5. The browser with the virtual card page against an isolated local Worker: `npm run test:e2e:local`.
6. A virtual reader: `tools/vpcsc` (a virtual NTAG 424 behind a lane-private `pcscd`).
7. A physical reader: `tests/e2e/providers/usb-provider.ts` with `TEST_PROVIDER=usb`, only on a card the owner names.

**Testing expectations**

- Red first: a defect fix lands with its failing test and a log stamped `HEAD=<sha>`; a new invariant lands with a
  test that fails when the code is mutated (defect injection, in a scratch copy).
- Money paths: a model-based test against the independent reference ledger (`bash tests/ledger/run-ledger-model.sh`,
  several seeds, `LEDGER_STRICT=1` for the finding reproductions), plus a fault scenario when the failure mode
  matters (`tests/fault`, `FAULT_STRICT=1`).
- Critical cryptography is checked against outside oracles (NXP vectors, published invoices, three outside BOLT 11
  decoders), never only against the code's own output.
- A change to an operator page adds its browser case to `testMatch` (each script has one copy, in `static/js/`; the
  unserved `public/static/js` mirror and its parity test are gone).
- A test that executes shell text (a CI step, a script) must make a real network call impossible (stubs plus a
  network guard), and its self-test must fail with the guard removed.
- Independent review before merge for anything on authentication, balances, settlement, lifecycle, migrations or
  deploy configuration.

**Ecosystem first**: before hand-rolling, check what is already available — `valibot` for schemas, `@ntag424/crypto`
and the noble libraries for cryptography, the platform's KV metadata and partial unique indexes, and the existing
helpers (`withCardTap`, `doPost`, `canWithdraw`). A new dependency needs a reason recorded in its commit
(workerd compatibility, maintenance, licence, size).

## Next Steps

### Polish & Cleanup

| Task | Priority | Notes |
|------|----------|-------|
| Dead exports cleanup | Done | Prefixed with `_`: `_deindexCard`, `_getIndexedCard`, `_listAuditEvents`, `_mergeHistory` |
| MAX_BALANCE dedup | Done | Imported from `utils/constants.ts` in `durableObjects/cardReplay/balanceHandlers.ts` |
| Missing handler tests | Medium | `posHandler.ts` has no dedicated test file (exercised through `handleRequest()` in `pos.test.ts` and by browser specs); `debugHandler.ts` and `statusHandler.ts` are covered by `tests/statusAndDebugHandler.test.ts` |
| Deduplicate `VERSION_SCAN_RANGE` | Done | Already imported from `utils/constants.ts` in all consumers |
| Extract `MAX_CANDIDATES` to constants | Done | Already `MAX_ISSUER_CANDIDATES` in `utils/constants.ts` |
| Extract KV list limits to constants | Done | `KV_LIST_LIMIT`, `CARD_AUDIT_DEFAULT_LIMIT`, `CARD_AUDIT_MAX_LIMIT`, `AUDIT_LIST_DEFAULT_LIMIT` in `utils/constants.ts` |
| UID validation messages normalized | Done | All handlers use `UID_VALIDATION_MSG` from `utils/constants.ts` |
| Redundant `.catch(() => null)` removed | Done | `parseJsonBody()` already returns null on failure |
| Redundant ALTER TABLE removed | Done | `pull_payment_id` already in CREATE TABLE |
| Card state predicates extracted | Done | `isCardUsable`, `isCardTerminated`, etc. in `utils/constants.ts` |
| `parsePositiveInt()` extracted | Done | Shared positive int validator in `utils/validation.ts` |
| `resolveCardIdentity()` shared pipeline | Done | `utils/cardAuth.ts` — decrypt→state→config→CMAC across 5 handlers |
| TypeScript type tightening | Done | Source `: any` 318→0; source `as any` count: 0; no `// @ts-nocheck` in the repository; `types/core.ts` centralizes shared types; `catch(e: unknown)` + `getErrorMessage()` throughout |
| Shared `Env` type | Done | `types/core.ts` → `worker-configuration.d.ts` — eliminated 9 duplicate `EnvLike` interfaces |
| Inline JS → static files | Done | 38 static JS files in `static/js/` (the only copy), zero inline `<script>` blocks in templates, `serveStaticJs()` in `static/js/registry.ts` |
| Dead code cleanup | Done | Deleted `templates/browserNfc.ts` (all 9 exports unused after static JS extraction) |
| Router cleanup | Done | `index.ts` 352→108 lines: split into `routes/public.ts`, `routes/operator.ts`, `routes/api.ts`, `routes/admin.ts`, `routes/static.ts`; `withOperatorAuth` extracted to `middleware/withOperatorAuth.ts` |
| replayProtection DRY | Done | 321→7 files: split into `card/doFacade.ts` + `card/taps.ts`, `card/balance.ts`, `card/lifecycle.ts`, `card/config.ts`, `card/analytics.ts`, `card/export.ts`; barrel re-export in `replayProtection.ts` |
| Handler factory | Done | `withCardTap()` + `handleOpFailure()` + `logSuccess()` in `utils/cardHandler.ts`; topup/POS/refund handlers refactored to use factory |
| Static assets migration | Done | There is no Wrangler `[assets]` binding: the routes in `routes/static.ts` serve every asset from the Worker bundle |
| Virtual card simulator | Done | `/virtual` page with visual card, keys, tap simulator, auto-test; `virtual-card-sim.js` on every page with floating button + NFC fallback |
| Test `: any` reduction | Done | 67 `: any` annotations replaced with proper types across 17 test files |
| CardReplayDO split | Done | 933-line god object split into dispatcher + `durableObjects/cardReplay/` modules while preserving all DO route contracts |

### Feature Development

| Task | Priority | Notes |
|------|----------|-------|
| Real Lightning via Cashu | Done | `payment_method: "cashu"` proxies to lnforward; Cashu mint handles Lightning settlement |
| Multi-venue / multi-tenant | Medium | Namespace cards per venue, operator-scoped access |
| Cardholder PWA | Medium | Rich dashboard with push notifications, spending history, QR top-up |
| GitHub #5: verifiable credentials | Phase 1-3 Done | VC-JWT (ES256 + EdDSA), Data Integrity proofs (JCS + Ed25519), SD-JWT selective disclosure (RFC 9901); centralized issuer model; LNURL VC embedding; Nostr pairing done (`/pair-nostr`, `handlers/nostrPairingHandler.ts`) |
| GitHub #3: SSH 2FA via NTAG424 | Low | NFC-based SSH authentication |
| USB reader keyboard-wedge input | Done | `static/js/tap-input.js` captures keyboard-wedge input for POS and Top-Up; browser coverage in `tests/e2e/pos-keyboard-wedge.spec.ts` |

## Test-Only Exports

The following exports are prefixed with `_` and only used in tests:
- `cryptoutils.ts`: `_computeKs`, `_computeCm`, `_computeAesCmacForVerification` (re-exported from `@ntag424/crypto`; the file defines nothing of its own)
- `utils/keyLookup.ts`: `_getIssuerKeysForDomain`, `_getPerCardDomains`
- `utils/currency.ts`: `_parseAmount`
- `utils/responses.ts`: `_buildErrorPayload`

## Security

- **TypeScript strict mode**: `strict: true` enforced; source `: any` = 0; source `as any` = 0; `@ts-ignore`/`@ts-expect-error` = 0 in source (two `@ts-expect-error` comments in tests cover better-sqlite3's missing type declarations: `tests/cardReplayDO.test.ts`, `tests/claimSchema.test.ts`). Maximum compile-time type safety achieved.
- Security headers applied to all responses via `withSecurityHeaders()` in `index.ts`: `X-Content-Type-Options`, `X-Frame-Options`, `Referrer-Policy`, `Permissions-Policy`, `Content-Security-Policy`
- All error responses sanitized — internal error details logged server-side, generic `"Internal error"` returned to client
- `POST /login` privileged actions (top-up, terminate, request-wipe) require operator session auth
- **Zero innerHTML policy**: all browser JS uses safe DOM APIs (`textContent`, `createElement`, `replaceChildren`); `esc()` removed; baseline = 0 (enforced by `scripts/check-innerhtml.js`)
- `/2fa` endpoint supports JSON response mode via `Accept: application/json` header (prevents raw HTML injection in debug console)
- Proxy handler filters request/response headers via allow-list (`proxyHandler.ts`)
- **Host pinning (audit #18, default OFF)**: `ALLOWED_HOSTS` comma list env flag — when set, card/LNURL-surface requests (`GET /?p&c`, `/boltcards/api/v1/lnurl/cb*`, `/lnurlp/cb`) whose Host is not listed are refused with 400 (`middleware/withHostPinning.ts`, the Go reference behavior). Unset = current open posture, bounded by the Cloudflare account host binding.
- CSRF: double-submit cookie pattern with timing-safe comparison
- All replayProtection callers wrap DO calls in try/catch with appropriate error responses

## Error Handling Policy

- **Handlers**: All async handler functions wrap DO calls in try/catch, log via `logger.error()`, and return `errorResponse("Internal error", 500)` or a specific error
- **Fire-and-forget**: `recordTapRead()` uses `.catch()` with `logger.warn()` — tap recording never blocks the response
- **Graceful degradation**: `safeGetBalance()` returns `{balance: 0}` on failure; `getUidConfig()` falls back to deterministic keys only when the card has no DO config row (a DO read error throws instead, see "Card Lifecycle States"); `history.ts` returns empty arrays
- **Never expose**: Raw `err.message`, DO internals, CLN REST response bodies, or KV error details to clients

## Cursor Cloud specific instructions

This repo is a **single Cloudflare Worker** (no separate backend/frontend servers). Local dev uses **Wrangler + Miniflare**; KV and Durable Objects are emulated automatically.

### Dependency refresh (VM update script)

After `pnpm install --frozen-lockfile` (there is no `package-lock.json`), run `node scripts/build_keys.js` if `utils/generatedKeyData.js` is missing or `keys/` changed (`package.json` has a `prebuild` script but no `build` script, so it does not run by itself; `npm run deploy` and `.github/workflows/ci.yml` run `node scripts/build_keys.js` explicitly).

**Native module rebuild**: `better-sqlite3` (used by `tests/cardReplayDO.test.ts`) may fail with "Could not locate the bindings file" after install. Fix: `npm rebuild better-sqlite3`.

### Lint gotcha

`npm run lint` includes `lint:build-info`, which fails when a hash or body in `static/js/exports.ts` no longer matches the file in `static/js/`, or when `utils/buildInfo.ts` hardcodes a commit SHA (it must read the build-time `__BUILD_REVISION__`; the deploy script injects it). If it fails on an asset, run `node scripts/sync-js-exports.mjs` (do **not** add this to the VM update script).

### Local dev server

Start non-interactively (Wrangler 4 may prompt for “Cloudflare skills” in a TTY):

```bash
npx wrangler dev --ip 127.0.0.1 --port 8787 --host 127.0.0.1:8787 --show-interactive-dev-session false
```

First run in a new environment: if a skills prompt appears, answer `n` once, or restart with the flag above.
Keep `--host`: it is the address the Worker sees in `request.url`, so pages hand out loopback links. Without it `wrangler dev` infers the host from the first route in `wrangler.toml`, the production route, and every local page names the production deployment (issue #157). `npm run dev` passes it (`wranglerDevArgs` in `scripts/dev/lib.mjs`).
- Default URL: `http://127.0.0.1:8787`
- Health: `GET /status` → JSON with `kv_status: working`
- Operator demo PIN: `1234` — the development fallback in `middleware/operatorAuth.ts` when `OPERATOR_PIN` is unset (production must set `OPERATOR_PIN`)

### Verify without a physical NFC card

| Goal | Command |
|------|---------|
| Full test suite | `npm run test:all` |
| API lifecycle on running dev server | `node scripts/live-lifecycle-test.mjs http://127.0.0.1:8787` |

Integration tests (`npm run test:integration`) exercise the same flows in-process via Miniflare and need **no** `wrangler dev`.

### Optional (out of scope for default cloud setup)

- `npm run deploy` — needs Cloudflare credentials and remote bindings (it ends with the pipeline's smoke check). The smoke script alone needs neither, and is not run by hand
- Playwright (`npx playwright test`) — refuses to run without an explicit `PLAYWRIGHT_BASE_URL` (loopback unless `PLAYWRIGHT_ALLOW_REMOTE=1`; on a loopback target the browser reaches no other host); use `npm run test:e2e:local`
- Physical NTAG424 or PCSCD bridge (`scripts/pcscd-bridge.py`) — hardware only

Standard commands: **lint** `npm run lint`, **typecheck** `npm run typecheck`, **tests** `npm run test:all` — see [Test Baseline](#test-baseline--3-tier-architecture) above.


## Observability / Workers Logs policy — 2026-09 cost incident

**What happened (2026-09-05):** the Cloudflare account (b8b395a6029fc23bcc4f4ac31fcd1f1c) crossed its $25 usage alert mid-month. Root cause: Workers Logs ingestion — observability left at/near max (head_sampling_rate 1.0, logs + traces + invocation_logs all on) across dozens of deployed workers produced ~54M log events/month against the 20M free tier (≈$0.60 per additional million). Biggest burners: the cashu-mint-* cluster under continuous loop traffic (cashu-mint-signet alone ~7.4M events/week) and boltz-bridge-* at sampling 1.0.

**State since 2026-09-05:** observability is hard-zeroed on ALL workers in this account — via the Cloudflare API (live settings) and in every wrangler config in this repo (`observability.enabled = false`, head_sampling_rate 0, logs/traces/invocation_logs off). This is deliberate for the rest of billing month September 2026. Historical sampling values are recoverable from git history.

**Rules for agents working here:**
1. Do not deploy with observability enabled or with raised sampling "for visibility". Default is OFF/0 everywhere.
2. Debugging: enable selectively — only the specific worker being debugged, lowest rate that gives signal (start 0.05–0.1), `invocation_logs: true` only if truly needed — and zero it again in the same PR or an immediate follow-up.
3. Never leave head_sampling_rate at/near 1.0 on a deployed worker; on a busy worker that alone costs real money (see incident above).
4. When planning features/deployments, budget log volume explicitly: estimated events/month ≈ requests/month × log lines/request × sampling rate, checked against the 20M account-wide free tier.
5. After any deploy that touches logging, check Workers & Pages → Observability and the billing usage page; budget alerts are configured on the account.

Workers deployed from this repo: boltcard-poc, boltcard-poc-staging

## Boltcard line canon (cross-repo)

This worker is the read-path hub of a six-repo line. The canonical line
doctrine — repo map, SUN read-path architecture, the vectors-as-oracle
conformance rule, bench touchpoints, and the lane-B1 conformance
cross-references — lives in
[ntag424-vectors/AGENTS.md](https://github.com/Amperstrand/ntag424-vectors/blob/main/AGENTS.md).
Two rules from it bind this repo directly:

- **Vectors are the oracle.** `@ntag424/crypto` (and this repo's
  key-generation semantics) must pass every canonical `vectors.json`
  vector its API can express; vendored vector copies ride that repo's
  drift CI ([Amperstrand/ntag424-vectors#1](https://github.com/Amperstrand/ntag424-vectors/issues/1)).
- **Provenance beats votes.** If the worker and another implementation
  disagree, a vector is lifted from a documented source (AN12196, RFC
  4493, or a hardware-proven capture) and both are fixed to it — never
  the reverse. The K4/CardKey example-block rule (#59: synthetic bytes
  only) is the same doctrine applied to docs.

The vertical test rig contract (worker #64, lane evidence
[Amperstrand/bolty-rs#101](https://github.com/Amperstrand/bolty-rs/issues/101),
cross-link #65): local offline `wrangler dev`, software SUN emulator for
the card leg, tamper leg must produce the 403. Lane B1's conformance
work is cross-referenced from the canon.
