# Security & spec-conformance audit — 2026-11-13

Scope: the tap/withdraw crypto and LNURL flow vs boltcard spec
(SPEC.md / DETERMINISTIC.md / CARD_PRIVACY.md), the Go reference
(boltcard/boltcard), and the Rust reference (bolty-rs bolty-core).
Method: three-way code comparison, file:line-cited; regression tests
added for both fixed findings (tests/integration/auditRegression.test.ts).

## Verdict on the crypto core

**Conformant.** `p=` decryption (AES single block, 0xC7 gate, offsets,
LE counter) and `c=` verification (SV2 layout, double CMAC, odd-byte
truncation, constant-time compare) are byte-compatible across all three
implementations and pinned to shared cross-language vectors
(tests/ntag424Vectors.test.ts vs DETERMINISTIC.md/TEST_VECTORS.md).
Deterministic key derivation (CardKey/K0-K4/ID, LE version,
issuer-global K1) is exact. The worker additionally carries a MacWindow
fallback the Go reference lacks. Worker is strictly BETTER than Go on
constant-time comparison.

## Fixed in this audit (PR same day)

> **LIVE VERIFICATION 2026-11-13 (post-deploy of #83 + #85):** a synthetic
> deterministic tap (public issuer key, UID 04dead00c0ffee — the designed
> anonymous path, no funds) against https://boltcardpoc.psbt.me:
> withdrawRequest **200** → amount-only callback **402** (insufficient
> balance, tap consumed) → replay **409 "Tap already claimed"**.
> The first fix (#83) alone still allowed one re-claim after a FAILED
> attempt (live-probe caught it: 402→402); #85 keyed the guard on
> `status='read'` so first-callback-wins holds on both success and failure
> paths. Probe: /tmp/opencode/live-verify-claim.cjs pattern (reproduce with
> the repo's own @ntag424/crypto + aes-js).

| # | Finding | Fix |
|---|---|---|
| 12 | **Amount-only callbacks re-debit per replay**: `claimTap` re-claimed NULL-bolt11 tap rows unconditionally, so one sniffed tap (one counter) could drain a card's balance in repeated debits — contradicting the "double-spend is impossible" posture documented at AGENTS.md:262-269 | Atomic one-shot claim: single-statement `UPDATE … WHERE bolt11 IS NULL AND status NOT IN ('paying','completed')` — exactly one claimant flips pending→paying; SQLite-atomic inside the serialized DO |
| 9 | Non-hex 16-char `c=` answered 500 "Internal error" (uncaught hexToBytes in verifyCmac) — input-class inconsistency vs the 400 the malformed-`p=` path gives | Hex gate at resolveCardIdentity entry, same 400 bucket |

## Owner decisions requested (architecture, not bugs)

Each decision is now (or stays) a single binding flip — the #87
KEY_ENDPOINTS_AUTH pattern: tested, default-OFF flag in code; the owner
flips the wrangler binding when the posture decision is made.

| # | Finding | Why it stands | Opt-in flag (default OFF) |
|---|---|---|---|
| 20 | **Public key-material endpoints**: `/api/v1/pull-payments/:id/boltcards` (no capability check on the id) and `/api/vc/keys?uid=` return K0-K4 / K1+K2 for any UID without proof of possession. UIDs are plaintext in anti-collision (CARD_PRIVACY.md), so anyone who ever read a UID can forge valid p/c pairs offline. Go gates new-card keys behind a one-time code. | Possibly deliberate demo/HIL posture (deterministic keys + anonymous taps); changing it may break boltcard-hce/matrix lanes. Needs an explicit accept-or-gate decision. | `KEY_ENDPOINTS_AUTH=operator` (#87) |
| 10 | Replay rejection disabled by design at step 1 (validateCardTap.ts logs-and-ignores the verdict; machinery is race-free and correct). SPEC.md:39 "must only accept an increasing counter value". | Documented AGENTS posture for the demo; the per-counter claim (now exactly-once for both paths) contains double-spend, but per-tap analytics/notification surfaces still see replays as fresh. | `REPLAY_ENFORCE` (wave 2) — 409 at the three log-and-continue sites (step 1, LNURL-pay callback, operator taps); claim machinery unaffected either way |
| 19 | Distinguishable failure taxonomy (400/403/404/409 + reason text + per-class timing incl. full version-scan for unknown UIDs) vs Go's uniform ERROR/bad-request — CARD_PRIVACY.md "should not be possible … to identify the card any further". | Better operator UX is a legitimate tradeoff; conscious accept recommended. | — (conscious accept; no flag needed) |
| 18 | No host pinning: callback origin reflected from request (`url.origin`); Go rejects `req.Host != HOST_DOMAIN`. | Bounded by Cloudflare account host binding. | `ALLOWED_HOSTS` (wave 2) — comma list; mismatch → 400 on the card/LNURL surface |
| 13 | k1 carries zero entropy (`k1 = c`) and never expires; Go uses 16 random bytes + timeout. | The known boltcard-POS convention (HIL depends on it); security rests on CMAC + claim. Document-only. | `K1_FRESH` (wave 2) — random server-stored challenge (per-card DO), single-use, TTL (Go default 60s, `K1_FRESH_TTL_SECONDS`). **Scope: fakewallet/clnrest cards** — cashu cards are outside this finding; see the division note under the table |
| 4 | Multi-K1 candidate selection uses 0xC7 heuristic without per-candidate CMAC on the tap path (admin path does it properly). | Contained: wrong-K1 false positive fails downstream K2 CMAC (UID-bound). | — (contained; no flag needed) |

> **LIVE VERIFICATION 2026-11-18 (wave-2 flags armed on staging, ops#26):**
> owner consent 2026-11-18 (amperstrand-ops#26); staging vars
> `REPLAY_ENFORCE=1`, `ALLOWED_HOSTS=boltcard-staging.psbt.me`,
> `K1_FRESH=1`, `K1_FRESH_TTL_SECONDS=3` deployed via #100 (08c019d,
> deploy-staging + /status health green), removed at window end by the
> revert riding the record PR. Probes: deterministic anonymous-path taps
> (UID 04dead00c0ffee, public dev-01 issuer key), reproducible via
> `scripts/live-flag-verify.mjs` (the #86 live-verify-claim.cjs lineage,
> reproduced in-repo). All six charter probes matched documented
> behavior — zero divergences:
>
> | Probe | Documented | Observed on staging (07:45:15–07:45:23Z) |
> |---|---|---|
> | Step-1 replay (audit #10) | 409 | fresh ctr → 200; same tap → **409 "Counter replay detected — tap rejected (REPLAY_ENFORCE)"** |
> | k1 entropy (audit #13) | 16 random bytes, ≠ c | k1=`c3355b64…` (32-hex) vs c=`125f90ec4ead1086` (16-hex) |
> | Fresh-k1 round-trip pays | 200 OK | topup 100000 → step-1 → immediate callback → **200 "Payment processed", balance 99000**, 335 ms < 3 s TTL |
> | Consumed-k1 replay | refused | **400 "Unknown or already used k1"** |
> | TTL expiry | refused | waited 6 s > 3 s TTL → **400 "k1 challenge expired"** |
> | Host mismatch (audit #18) | 400 | `https://boltcard-staging.psbt.me:8443/?p&c` → **400 "Host not allowed"** (url.host `host:port` ∉ list); pinned surface covers `/boltcards/api/v1/lnurl/cb*`; `/status:8443` → 200 (pinning scoped to the card/LNURL surface, as documented) |
>
> Production (boltcardpoc.psbt.me, all flags OFF) re-probed unchanged
> same window: fresh tap 200 **k1===c**, same-tap replay **200**
> (idempotent), port-variant `:8443` served 200 with the callback
> reflecting the non-canonical origin — the open posture #18 describes.
> Host-matrix notes (both windows, curl wire-level): a foreign
> `Host: evil.example` is rejected **403 at the Cloudflare edge** (no
> route — audit #18's "bounded by the account host binding" observed
> live; the middleware is defense-in-depth for hosts the edge would
> still route, e.g. the port variant); a sibling-zone `Host:` override
> is routed by the edge to that host's worker (observed: staging-SNI +
> prod-Host served by production, callback reflecting the prod host).

> **Division of responsibility for k1 freshness (amperstrand-ops#75, 2026-12-10).**
> Row #13 describes the fakewallet/clnrest flow only. A cashu card never
> had the finding: `routeByPaymentMethod` (`handlers/lnurlwHandler.ts`)
> returns `handleProxy(...)` on the proxy and cashu branches before it
> reaches the `K1_FRESH` code, so boltcard issues no k1 for a cashu card
> and never verifies one — lnforward's `withdrawRequest` passes through
> and the wallet calls lnforward's callback directly. lnforward is
> **already fresh-by-default**: a fresh random 32-hex k1 per request since
> its first boltcard commit (`d521ff0`, 2026-06-07), D1-backed and
> single-use since `7f3052f` (2026-06-08, migration 0010). **No `K1_FRESH`
> flag is needed on lnforward** — it never had a legacy static-k1 mode for
> a flag to preserve. Decision on a consumed k1 presented again: lnforward
> keeps its idempotent 200 `{"status":"OK"}` (no second melt); the 400
> refusal above is unchanged here. A deliberate divergence, recorded in
> the "Withdraw k1 nonce" section of lnforward's AGENTS.md. Sources: the
> amperstrand-ops#69 decision memo; lnforward side in lnforward#29.

## Confirmed clean

- No card-controlled URL injection: p/c are hex-validated query/path values;
  proxy target is operator-configured, HTTPS-enforced, header-filtered,
  `redirect: manual`; lnurlp callback uses `URLSearchParams.set`;
  MacWindow regex-escapes the c value.
- Replay storage: per-UID Durable Object, atomic conditional INSERT/UPDATE,
  no TTL/eviction forgetting counters; operator `/reset` is the only clear.
- LNURL-withdraw response shape per LUD-03 (pinLimit optional, absent).
- Version handling: downward 10-version scan + guaranteed v1 retry +
  persisted detection matches DETERMINISTIC.md re-setup semantics.
