# FINDING-7: Shift summary KV read-modify-write loses concurrent increments

- **Status**: `fixed in 3706639` (red-first regression in `43d100b`)
- **Severity**: Medium — reconciliation dashboard under-reported venue totals under concurrent operator activity (per-card DO ledgers remained exact)

## What Happened (Before)

1. **Direct function test**: 10 concurrent calls to `updateShiftSummary(env, shiftId, "topup", 7)`:
   - **Before (`b8a8b14` / `43d100b`)**: `topupCount` was strictly `< 10` (recorded `{ count: 1, total: 7 }` in `f7-red.log`).
   - **After (`3706639`)**: `{ count: 10, total: 70 }` (exact parity with sequential calls).
2. **HTTP pipeline test**: 2 cards × 5 concurrent top-ups (`5×100 + 5×101 = 1005`) and 15 mixed concurrent HTTP operations across 3 cards:
   - **Before (`43d100b`)**: Reconciliation dashboard dropped increments (`topupCount: 0` out of 6, `chargeCount: 1` out of 6).
   - **After (`3706639`)**: Reconciliation delta matches exact ledger totals (including 100 concurrent mixed operations across 4 cards in `ledgerModel.property.ts`).

## Design Evaluation

| Option | Approach | Pros | Cons | Decision |
|---|---|---|---|---|
| **(a) Append-only per-operation KV records + derived totals** | `updateShiftSummary()` performs a single immutable `kv.put("shift_op:<encodedShiftId>:<ts>-<uuid>", json, { expirationTtl, metadata })` with zero pre-reads and zero index mutations. `getShiftSummary()` / `listShiftSummaries()` paginate `kv.list({ prefix })` using inline KV metadata (0 `kv.get` calls on Cloudflare/Miniflare; value fallback when metadata absent) and aggregate in memory. | Zero RMW races; zero stale-read overwrites; zero duplicate `shifts:index` rows; contained entirely inside `utils/shiftSummary.ts` (no new DO class, no `wrangler.toml` migration, no handler signature change); O(pages) reads (1000 ops per `list()` call). | Eventual KV list visibility at global edge (inherent to Cloudflare KV, acceptable for observational dashboards). | **Selected** — smaller, robust, zero-schema-migration fix. |
| **(b) Dedicated Durable Object aggregate** | Introduce a `ShiftSummaryDO` (or overload `CardReplayDO`) to atomically increment per-shift SQLite rows. | Strongly consistent single-key reads and writes. | Requires a new DO class, `wrangler.toml` binding + SQLite migration, `index.ts` export, test-harness DO plumbing, and still needs a cross-shift index for `listShiftSummaries()`. | Deferred — overkill for non-authoritative reporting. |

## Authoritative Ledger Boundary

KV shift summaries are **observational reporting data only** (consumed by `/operator/reconciliation/data`, `/operator/reports/shift`, and `/operator/health`). They are **never** consulted as source of truth to authorize, debit, credit, or settle any card operation; per-card SQLite Durable Objects remain the sole authoritative ledger.

## Migration Note (Zero-Downtime Rollout)

- Post-upgrade writes go exclusively to `shift_op:<encodedShiftId>:<ts>-<uuid>` and **never** touch legacy `shift:<shiftId>` or `shifts:index`.
- `getShiftSummary()` and `listShiftSummaries()` read both `shift_op:` records and any pre-existing legacy `shift:<shiftId>` / `shifts:index` entries:
  - Shifts spanning the deploy merge their pre-deploy legacy baseline with post-deploy `shift_op:` records without double-counting (strictly disjoint write sets).
  - Pre-existing duplicate `shifts:index` entries (caused by pre-fix stale reads — see `FAULT-FINDING-4.md`) are deduplicated by `shiftId` during aggregation.
- Legacy `shift:<shiftId>` and `shifts:index` keys expire naturally after `SHIFT_SUMMARY_TTL` (90 days) with no manual migration script required.

## Notes on Pre-Existing Test Bugs Exposed by Exact Reconciliation

Once `reconDeltaPossible` stopped permitting under-reporting:
- `tests/ledger/ledgerFindings.ts` had `model.topup.total = 1010` for `5×100 + 5×101 = 1005` (fixed to `1005`).
- `tests/ledger/ledgerModel.property.ts` (`mixedBatch`) captured `reconBefore` *after* the initial `10000` per-card funding top-ups while summing `m.audit` *including* those funding top-ups (fixed by capturing `reconBefore` before funding).

## Evidence

- Before (red at `43d100b`): `/root/handoffs/boltcard-campaign-2026-12/evidence/C/f7-red.log` — `f7-shift-summary-concurrency.test.ts` 3 failed; `LEDGER_STRICT=1 ... -t FINDING-7` failed (`{ count: 1, total: 7 }` vs `{ count: 10, total: 70 }`).
- After (green at `3706639`): `/root/handoffs/boltcard-campaign-2026-12/evidence/C/f7-green.log` — `tests/shiftSummary.test.ts` 25 passed; `tests/integration/f7-shift-summary-concurrency.test.ts` 3 passed; `LEDGER_STRICT=1 ... -t FINDING-7` 1 passed; ledger concurrency batch sanity (10 + 100 concurrent) 2 passed.

## Verification

```bash
npx vitest run tests/shiftSummary.test.ts --maxWorkers=2
npx vitest run --config vitest.integration.config.js tests/integration/f7-shift-summary-concurrency.test.ts --maxWorkers=2
LEDGER_STRICT=1 bash tests/ledger/run-ledger-model.sh -t "FINDING-7"
```


## Read path (follow-up of the independent review, fixed in `403fd0a` except the cost note)

- The record listing stops at 100 pages (about 100,000 records). It used to stop silently. It now logs a warning and
  the reconciliation data answers `truncated: true`, so an operator sees that the totals are incomplete instead of a
  wrong number. The health and report pages keep the plain summary list.
- One key counts once, whatever the pages return.
- The totals are derived from KV, which is eventually consistent: they equal the Durable Object ledgers only once the
  listing has converged. The reconciliation view is a cross-check and never a source of truth for balances.
- Not fixed, to revisit if record volume grows: every call lists all `shift_op:` keys alive in the TTL window before
  the summary list is capped to 200 shifts. Production KV list cost with tens of thousands of records was not
  measured.
