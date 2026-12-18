# Architecture

Map of the Boltcard Cloudflare Worker, derived from the code in this repository: the trust boundaries,
routing, card authentication, lifecycle, state ownership, financial operations, browser code, simulators,
deploy path and known limitations. Conventions for working in the code are in [`AGENTS.md`](../AGENTS.md);
how to install, run and test it is in the [README](../README.md). Every statement was read from the code at
the commit that added this file; counts name their source.

## 1. Purpose and scope

The Worker turns an NTAG 424 DNA card into a payment instrument (see the [README](../README.md)). It is one
Cloudflare Worker (`wrangler.toml`: `name = "boltcard-poc"`, plus an `env.staging` block named
`boltcard-poc-staging`), written in TypeScript on itty-router, with one Durable Object class and one KV
namespace.

| Area | What the user does | Where it starts |
|---|---|---|
| Lightning card | taps the card; a wallet withdraws | `GET /?p=..&c=..` (`handlers/lnurlwHandler.ts`), callback `handlers/lnurlHandler.ts` |
| Closed-loop balance | an operator tops up, charges, refunds or voids | `routes/operator.ts` |
| Demonstrations | identity check, one-time passwords, verifiable credentials, Nostr pairing | `routes/public.ts`, `routes/admin.ts` |

Not covered here: the card protocol and key derivation
([`boltcard-protocol.md`](boltcard-protocol.md)), the reasoning behind the lifecycle
([`card-lifecycle-design.md`](card-lifecycle-design.md)), the route-by-route list
([`ROUTE-INVENTORY.md`](engineering-campaign/ROUTE-INVENTORY.md)), what each test tier proves
([`TEST-MATRIX.md`](engineering-campaign/TEST-MATRIX.md)) and the recorded findings
([`SECURITY-FINDINGS.md`](engineering-campaign/SECURITY-FINDINGS.md)).

Where an older document names the code differently, this file follows the code:

| Older document says | Code at this commit |
|---|---|
| `docs/engineering-campaign/ARCHITECTURE.md`: 95 route registrations, 28 Durable Object routes (measured at `a038470`) | 97 registrations ([`ROUTE-INVENTORY.md`](engineering-campaign/ROUTE-INVENTORY.md)); 29 routes in `durableObjects/CardReplayStore.ts` |
| `docs/card-lifecycle-design.md`: `durableObjects/CardReplayDO.ts` | `durableObjects/CardReplayStore.ts` and `durableObjects/cardReplay/` |
| `docs/engineering-campaign/DEPENDENCY-REVIEW.md`: vendored `aes-js` under `public/static/js/` | `static/js/vendor-aes-js.js`; `public/` holds only `public/static/css/tailwind.css` |
| `SECURITY-FINDINGS.md` OWNER-6: three inline scripts (`/test-error`, `/nfc-uid`, `/sw-clear`) | the first two load static scripts (`5657f01`, `88368bf`); `/sw-clear` is the one inline script the lint baseline allows (`routes/static.ts`) |
| `AGENTS.md` (before 2026-12-13): a card's Durable Object processes requests sequentially, so no race exists | requests interleave after the handler's first `await`; correctness comes from synchronous SQL (section 7) |

## 2. System context and trust boundaries

```mermaid
flowchart LR
  subgraph Untrusted["Untrusted input"]
    Card["NTAG 424 card: NDEF URL with p and c"]
    Wallet["Wallet app"]
    Browser["Browser: operator, cardholder"]
  end
  subgraph Worker["Worker: one Cloudflare Worker"]
    Entry["index.ts: rate limit, security headers, catch-all"]
    Routes["routes/*"]
    Handlers["handlers/*, card/*, utils/*"]
    DO["Durable Object CardReplayStore: one per card"]
    KV["KV namespace UID_CONFIG"]
  end
  subgraph External["External services: answers are not trusted"]
    CLN["Core Lightning node, REST"]
    Relay["LNBits upstream or lnforward"]
    Nostr["Nostr relay"]
  end
  Wallet -- "GET slash, callback" --> Entry
  Browser -- "pages and JSON APIs" --> Entry
  Entry --> Routes --> Handlers
  Handlers --> DO
  Handlers --> KV
  Handlers -- "clnrest pay" --> CLN
  Handlers -- "proxy and cashu relay" --> Relay
  Handlers -- "profile lookup" --> Nostr
  Card -. "URL read by a phone" .-> Wallet
```

The Worker is the only component that moves value; everything else is untrusted input or an external answer.
Two properties of the card data shape every decision after it. The UID is sent in the clear, so anyone who
has seen a card can name it. The only secret the card proves is the CMAC, so a request without a valid CMAC
is a request about a card, not from it.

