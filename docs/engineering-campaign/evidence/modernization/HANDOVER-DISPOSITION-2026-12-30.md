# Disposition of the review-and-merge handovers — recorded 2026-12-30

The owner handed over three zips produced by external agents and asked for each to be reviewed and
merged. This file records what each zip held, how that was checked, and what became of the work the
newest handover lists as remaining. It is written so that the next session does not repeat the
check: the zips themselves are not in the repository.

## 1. What each zip held

Checked by tree hash against `origin`, not by the text of the handover inside the zip. A zip's
checkout was also checked for work no branch names: uncommitted changes, a stash, dangling objects
(`git fsck --lost-found`) and a reflog beyond clone and checkout. All three were clean.

| Zip | Checkout | Tree hash | Same tree on GitHub | Beside the checkout |
|---|---|---|---|---|
| `boltcard-cloudflareworker-modernization-2026-12-16.zip` | `campaign/modernization-2026-12` @ `b33a7d7`, six commits over `df3b34c` | — | the branch was never pushed; its content is on `main` (§2) | `campaign-deliverables/` (the ADRs, decisions, merge guide and report, since merged in #223) |
| `boltcard-merge-agent-handover-2026-12-19.zip` | `main` @ `4fee339` | `ddab670` | `4fee339` | `agent-handover/HANDOVER.md`, `PROMPT.md` |
| `boltcard-merge-agent-handover-2026-12-24.zip` | `main` @ `155bd6d` | `f24c451` | `main` at `155bd6d` (unchanged since 2026-12-19, checked 2026-12-30 04:00Z) | `agent-handover/HANDOVER.md`, `PROMPT.md` |

So the two handover zips carry no code that is not on `main`: each is a clean clone of `main` at
its date plus two documents. The 2026-12-19 handover was answered by #245 and #247; the 2026-12-24
handover re-checked that answer at `155bd6d` and lists what remains (§3).

## 2. The campaign's six commits against `main`

Method: every path the campaign touched (`git diff --name-status df3b34c b33a7d7`: 12 added,
27 modified) was looked up on `main` @ `155bd6d`; for a modified file, every line the campaign
added was searched for in `main`'s copy.

- Ten of the twelve added files are on `main`. The two that are not: the generated
  `evidence/modernization/dependency-graph.json` (`npm run arch:baseline` writes it; its companion
  `ARCHITECTURE-BASELINE.md` is on `main`) and `scripts/spikes/harness-probe.mjs`, which the
  coordinator moved to `scripts/dev/harness-outbound-probe.mjs` (#223).
- The modified files carry the campaign's lines except where the coordinator corrected or reworded
  them, as the handover says: `durableObjects/CardReplayStore.ts` (the RPC method now shares
  `readBalanceRow` with the HTTP route, the correction of #224), `pnpm-lock.yaml` (regenerated),
  and reworded lines in `AGENTS.md`, `docs/ARCHITECTURE.md`, `DECISIONS.md`, `TEST-MATRIX.md` and
  `package.json` (`lint:arch` extended to `static/js`).
- Not adopted: the campaign's `eslint`, `typescript-eslint` and `knip` development dependencies
  (its commit `17ae960` added them for the dead-code cross-check of M-005; the tools were not kept).
  Recorded here so it is not mistaken for an omission.

Nothing of the campaign is left to merge.

## 3. The 2026-12-24 handover's remaining items, dispositioned

| Item (handover §) | Disposition on 2026-12-30 | Where |
|---|---|---|
| 3.5 stale self-references in `MODERNIZATION-ADRS.md` and the campaign heading in `DECISIONS.md` | **Landed**: both name `main` and the pull requests | this pull request |
| 3.1 A2 — retire the e2e role of `scripts/dev/worker.mjs` | **Not landed.** Its precondition, the D-005 memory measurement, was not taken in this window; nothing was deleted | owed: measure, write the numbers into ADR-M1, then port `scripts/dev/e2e-local.mjs` |
| 3.2 P4 — the remaining read-only operations onto `CardStore` | **Not landed, and not the mechanical port the handover implies.** The seven reads answer a fallback today (`doSafeGet`: absent binding or an error answer gives `EMPTY_ANALYTICS`, `null`, `{ balance: 0 }`; `getCardState` keeps `legacyCardState` / a new card's row on a failed read), while the `CardStore` contract throws for a failure (`card/cardStore.ts`). Moving a production caller is a change of deployed behaviour, one decision per call site, and touches lifecycle state reads | owed: one decision per site (keep the fallback, typed as `FacadeBalanceReader` is, or adopt the strict contract), the RPC methods and their three-tier tests; independent review before merge |
| 3.3 P5 — a typed reducer on `/operator/pos` | **Not landed**; deferred by ADR-M8 as written | owed: one page, `fc.commands` scheduling, the cancellation invariant |
| 3.4 E6 — a bounded StrykerJS run | **Not landed**; deferred by ADR-M11 as written | owed: `utils/bolt11.ts` + `utils/cardAuth.ts`, Node tier only; close the deferral if the toolchain blocks it |
| 3.5 `ci-ecosystem-browser.yml` as a scheduled tier | **Not landed**; gated on the same D-005 measurement (M-001) | owed with A2 |
| 3.5 M-006 Static Assets | Unchanged: deferred until its named Wrangler trigger | ADR-M6 |
| 3a dependabot #248, #249, #250, #251 | **Left for the owner**, as the handover asks. On 2026-12-30: #248 (dev-minor group), #249 (dependency-cruiser 16 → 18) and #251 (`@noble/hashes` 2.5.1) are green and mergeable; #250 (fast-check 4 → 5) fails typecheck and the unit tier | the pull requests |
| 3a issue #241, gap 3 (`.npmrc` `node-linker=hoisted` under pnpm 11) | **Unchanged**: the owner's decision | #241 |

## 4. How to re-verify

```bash
git rev-parse '155bd6d^{tree}'          # f24c451…: the 2026-12-24 zip's checkout
git rev-parse '4fee339^{tree}'          # ddab670…: the 2026-12-19 zip's checkout
git diff --name-status df3b34c b33a7d7  # the campaign's 39 paths; b33a7d7 is in the 2026-12-16 zip
```

## 5. The 2026-12-30 next-session handover, re-verified

The `boltcard-next-session-handover-2026-12-30.zip` was re-verified against this tree on 2026-12-30
by an independent session (amperstrand-ops #652). Every claim of its HANDOVER.md held: main at
d975d8f, the CI runs green including both deploy jobs, the open PR list, the decision numbering at
D-049, and both deployments answering `version=d975d8f`. The zip carries no code, so nothing was
merged from it; the queue of its PROMPT.md stands as written (D-005 first). Its unit baseline's
arithmetic is off by one — the tree answers 3867 passed + 1 skipped (3868 total), not 3866 + 1.

Local gates on one host (node 22.24.0, pnpm 11.29.0, Linux, 8 cores), with CI's `--maxWorkers=2`
and a raised per-test budget: typecheck OK; lint+arch OK (197 modules and 705 dependencies under dependency-cruiser 16, as `d975d8f` carried; 203 and 741 under the 18 that #249 brought); unit
3867 passed + 1 skipped; DO 312; integration 231 + 1 skipped; fault 63; vectors 49; browser e2e
238 passed + 1 flaky, 16 skipped. Two environment notes for the next session:

- On a slower host, the unit tier's process-spawning tests exceed vitest's default 5 s budget, and
  the integration tier's typed-RPC conformance file exceeds its 30 s budget while workerd instances
  run concurrently; both pass deterministically at CI's `--maxWorkers=2` with a raised timeout, or
  with `--no-file-parallelism`. CI's runner budget is unaffected.
- Playwright pins browser revision 1259 (playwright 1.66.0). A host carrying a newer global
  playwright's browsers (1260) must run `npx playwright install chromium` inside the checkout
  before `test:e2e:local` can launch.
