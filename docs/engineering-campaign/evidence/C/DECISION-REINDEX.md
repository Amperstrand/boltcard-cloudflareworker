# Design Decision: Unindexed Cards After a KV Outage (DIV-2)

- **Status:** Accepted divergence (recorded in unit C3b; no new mechanism implemented)
- **Related scenario:** `F-KV-08` (seed 3008) in `tests/fault/kv-faults.fault.ts`
- **Related matrix entry:** `docs/engineering-campaign/evidence/C/FAULT-MATRIX.md#div-2`

## Context

Every card's authoritative state, replay counter, configuration, balance, and
transaction ledger live in its per-card Durable Object (`CardReplayDO`, keyed
by `idFromName(uidHex)`). To support listing cards on `/operator/cards` without
scanning Durable Objects, `card/doFacade.ts:68-70` mirrors lifecycle
transitions into the `UID_CONFIG` KV namespace under `card_idx:<uid>` via
`indexCard()` (`utils/cardIndex.ts:33-53`), with a 90-day TTL
(`CARD_INDEX_TTL` in `utils/constants.ts:11`).

By design, `indexCard()` catches and logs KV errors instead of failing the
lifecycle transition (`F-KV-01` verifies that a complete KV outage never blocks
top-up, POS charge, void, LNURL callback or termination; `F-KV-08` shows that
provisioning, activation and top-up also succeed during an outage).

This produces **DIV-2** (`F-KV-08`):

1. A card is provisioned, activated, and funded while `UID_CONFIG` KV is
   unavailable. All Durable Object writes succeed (`state = "active"`,
   `balance = 1000`), while every `indexCard()` write is swallowed.
2. KV recovers.
3. The operator runs `POST /operator/cards/repair`
   (`handlers/cardAuditHandler.ts:36-48` -> `repairCardIndex()` in
   `utils/cardIndex.ts:76-136`).
4. `repairCardIndex()` only enumerates keys that already exist under
   `card_idx:` in KV. Because Cloudflare Workers provides no API to enumerate
   existing Durable Object instances, the card is never discovered by repair
   and stays absent from `/operator/cards` until a future state transition
   writes its `card_idx:<uid>` key.
5. By construction the same blind spot occurs if an inactive card's
   `card_idx:<uid>` key expires after `CARD_INDEX_TTL` (90 days) without a
   state transition. This case is not covered by a scenario (code reading
   only).

The impact is **non-financial**: the card's DO state, balance, replay
protection, taps, POS charges, and direct UID-addressed operations all continue
to work normally (`F-KV-08` verifies a follow-up POS charge succeeds with 200
while the card is still missing from the KV index).

## Options Considered

### Option A: Pending-index outbox DO consulted by `/operator/cards/repair`

When `indexCard()` fails to write to `UID_CONFIG`, enqueue `{ uid, metadata,
failedAt }` into a dedicated singleton Durable Object (for example
`CardIndexOutboxDO`, `idFromName("pending-index")`). During
`POST /operator/cards/repair`, read pending UIDs from the outbox DO, fetch
authoritative state from each card's `CardReplayDO`, write `card_idx:<uid>` to
KV, and remove successfully flushed entries from the outbox.

(Note: storing a dirty flag *only* inside each card's own `CardReplayDO` does
not solve discovery, because `repairCardIndex()` still cannot enumerate which
per-card DOs have their dirty flag set.)

- **DO cost:**
  - Requires a new Durable Object class and Wrangler SQLite migration
    (`new_sqlite_classes`).
  - Zero extra DO RPCs on the healthy path.
  - During a KV outage, every failed `indexCard()` triggers 1 additional DO RPC
    into a single global outbox DO (potential hot-spot during sustained KV
    outages).
  - During `/operator/cards/repair`, 1 DO read + 1 DO delete batch, plus 1
    per-card `CardReplayDO` `/card-state` read per queued UID.
- **KV cost:**
  - Zero extra KV ops on the healthy path.
  - 1 KV `put` per recovered card during repair (same as normal indexing).
- **Trade-offs:**
  - Recovers cards missed during a KV outage once repair runs.
  - Does **not** recover cards whose `card_idx:<uid>` expired after 90 days
    (`CARD_INDEX_TTL`) unless every card is also tracked permanently, which
    collapses into Option B.
  - Adds a new stateful class, migration, and cross-DO coordination path solely
    for an eventually-consistent UI listing.