| Boundary | Mechanism | Code |
|---|---|---|
| Card to Worker | `p` is AES-encrypted with the card's K1 and holds UID and counter; `c` is an AES-CMAC over UID, counter and the URL | `boltCardHelper.ts`, `utils/cardAuth.ts` |
| Wallet to Worker (callback) | one claim per key version and counter; the first callback wins | `handlers/lnurlHandler.ts`, Durable Object `/claim-tap` |
| Browser to operator pages | session cookie `op_session` signed with HMAC-SHA256; CSRF double-submit cookie `op_csrf` on state-changing methods | `middleware/operatorAuth.ts`, `middleware/withOperatorAuth.ts` |
| Key material | operator session, or `KEY_ENDPOINTS_AUTH=operator` for the routes wrapped in `withKeyEndpointAuth` | `routes/api.ts`, `middleware/withKeyEndpointAuth.ts` |
| Request host | `ALLOWED_HOSTS` refuses the LNURL surface on any other host with 400 | `middleware/withHostPinning.ts`, `routes/public.ts` |
| Request rate | one counter per limiter, who it counts and window in the `RATE_LIMITS` KV namespace (`<address>`, `login:<address>`, `client-error:<address>`, `tap:<uid>`); no limit when the binding is absent | `rateLimiter.ts`, `index.ts`, the three handlers |
| Browser code | CSP `script-src 'self'`; every script comes from the Worker's bundle | `index.ts` (`SECURITY_HEADERS`), `routes/static.ts` |
| External answers | `FETCH_TIMEOUT_MS` (10 s), `redirect: "manual"`, body-shape checks | `handlers/lnurlHandler.ts`, `handlers/proxyHandler.ts` |

Bindings the owner can switch. All are off or unset by default (`utils/envFlags.ts`, `middleware/`):

