# ARCHITECTURE — map of the Worker at the end of the campaign

Measured on `campaign/integration@a038470` by reading the code and counting lines (tests and generated files excluded).
Unit O1 (a full architecture review) did not run; this is the map the campaign needs to reason about state and tests.

## Shape

One Cloudflare Worker (`boltcard-poc`, two configuration blocks: default and `staging`), written in TypeScript on
itty-router, with one Durable Object class and one KV namespace.

| Part | Location | Size (lines) | Role |
|---|---|---|---|
| Entry and routing | `index.ts`, `routes/{public,operator,api,admin,static}.ts` | 297 + entry | 95 registrations: 45 behind the operator session, 2 behind the key-endpoint gate, the rest public or static (`ROUTE-INVENTORY.md`) |
| Handlers | `handlers/` (49 files) | 4623 | One file per route family: tap and callbacks, operator desk pages, card dashboard, lifecycle, identity and credential demos, fiat rails |
| Domain helpers | `card/` (8 files) | 430 | Lifecycle transitions, taps and replay, balance, the Durable Object facade, the card index |
| Utilities | `utils/` | 4001 | Card authentication, validation, BOLT 11, key lookup and derivation, environment flags, currency and fiat rails, templates helpers |
| Durable Object | `durableObjects/CardReplayStore.ts`, `durableObjects/cardReplay/` | 1689 + entry | 28 internal routes behind one typed contract table (`routes.ts`): card state, taps and claims, balance and transactions, config, k1 challenges, export and import |
| Middleware | `middleware/` | 317 | Operator session and CSRF, key-endpoint gate, host pinning, `no-store` |
| Pages and scripts | `templates/` (3530), `static/js/` (8422) | | Server-rendered pages with content-hashed script and stylesheet keys; all scripts are embedded in the bundle and served by the Worker (no `[assets]` binding) |

Bindings: KV `UID_CONFIG` (card index, shift summaries, rate-limit state), Durable Object `CARD_REPLAY`
(`CardReplayStore`, one instance per card id), optional KV `RATE_LIMITS` (absent in the repository's deploy
configuration, so there is no effective request-rate limit there — OWNER-1).

## The three paths that move or expose value

**1. Card tap (step 1)** — `GET /?p=..&c=..` → `handleLnurlw`:
rate limit → decrypt `p` and verify the CMAC (`resolveCardIdentity`, key version scan when needed) → read the card
config (a Durable Object error fails closed with 503; a missing row falls back to deterministic keys) → lifecycle gate
(`canWithdraw` allow-list) → for a key-delivered card: version detection, store the proven K2, activate (clearing the
previous keys' claims only when the tap proved the newest issued version) → route by payment method → the counter is
recorded and the response is a withdraw request (with a single-use k1 challenge when `K1_FRESH` is on) or a relay.

**2. Withdrawal callback** — `GET /boltcards/api/v1/lnurl/cb*` (host-pinned) → `handleLnurlpPayment`:
validate `pr` or amount → authenticate → lifecycle gate → verify and consume the k1 challenge → record the tap and
claim the counter (409 on a replay) → settle by payment method (`fakewallet`: debit the Durable Object ledger;
`clnrest`: pay the invoice through CLN REST) → record the tap status. For `proxy` and `cashu` cards the wallet settles
against the upstream service, which this Worker's callback gate does not revoke.

**3. Operator mutations** — `POST /operator/{pos/charge,topup/apply,refund/apply,void/apply}`:
operator session and CSRF → authenticate the card tap (`withCardTap` → `validateCardTap`) → one Durable Object write
(`/debit`, `/credit`, `/void`) → audit event and shift summary in KV.

Payment methods (`utils/constants.ts`): `fakewallet`, `clnrest`, `proxy`, `lnurlpay`, `twofactor`, `cashu`.

## Where state lives and which copy is authoritative

| Data | Where | Authority |
|---|---|---|
| Card lifecycle, key versions, timestamps (`card_state`) | Durable Object | authoritative |
| Balance and transaction journal | Durable Object | authoritative; integers in minor units |
| Withdrawal claims (`taps`), counter high-water mark (`replay_state`), k1 challenges | Durable Object | authoritative for replay protection |
| Card config (K2, payment method, relay URLs) | Durable Object `config_json`; deterministic keys derived from `ISSUER_KEY` when a row is absent | authoritative for routing |
| Card index | KV | derived and eventually consistent: search and counts only; it never authorizes anything |
| Shift summary | KV | an aggregate; under concurrent top-ups it lost updates (ledger finding F7, unit C2b) — never a source of truth for balances |
| Rate limits | KV if bound | optional |
| Operator session | signed cookie | `OPERATOR_SESSION_SECRET`, or a public development secret when unset (OWNER-2) |

Nothing outside the Durable Object decides whether value may move. Known residuals are listed in
`SECURITY-FINDINGS.md`; the ones that matter for this table are the claims window of the C2d review (unit C3e) and F7.

## Posture flags (all default OFF unless stated; none was switched by the campaign)

| Binding | Effect when on | Default |
|---|---|---|
| `KEY_ENDPOINTS_AUTH=operator` | key-material endpoints, and since `dddb510` the UID-only login, require an operator session | open (OWNER-5) |
| `REPLAY_ENFORCE` | a replayed counter is rejected on operator taps instead of logged | off |
| `K1_FRESH` (+ `K1_FRESH_TTL_SECONDS`) | single-use k1 challenges on the withdraw request | off (`k1 = c`) |
| `REFUSE_WINDOWED_MAC` | step 1 of a withdrawal refuses a card whose CMAC needs its URL MAC window, as the `k1 = c` callback then would | off (issue #132, owner decision open) |
| `CARD_INFO_REQUIRE_CMAC` | `/card/info` refuses a tap whose CMAC does not validate | off (OWNER-7) |
| `ALLOWED_HOSTS`, `withHostPinning` | pins the two LNURL callbacks to configured hosts | as configured |
| `WORKER_ENV=production` | fails closed for the test-session bypass and development secrets | must be supplied out of band (OWNER-2) |

## Test and tooling layer around the Worker

`TEST-MATRIX.md` lists the ten test layers and what each cannot prove; `SIMULATOR-FIDELITY.md` lists the four card
simulators. Local development: `npm run dev` (loopback, free port, isolated storage, `dev:status`, `dev:reset`). The
virtual reader: `tools/vpcsc` (lane-private `pcscd`, nine error models). Hardware discovery: `tools/hw/discover.sh`.

## Consolidation done by the campaign, and what is still duplicated

Unified during the campaign: the `c` hex gates (`isEvenHex`), the strict Durable Object GET (`doStrictGet`), the
lifecycle allow-list (`canWithdraw`), the operator tap wrapper (`withCardTap`), content-hashed asset keys.

Still duplicated or unreviewed: the hex predicates in `utils/cardMatching.ts`; the activation helper that repeats
two option lines of `activateCard()` (unit C3e); handlers that build similar JSON error responses by hand; the two
template systems (raw `rawHtml` pages and the virtual-card embed page). No unit reviewed file size or coupling
systematically: the largest source files are the client scripts `static/js/vendor-aes-js.js` (803 lines, vendored),
`static/js/login.js` (762) and `static/js/virtual-card-widget.js` (704).