### Option B: Replace the KV card index with a durable registry (Registry DO or D1)

Store the card registry in durable SQLite storage — either a sharded/singleton
`CardRegistryDO` or a Cloudflare D1 database — updated on all 6 lifecycle
transitions and queried directly by `/operator/cards/data`.

- **DO cost:**
  - If Registry DO: new DO class + migration, +1 DO write RPC on every card
    lifecycle transition (all 6 transitions in `card/lifecycle.ts`), and +1 DO
    read RPC per `/operator/cards/data` page load. Unsharded, a single DO
    serialises all fleet transitions and listings.
  - If D1: no extra DO RPCs, but requires a new D1 binding, SQL migrations,
    and one-time backfill of existing cards.
  - Preserving `F-KV-01` (card operations must not fail when the registry is
    unreachable) requires best-effort writes, which reintroduces an equivalent
    out-of-sync window if the registry itself errors; making registry writes
    synchronous couples per-card availability to a global singleton.
- **KV cost:**
  - Eliminates all `card_idx:*` KV `put`, `list`, and `get` operations (saves
    1 KV `put` per lifecycle transition and `1 list + N get` calls per
    `/operator/cards/data` or `/operator/cards/repair` request).
  - Eliminates the 90-day TTL expiry blind spot.
- **Trade-offs:**
  - True durable enumeration and cleaner query semantics (filtering, pagination,
    sorting without `list` + `N` KV `get` fan-out).
  - Disproportionate scope and operational surface for the current single-tenant
    Worker where `/operator/cards` is an operator convenience view.

### Option C: Accept the gap with monitoring and operational recovery (Recommended)

Keep `CardReplayDO` as the sole financial and lifecycle source of truth and
`UID_CONFIG` KV (`card_idx:*`) as a best-effort secondary index. Do not add a
new Durable Object class, outbox, or D1 binding.

- **DO cost:** Zero. No new DO class, no migrations, no singleton hot-spot, no
  extra RPCs on any path.
- **KV cost:** Zero additional ops beyond today's 1 `put` per transition and
  `list + N get` on audit/repair.
- **Monitoring & operational notes:**
  - `indexCard()` (`utils/cardIndex.ts:51`) logs a structured warning
    `Failed to index card` with `{ uidHex, error }` on every dropped index
    write. **This warning is not retained.** The Worker ships with Workers Logs
    observability disabled (`[observability] enabled = false` in
    `wrangler.toml`; AGENTS.md, "Observability"), so the warning is visible
    only in a live tail session or during temporary, policy-compliant sampling.
    After an outage that was not instrumented the set of affected UIDs cannot
    be recovered from telemetry; it has to come from the operator's own
    provisioning records (pull-payment API responses).
  - Affected cards remain fully functional and directly addressable by UID via
    `/login` (UID-only lookup) and `/operator/cards/batch`; any subsequent
    lifecycle transition (`deliverKeys`, `activateCard`, `requestWipe`,
    `terminateCard`, `discoverCard`) recreates `card_idx:<uid>` automatically.
  - If an operator later needs manual backfill without a new storage tier, a
    small future enhancement — accepting an optional `uids: string[]` body on
    `POST /operator/cards/repair` (or lazy re-indexing on card tap when a KV
    check misses) — can seed specific known UIDs into KV with no new DO or D1.

## Recommendation

**Adopt Option C (accept the divergence).**

1. **No financial risk:** the DO, not the KV index, decides every money
   outcome. `F-KV-04` shows a stale `card_idx:<uid>` entry (balance 99999)
   never overrides DO truth: an over-balance POS charge is refused with 402 and
   an LNURL callback debits exactly once (its replay gets 409). `F-KV-08` shows
   a card with no index entry at all still completes a POS charge. `F-KV-01`
   shows every financial operation and termination succeed while KV is down.
2. **Proportionality:** Because Cloudflare Durable Objects are non-enumerable,
   closing DIV-2 at the storage layer requires introducing a new global durable
   index (Option A or B) with migrations and a new failure/contention domain.
   That complexity is not justified while KV is only an operator listing cache.
3. **Revisit trigger:** Move to **Option B** (D1 or venue-sharded Registry DO)
   if and when multi-venue/multi-tenant fleet management (`AGENTS.md`, Feature
   Development) or mandatory fleet-wide reconciliation/accounting enumeration is
   scheduled. At that point the durable registry serves a primary product need
   rather than only KV-outage recovery.