| Binding | Effect when on | Default |
|---|---|---|
| `REPLAY_ENFORCE` | a replayed counter is refused with 409 at the three sites (`utils/validateCardTap.ts`, `handlers/lnurlwHandler.ts`, `handlers/lnurlPayHandler.ts`) instead of logged | off |
| `K1_FRESH`, `K1_FRESH_TTL_SECONDS` | step 1 issues a random, single-use `k1` instead of using the card CMAC (`k1 = c`) | off |
| `REFUSE_WINDOWED_MAC` | step 1 refuses a card whose CMAC verifies only with its URL MAC window | off (issue #132) |
| `CARD_INFO_REQUIRE_CMAC` | `/card/info` refuses a tap whose CMAC does not validate | off |
| `IDENTITY_DEMO_FALLBACK` | `/api/verify-identity` answers for a card that has no enrollment | off |
| `ENABLE_PERCARD_FALLBACK` | identification and CMAC validation retry with the bundled per-card keys (`"1"` or `"true"`) | off |
| `KEY_ENDPOINTS_AUTH=operator` | the routes wrapped in `withKeyEndpointAuth` require an operator session | open |
| `ALLOWED_HOSTS` | host pinning on the LNURL surface | unset, no pinning |
| `WORKER_ENV=production` | the development issuer key, the development session secret and the test session are refused | not set in `wrangler.toml` |
| `RATE_LIMITS` (KV binding) | request counting in `rateLimiter.ts` | not bound in `wrangler.toml` |

## 3. Routing and authentication

`index.ts` creates the router and registers the route modules in this order: `static`, `public`, `operator`,
`api`, `admin`. Its catch-all answers 404 for unknown `/api/`, `/static/` and `/boltcards/` paths and for
scanner-like paths, 204 for well-known noise paths, and redirects any other unknown page to `/` (302).
Security headers and the rate limit are applied there to every response.

| Route class | Registered in | Guard | Examples |
|---|---|---|---|
| Static | `routes/static.ts` | none | `/static/js/:file`, `/static/css/tailwind.css`, `/sw.js`, `/favicon.ico` |
| Card, wallet and public pages | `routes/public.ts` | none, apart from `withHostPinning` on `/boltcards/api/v1/lnurl/cb*` and `/lnurlp/cb` (and inline on the card-tap branch of `GET /`), `withKeyEndpointAuth` on `/api/vc/keys` and `noStore` on four cardholder answers | `GET /`, `/status`, `/login`, `/card`, `/card/info`, `/credential`, `/pair-nostr` |
| Operator | `routes/operator.ts` | `withOperatorAuth` everywhere except the three login and logout routes | `/operator/pos`, `/operator/topup`, `/operator/cards`, `/operator/reconciliation` |
| Operator API | `routes/api.ts` | `withOperatorAuth`; `withKeyEndpointAuth` on `/api/v1/pull-payments/:pullPaymentId/boltcards` | `/api/keys`, `/api/identify-card`, `/api/bulk-wipe-keys` |
| Administration and experimental pages | `routes/admin.ts` | `withOperatorAuth`; six short URLs are plain redirects | `/debug`, `/test-error`, `/experimental/*` |

`withOperatorAuth` (`middleware/withOperatorAuth.ts`) checks the session, and for `POST`, `PUT`, `DELETE`
and `PATCH` also that the `op_csrf` cookie equals the `X-CSRF-Token` header (constant-time compare). It
returns every answer with `Cache-Control: no-store`. The session is a signed JSON payload with `iat`, `exp`
and a `shiftId` (`middleware/operatorAuth.ts`); there is no server-side session store.

The complete list of routes, their guard, their card authentication and the tests that refer to them is
[`ROUTE-INVENTORY.md`](engineering-campaign/ROUTE-INVENTORY.md), generated by `scripts/route-inventory.py`
and held to the live registrations by `tests/security/routeInventory.test.ts`. It lists 97 registrations:
45 behind `withOperatorAuth`, 2 behind `withKeyEndpointAuth`, 2 behind `withHostPinning`, 4 behind `noStore`,
11 redirects and 33 with no guard.

## 4. Card identity resolution

One pipeline turns a tap into an identified card. `resolveCardIdentity()` (`utils/cardAuth.ts`) is the
shared form; `validateCardTap()` (`utils/validateCardTap.ts`) adds replay handling and activation for
operator routes; `handleLnurlw()` (`handlers/lnurlwHandler.ts`) adds key-version resolution.

```mermaid
sequenceDiagram
    participant W as Wallet
    participant S as handleLnurlw (step 1)
    participant D as Durable Object
    participant C as handleLnurlpPayment (callback)
    W->>S: GET slash with p and c
    S->>D: POST /card-state
    D-->>S: state (no row means new)
    S->>S: decrypt p, lifecycle gate, key version, CMAC
    S->>D: POST /record-read (unclaimed row, claim status read)
    S-->>W: 200 withdrawRequest (k1 = c unless K1_FRESH)
    W->>C: GET /boltcards/api/v1/lnurl/cb/p with k1 and pr
    C->>C: decrypt, CMAC, lifecycle gate
    C->>D: POST /record-tap
    D-->>C: accepted or refused
    alt counter seen before
        C->>D: POST /claim-tap
        D-->>C: claimed or not
    end
    opt not claimed
        C-->>W: 409 Tap already claimed
    end
    opt claimed
        C->>D: POST /debit (fakewallet) or CLN REST pay (clnrest)
        C->>D: POST /update-tap-status
        C-->>W: 200 OK or ERROR
    end
```

The steps of step 1 (`handleLnurlw()`):

1. `p` and `c` must be present; an odd-length or non-hex `c` is refused with 400 before any cryptography
   (`isEvenHex`, `boltCardHelper.ts`).
2. `extractUIDAndCounter()` decrypts `p` with each configured K1 and keeps the first result whose plaintext
   starts with `C7`. The K1 list comes from `getBoltCardK1()` (`getUidConfig.ts`): `BOLT_CARD_K1_0` and
   `BOLT_CARD_K1_1`, else `BOLT_CARD_K1`, else a key derived from `ISSUER_KEY`. The per-card K1 retry runs
   only with `ENABLE_PERCARD_FALLBACK`.
3. The card's state is read from its Durable Object. A state outside the `canWithdraw()` allow-list
   (`utils/constants.ts`: `active`, `discovered`, `keys_delivered`, `pending`, `new`, `legacy`) is refused
   with 403.
4. The key version is resolved. A `keys_delivered` card is version-scanned (`detectCardVersion()`,
   `utils/versionDetection.ts`, over `utils/cmacScan.ts`) and activated with the proven K2. A `pending`,
   `new` or `legacy` card goes through `discoverUnknownCard()`, which tries every issuer key candidate
   (`getAllIssuerKeyCandidates()`, `utils/keyLookup.ts`) and becomes `discovered`.
5. `getUidConfig()` (`getUidConfig.ts`) reads the card config from the Durable Object (`/get-config`). A
   failed read is an error (the handler answers 503); a missing row falls back to the deterministic keys of
   the resolved version with `payment_method: "fakewallet"`.
6. The CMAC in `c` is verified with the card's K2 (`validateCmacWithPercardFallback`). A `proxy` or `cashu`
   card is relayed before this check; the log line says that CMAC validation is deferred to the backend.
7. `routeByPaymentMethod()` relays (`proxy`, `cashu`), builds a pay request (`lnurlpay`) or builds the
   withdraw response (`fakewallet`, `clnrest`) after the counter check and the read record.

The deterministic keys come from `getDeterministicKeys(uidHex, env, version)` (`keygenerator.ts`): UID,
`ISSUER_KEY` and key version in, K1 to K4 out. Without `ISSUER_KEY` it uses the public development key
`00000000000000000000000000000001`, and it throws when `WORKER_ENV` is `production`.

An identified card is not an authorized one. A valid CMAC proves that the request carries data the card
produced for that counter. Moving value needs more: a withdrawal needs the callback claim, an operator
operation needs the session and the CSRF token, a cardholder state change (`/api/card/lock`,
`/api/card/reactivate`) is its own route with its own state check, and key material sits behind
`withOperatorAuth` or `withKeyEndpointAuth`.

## 5. Lifecycle and key versions

Lifecycle state lives in the card's Durable Object, in the `card_state` table (one row per card). The
transitions are SQL upserts in `durableObjects/cardReplay/cardStateHandlers.ts`; the Worker calls them
through `card/lifecycle.ts`. A card with no row is `new`.

```mermaid
stateDiagram-v2
    [*] --> new: no row
    new --> pending: key fetch (markPending)
    new --> discovered: first tap with a valid CMAC
    legacy --> discovered: first tap with a valid CMAC
    pending --> discovered: first tap with a valid CMAC
    new --> keys_delivered: deliverKeys
    discovered --> keys_delivered: deliverKeys
    active --> keys_delivered: deliverKeys (new version)
    keys_delivered --> active: tap proves an issued version
    active --> terminated: terminateCard
    discovered --> terminated: terminateCard
    terminated --> keys_delivered: deliverKeys (cardholder re-activate)
    active --> wipe_requested: requestWipe
```

| Transition | Durable Object route | What else the statement writes | Called from |
|---|---|---|---|
| no row to `pending` | `/mark-pending` (only when no row exists) | key provenance, fingerprint, label, `first_seen_at` | `handlers/fetchBoltCardKeys.ts` |
| no row, `pending`, `new`, `legacy` to `discovered` | `/discover` | `active_version`, provenance (no row: also `latest_issued_version`) | `handlers/lnurlwHandler.ts` (`discoverUnknownCard`) |
| any to `keys_delivered` | `/deliver-keys` | `latest_issued_version + 1`, `active_version` cleared, `keys_delivered_at` | `handlers/fetchBoltCardKeys.ts`, `handlers/cardBatchHandler.ts`, `handlers/cardDashboardHandler.ts` (`/api/card/reactivate`, card must be `terminated`) |
| any to `active` | `/activate` | `active_version`, `activated_at`, `terminated_at` cleared | after a tap that proves the keys (`handlers/lnurlwHandler.ts`, `utils/validateCardTap.ts`) and `handlers/cardBatchHandler.ts` |
| any to `terminated` | `/terminate` | `terminated_at` | `handlers/cardBatchHandler.ts`, `handlers/cardDashboardHandler.ts` (`/api/card/lock`, card must be `active` or `discovered`), `handlers/loginActions.ts`, `handlers/resetHandler.ts` |
| any to `wipe_requested` | `/request-wipe` (404 when no row) | `wipe_keys_fetched_at` | `handlers/cardBatchHandler.ts`, `handlers/fetchBoltCardKeys.ts`, `handlers/loginActions.ts` |

The operator activation form (`POST /experimental/activate/form`, `handlers/activateCardHandler.ts`) is
not a lifecycle transition: it registers the version-1 deterministic keys and `fakewallet` for a card that
holds no newer keys and no other keys. Every server-side transition, it included, records an instruction.
It does not prove that the chip was programmed or wiped; that needs the card and a programmer.

Rules that hold across every transition
([`CLAIMS-LIFECYCLE.md`](engineering-campaign/evidence/C/CLAIMS-LIFECYCLE.md), C3e):

- No transition deletes a withdrawal claim (`tap_claims`) or a counter mark (`counter_marks`). Claims are
  filed per key version, so the claims of a card's previous keys cannot block a re-programmed card and stay
  refused for good.
- `/activate` clears one table, `k1_challenges`, and only when the tap proved the newest issued version of a
  card that had keys before. The challenges are short-lived authorizations, not claims.
- The Durable Object has no `/reset` route; an unknown route answers 404.
- Every transition calls `indexCard()` so that the KV card index follows the state (`replayProtection.ts`).

## 6. Where state lives and which copy is authoritative

| Data | Where | Written by | Authority |
|---|---|---|---|
| Lifecycle, key versions, timestamps | Durable Object `card_state` | the lifecycle routes of section 5 | authoritative |
| Balance and journal | Durable Object `transactions` and `card_state.balance`; integers, capped at `MAX_BALANCE` | `/debit`, `/credit`, `/void` | authoritative |
| Withdrawal claims | Durable Object `tap_claims` (one row per key version and counter), `taps` (one row per counter, with `status` and `transmitted`), `counter_marks`, `replay_state` | `/record-tap`, `/record-read`, `/claim-tap`, `/check`, `/mark-transmitted`, `/update-tap-status` | authoritative for replay protection |
| `K1_FRESH` challenges | Durable Object `k1_challenges` | `/k1-issue`, `/k1-verify` | single-use |
| Card config (K2, payment method, relay addresses) | Durable Object `card_config` | `/set-config`, `/set-k2`, `/import-state` | authoritative for routing; no row means deterministic keys |
| Card index | KV `card_idx:<uid>`, 90-day TTL | `indexCard()` (`utils/cardIndex.ts`) | derived and eventually consistent; it authorizes nothing |
| Audit log | KV keys under `audit_log:`, 90-day TTL | `recordAuditEvent()` (`utils/auditLog.ts`) | at least once |
| Shift summaries | KV keys under `shift_op:` and `shifts:index` | `updateShiftSummary()` (`utils/shiftSummary.ts`) | a cross-check, never a balance |
| POS menu | KV `pos_menu:<terminal>` | `handlers/menuHandler.ts` | operator input |
| Nostr pairing and relay profile cache | KV `card_nostr:<uid>`, `nostr_profile:<npub>` | `handlers/nostrPairingHandler.ts`, `utils/nostrRelay.ts` | demonstration |
| Identity enrollment | KV, bare UID as key | `handlers/identityHandler.ts` | demonstration |
| Verifiable-credential issuer keys | KV `vc_issuer_keys_<algorithm>` | `utils/vc.ts` | created once on first use |
| Request counters | KV `RATE_LIMITS` (separate binding) | `rateLimiter.ts` | absent means no limit |
| Operator session and CSRF | cookies `op_session`, `op_csrf` | `middleware/operatorAuth.ts` | signed, not stored |
| Browser state | localStorage: `boltcard_params`, `virtual_boltcard`, `vc_profile`, `pos_mode`, `terminal_id`, `pos_input_mode`, `pos_wedge_prefix`, `pos_wedge_suffix` | `static/js/*.js` | never trusted by the Worker |
| Keys, NDEF URL, secure-mirroring settings | the physical card | a programmer, `scripts/pcscd-bridge.py`, `tools/ntag424/` | the card itself |

The schema is created when the Durable Object starts (`initCardReplaySchema()` inside
`blockConcurrencyWhile`, `durableObjects/CardReplayStore.ts`) with `CREATE ... IF NOT EXISTS` statements; a
column added later (`taps.transmitted`) is added in place by an `ALTER TABLE` that is ignored when the
column already exists. Nothing outside the Durable Object decides whether value moves. KV holds the card
index and the reports derived from it.

## 7. Financial operations

| Operation | Route | Checks before the write | Durable Object write | Record |
|---|---|---|---|---|
| Top-up | `POST /operator/topup/apply` | session, CSRF, card tap (`withCardTap`, `utils/cardHandler.ts`), amount a positive integer and at most `MAX_TOPUP_AMOUNT` when set | `/credit`, note `topup:<shift>`, optional idempotency key | audit event `topup`, shift summary |
| Top-up from the login page | `POST /login` (`action: "top-up"`) | session (its cookie is `SameSite=Strict`; no CSRF token, the route is not under `withOperatorAuth`), no card tap: the card's configuration is read and a Cashu card refused, amount a positive integer and at most `MAX_TOPUP_AMOUNT` when set | `/credit`, note `Manual top-up via login page`, optional idempotency key (the page sends one) | audit event `topup` with `via: "login_page"`, shift summary, once per key |
| POS charge | `POST /operator/pos/charge` | session, CSRF, card tap | `/debit`, note `pos:<shift>:<terminal>[:<name>:<qty>@<price>]`, optional idempotency key | audit event `pos_charge`, shift summary |
| Refund | `POST /operator/refund/apply` | session, CSRF, card tap; a partial refund needs a positive amount, a full refund uses the balance | `/credit`, note `refund:<shift>` | audit event `refund`, shift summary |
| Void | `POST /operator/void/apply` | session, CSRF, card tap; the target must be a POS charge that is not voided | `/void`: marks `voided_at`, credits the amount, journal row `void:<id>` | audit event `void`, shift summary |
| Withdrawal, step 1 | `GET /?p=..&c=..` | CMAC (or relay), lifecycle gate, counter check | `/record-read`: an unclaimed row and a claim with status `read` | none |
| Withdrawal, callback | `GET /boltcards/api/v1/lnurl/cb*` | CMAC or `K1_FRESH` challenge, lifecycle gate, claim | `/record-tap`, `/claim-tap`, then `/debit` (`fakewallet`) or the CLN REST call (`clnrest`) | `taps.status` |
| LNURL-pay callback | `GET /lnurlp/cb` | CMAC, lifecycle gate, claim | `/claim-tap` without an invoice | `taps.status` |

Amounts are integers. The POS charge takes the amount the client sends (`handlers/posChargeHandler.ts`);
there is no server-side check that it equals the sum of price times quantity (C3FR-8).

Each operation is guarded twice: the handler refuses a card outside the allow-list, and the Durable Object
route that writes the balance refuses it again (`lifecycleRefusal()`, `durableObjects/cardReplay/balanceHandlers.ts`).
The second check is the one that holds when a card is terminated between the two.

**Concurrency.** A Durable Object instance runs one request at a time only until the handler's first
`await`. After the body is parsed, each route runs its read-check-write as synchronous SQL with no `await`
in between (`durableObjects/cardReplay/`). A request that interleaves therefore sees either the whole
earlier write or none of it. The withdrawal callback claims the tap before it looks at the balance
(`handlers/lnurlHandler.ts`): a replay of a claimed counter is refused with 409 even when the first attempt
failed for lack of balance, so a failed attempt consumes the tap and nothing is paid twice.

**A lost answer.** The operator pages send an idempotency key with a top-up or a POS charge, and so does the
login page's top-up (`static/js/login.js`: one key per card and amount, replaced after a success or a
conflict, D-047), and keep it across retries (`utils/schemas.ts`, D-020). The Durable Object answers a retry that carries the same key with the
original result and `idempotentReplay: true`, before the lifecycle and balance checks; a key that names a
different operation is refused with 409 and a malformed key with 400; without a key the operation is applied
again. The handler writes the audit event for an absorbed retry as well (`handlers/topupHandler.ts`,
`handlers/loginActions.ts`), so
the ledger is exact and the audit log is at least once. The shift summary counts the operation once: its
record is named after the idempotency key, every answer rewrites that record, and the first shift to count
it leaves a mark that keeps a retry answered in another shift from counting it again (D-039).

**Settlement outcome.** For `clnrest` the Worker writes `transmitted = 1` and status `paying` before it
calls the node, and records what the node answered as `completed`, `failed` or `unknown`
([`PAYMENT-INTENTS.md`](engineering-campaign/evidence/C/PAYMENT-INTENTS.md), section 2). `unknown` means
the request was sent and no usable answer came back; such a tap is not recorded as failed and is left for
reconciliation (same document).

## 8. Reporting

Reports are derived from KV records that are written after the ledger has answered, so they are eventually
consistent and not a snapshot. The audit log (`utils/auditLog.ts`) appends one record per operator answer,
an absorbed retry included, and is therefore at least once. A top-up made from the login page is recorded
like one made from the operator page, under the operator's shift and with `via: "login_page"`
(`handlers/loginActions.ts`, D-046). Shift summaries (`utils/shiftSummary.ts`) are
totals derived on read from append-only records; an operation that carries an idempotency key is counted
once (D-039). The venue totals cover every shift found; the per-shift table lists the `MAX_SHIFT_SUMMARIES`
(200) most recent rows and `/operator/reconciliation/data` says how many it omitted (`totalShifts`,
`shiftsOmitted`). A record listing that stops at its bound (100 pages) reports `truncated: true` (D-023) and
the shift report repeats it in the `X-Shift-Report-Truncated` header and a banner on the page. A card's
balance is read from the Durable Object, never from a summary. A store read that fails fails the report
(500): the report readers throw. `/operator/health/data` catches the failure and answers with the figure
absent (`financials` or `recentEvents` is `null`; D-041), and `listShiftSummaries()` / `getShiftSummary()`
(hints, the ledger model harness and tests) answer empty, as does the best-effort
`_listAuditEvents()` (tests). The pages are
`/operator/reconciliation`, `/operator/audit/export`, `/operator/shift/report` and `/operator/health`
(`routes/operator.ts`).

The audit download (`handlers/reportsHandler.ts`) is bounded at 20 listings or 25 seconds and reads newest
first, so when the budget ends it the oldest events are missing: a page costs about 2.3 s on the deployed store,
where the time budget ended the earlier reader, which read from the oldest key, after about 11 pages. The store lists a prefix from its oldest key and has no way back from the end, so the
read (`newestKeyPager()`, `utils/kvNewest.ts`) finds the widest aligned range of the export's clock that one
page holds whole, answers that range, and walks back through the ranges before it: a range one page holds whole
is answered as it is, one too full for it is read in order to its end within ten listings, one fuller still by
its ten children, the newest first. Each step answers one whole range, and the walk makes no listing once a
bound is reached. A range's keys are then read newest first in batches of 100, and the read can stop between
batches when the clock ends it, so a cut download holds the newest events and lacks the oldest, and its last
range may be part. The clock is the export's start: an
event recorded after it is not in the download. The download says a cut in the file itself (D-048): the JSON
download is an object `{ events, truncated, reason, pages }`, and a cut CSV download ends with the line
`# truncated: <reason> after <N> pages; the oldest events are not in this file`; a whole CSV download has no
such line. `pages` counts listings. A range that was being read when the budget ended counts as it was listed,
and the entries of it that were not read are in neither the file nor `X-Audit-Export-Unread`. `truncated: false`
says that no bound ended the download, not that `limit` was not applied. The line is the last one of a file
whose rows run newest first. A CSV reader that requires the same number of fields in every row refuses a cut
file; a spreadsheet shows the line as a last row with one cell. A bound that ends the read before one range is
answered is a failed export (500), not an empty file that says it is cut; so are a range whose pages stay empty
while the store says there is more and a listing that says there is more and gives no cursor. The tiers' store
is in memory, where a listing costs microseconds, so a cut is reached there only through the handler's bounds,
which the integration tier exercises by calling the handler with a six-listing bound on its own store.

The health page reads the store in bounded requests (D-041). `/operator/health/data` carries the probes,
the financial totals and the recent events, and no card. `/operator/health/cards` counts the cards of one
page of the card index (at most 999 cards, one store read each, 1,000 store operations with the listing:
the Free plan's cap) and names the next page; the page adds the pages up and says how many cards could
not be read (a listed record whose read fails or that is not what `indexCard()` writes counts as unread). Its figures are absent from the data answer (`cards` is null
there), so that none is read as a zero; the data answer's own figures are absent the same way when their
records could not be read, and the page shows a dash and says so. The cards change slowly: the page counts
them on the first load, on a manual refresh, and on an automatic refresh (every 30 s) once the last count
is five minutes old, one count at a time (a refresh that arrives while one runs joins it); the note
under Card Overview says when they were last counted. Before, one request
read every card and then the shift records: on the public deployment that was about 8,000 store reads
before the shift records, the reads that followed failed in the same invocation, and the page answered
zero financial totals and no recent events (issue #168).

## 9. Browser code

Pages are rendered on the server (`templates/`, `renderTailwindPage()`, `rawHtml`). The browser code is
plain JavaScript without a framework, one file per concern in `static/js/`, embedded in the Worker's bundle
(`static/js/exports.ts`, built by `scripts/sync-js-exports.mjs`) and served by `routes/static.ts` under a
content-hashed `?v=` key. `staticJsUrl()` in `utils/rawTemplate.ts` is the only place a script's address is
spelled and `staticScript()` builds the tag from it. There is no `[assets]` binding and no third-party
origin: `aes-js` and `qrcodejs` are vendored as `static/js/vendor-aes-js.js` and
`static/js/vendor-qrcodejs.js`.

How a browser may keep them (`static/js/registry.ts`, `static/stylesheet.ts`, `static/cachePolicy.ts`,
`index.ts`, `static/pwa-assets.ts`): a script, and the stylesheet, is sent as
`public, max-age=31536000, immutable` only under the address that carries that file's own hash, with that
hash as its ETag; under a bare address or another version the same bytes come with `public, max-age=0`, so
a browser asks again instead of keeping them for a year. A page document (`text/html`) that carries no cache policy is sent with
`Cache-Control: no-cache`, so each load reads the script addresses of the current build; the `no-store` of
operator and cardholder routes is unchanged. The service worker keeps `/static/` answers cache-first under
the full request URL and precaches no script. The Worker's request log names a `/static/` request with its
query and every other path by its pathname.

| Rule | Enforced by |
|---|---|
| No `innerHTML`; DOM built with `textContent`, `createElement`, `replaceChildren` | `scripts/check-innerhtml.js` (`npm run lint:innerhtml`) |
| No inline script block or inline event handler in a rendered page; one baseline exception, `/sw-clear` in `routes/static.ts` | same script; `tests/checkInlineScripts.test.ts` |
| Every script address through `staticScript()` or `staticJsUrl()`; no hand-built `src="/static/js/…"` in `templates/`, `handlers/` or `routes/` | `scripts/check-static-script.js`, `scripts/check-build-info.js`, `tests/staticScriptAddressing.test.ts` |
| A script, and the stylesheet, is `immutable` only under the address that carries its hash; a page document is `no-cache` | `static/js/registry.ts`, `static/stylesheet.ts`, `static/cachePolicy.ts`, `index.ts` | `tests/staticScriptCachePolicy.test.ts`, `tests/stylesheetCachePolicy.test.ts`, `tests/documentCachePolicy.test.ts`, `tests/e2e/script-versioning.spec.ts` |
| The service worker answers a script only under the address it was asked under, and precaches no script | `static/pwa-assets.ts` | `tests/serviceWorkerScriptCache.test.ts` |
| One Web NFC reader per page (`window.BoltcardNfc`, `static/js/nfc.js`) | `tests/nfcHoldSource.test.ts`, [`nfc-reader-hold.md`](nfc-reader-hold.md) |
| `/login` runs one card flow at a time; a flow older than 30 s is superseded (`static/js/login.js`) | `tests/e2e/login-tap-race.spec.ts` (issue #140) |
| A top-up sent again from `/login` after a failure carries the key of the attempt it repeats; the page replaces the key after a success, a conflict, or another amount (`static/js/login.js`) | `tests/e2e/login-topup-idempotency.spec.ts` (issue #238) |
| A tap that `/login` ignores does not use up the scanner's debounce window (`accept` in `static/js/nfc.js`); the delayed terminated view of a confirmed wipe is retired by a rescan or another card's tap (`static/js/login.js`) | `tests/e2e/login-tap-race.spec.ts`, `tests/e2e/nfc-hold.spec.ts` (issues #145, #146) |

The virtual card simulator (`static/js/virtual-card-sim.js` on every page, `static/js/virtual-card-widget.js`
on `/virtual`) computes real AES-ECB and CMAC taps in the browser; what it does not model is listed in
[`SIMULATOR-FIDELITY.md`](engineering-campaign/SIMULATOR-FIDELITY.md).

## 10. Tests and simulators

| Level | Command | What it runs |
|---|---|---|
| Unit | `npm test` (`vitest.config.js`: `tests/**/*.test.{js,ts}` except `tests/do/` and `tests/integration/`) | Node environment; the Durable Object is an in-memory mock (`tests/replayNamespace.ts`); includes the conformance vectors (`tests/ntag424Vectors.test.ts`), `tests/security`, `tests/conformance` and `tests/adapters` |
| Durable Object | `npm run test:do` | the real class on SQLite |
| Integration | `npm run test:integration` | the whole Worker in-process, with fakes of the external payment adapters |
| Fault suite | `npx vitest run --config tests/fault/vitest.fault.config.js` | the `tests/fault/*.fault.ts` scenarios against a fake external service; `FAULT_STRICT=1` asserts the documented outcome |
| Ledger model | `bash tests/ledger/run-ledger-model.sh` | the Worker's ledger against an independent reference ledger (`tests/ledger/referenceLedger.ts`) |
| Real node | `bash tests/regtest/run-clnrest-contract.sh` | opt-in, Docker, regtest only |
| Browser | `npm run test:e2e:local` | Playwright against an isolated local Worker; the spec list is an allowlist in `playwright.config.ts` |
| Card journeys | `tests/journeys/` | data (`journeys.json`: provision-topup-charge, withdraw-refuse-replay, terminate-reprovision) replayed by `runner.ts` through an HTTP port and a card port, on more than one tier |
| Virtual reader | `tools/vpcsc/` | a virtual NTAG 424 behind a lane-private `pcscd` |

A journey is data that [`tests/journeys/runner.ts`](../tests/journeys/runner.ts) replays through two ports:
a `JourneyCard` supplies keys and taps (`cards.ts`) and an `HttpPort` carries requests (`ports.ts`). What
each tier proves and cannot prove is in [`TEST-MATRIX.md`](engineering-campaign/TEST-MATRIX.md); this file
repeats no counts from it.

## 11. Deploy path

A change reaches the deployment only through `.github/workflows/ci.yml`:

| Job | Runs when | Does |
|---|---|---|
| `test` | every pull request and push to `main` | typecheck, lint, conformance vectors, unit, Durable Object and integration tiers, then an anti-silent-skip check (`scripts/ci/check-test-results.mjs`) |
| `e2e-local` | every pull request and push to `main` | the browser suite against an isolated local Worker |
| `deploy-staging` | push to `main`, after `test` and `e2e-local` | `node scripts/build_keys.js`, `wrangler deploy --env staging`, revision read-back from `/status` |
| `deploy-production` | after `deploy-staging` | typecheck, lint, unit, Durable Object and integration tiers again; `node scripts/build_keys.js`; `wrangler deploy`; revision read-back; `scripts/live-smoke-test.mjs` |

The revision is injected as `__BUILD_REVISION__` and reported by `GET /status`; Durable Object migrations
are declared in `wrangler.toml` (`[[migrations]]`, tag 1 to 3) and observability is off. The owner policy
for this deployment is the section "Experimental deployment and dummy keys" in [`AGENTS.md`](../AGENTS.md).

## 12. Hardware tests

| Component | Role |
|---|---|
| `scripts/pcscd-bridge.py` | HTTP API over a PC/SC reader: `/status`, `/tap`, `/card-info`, `POST /burn`, `POST /wipe`, `/inspect`; needs `pyscard`, `ndeflib`, `pycryptodome` |
| `tests/e2e/providers/usb-provider.ts` | the Playwright card provider for `TEST_PROVIDER=usb`; talks to the bridge and burns cards through `bolty-cli` |
| `tests/hil/` | phone-as-reader bench harness: a bench lock (`flock`), a local Worker exposed to the phone with `adb reverse`, three verdicts; hardware runs need `--hil` and are started by hand |
| `tools/ntag424/`, `tools/vpcsc/` | the TypeScript model of the card and the virtual reader; see [`VIRTUAL-NTAG424-MODEL.md`](VIRTUAL-NTAG424-MODEL.md) |

The procedure is in [`HARDWARE-TESTING.md`](HARDWARE-TESTING.md). Nothing in `.github/` runs a hardware
test.

## 13. Known limitations

| Limitation | Effect today | Source |
|---|---|---|
| A card with a non-empty SDM MAC window passes step 1 and is refused by the callback | the wallet fetches an invoice for a withdrawal that cannot be paid; refusal at step 1 exists behind `REFUSE_WINDOWED_MAC`, off by default | issue #132, `SECURITY-FINDINGS.md` OWNER-15, decision D-036 |
| `extractUIDAndCounter` keeps the first K1 candidate whose plaintext starts with `C7` | with an unrelated candidate ahead of the card's key, about 1 tap in 256 is refused with 403; it fails closed | issue #149, `SECURITY-FINDINGS.md` OWNER-16 |
| The POS amount is the client's number | a modified page could charge a different amount from the sum of its lines; the lines are recorded, not checked | C3FR-8, `handlers/posChargeHandler.ts` |
| `/void` has no lifecycle check of its own | the handler's card-tap check gates the route; a card terminated between that check and the write can still be voided | C3HR-3, `durableObjects/cardReplay/balanceHandlers.ts` |
| `wrangler.toml` binds no `RATE_LIMITS` and sets no `WORKER_ENV` | request and login limits do not count, and the development issuer key, the development session secret and the test session stay accepted unless the variable is supplied outside the repository | `SECURITY-FINDINGS.md` OWNER-1, OWNER-2 |
| `/card/info` resolves the card without a CMAC check | an observed `p` and any even-length hex `c` read the card's balance and history | `SECURITY-FINDINGS.md` OWNER-7 |
| The repository is public and holds the card keys | anyone can derive the keys of every card issued from them | `SECURITY-FINDINGS.md` OWNER-14, decision D-035 |
| Per-version counter marks are not seeded and a state restore does not know `tap_claims` or `counter_marks` | a card restored from an export is protected by its restored rows, not by the marks | `CLAIMS-LIFECYCLE.md`, C3e residuals |
| A physical counter restart after re-programming was never observed on hardware | the per-version claim design rests on the datasheet and the model, not on a measurement | `SIMULATOR-FIDELITY.md`, `TEST-MATRIX.md` |

## Modernization additions (2026-12-16)

- **Executable architecture rules**: `npm run lint:arch` (dependency-cruiser) enforces the layering on every PR — browser code may not import Worker internals; DO/card stay below the HTTP layer; utils is a leaf; templates never reach storage; no cycles; no orphans. Baseline evidence: `engineering-campaign/evidence/modernization/ARCHITECTURE-BASELINE.md`.
- **Ecosystem browser executor**: `scripts/dev/ecosystem-browser.mjs` (`npm run test:e2e:ecosystem`) runs the ECO-03/04/05 journey on wrangler `createTestHarness()` with the journey stubs as the test process's fetch (DECISIONS.md M-001); it is not part of the standard suites, and CI reaches it only through the `ci-ecosystem-browser.yml` workflow_dispatch, inside a network namespace with no network. The runner accepts a run only on its JSON report (one test passed, none skipped, none flaky), and each of its two harnesses refuses and records every outbound call of its Worker. `scripts/dev/harness-outbound-probe.mjs`, run by the unit tier, holds the wrangler property the executor rests on.
- **CardStore seam** (`card/cardStore.ts`): `CardStore` is what an application-facing balance read must meet — `null` for a card with no `card_state` row, a throw for any failure, never a zero balance. `rpcCardStore` meets it through the typed Durable Object RPC (`CardReplayStore.getBalanceRpc`, listed in `CardReplayRpc` in `durableObjects/cardReplay/routes.ts`, and answered from the same read as the HTTP route: `readBalanceRow`). `httpCardStore` is the facade read as deployed — zero for an absent card, an absent binding or an error answer, a rejection for a call that throws — and is not a `CardStore`. No production caller uses either store yet; writes stay on the HTTP routes (DECISIONS.md M-007, MODERNIZATION-ADRS.md ADR-M7).
