# Modernization ADRs — 2026-12-15/16 campaign

Every adoption, deferral and rejection from the modernization campaign, recorded
against the twelve evaluation points the campaign brief requires. Status words:
**adopt** (landed on `main`: the campaign's branch `campaign/modernization-2026-12` was never
pushed; the coordinator reviewed, corrected and ported its work as pull requests #223, #224 and
#225, with the follow-ups #226, #228 and #229), **defer** (with a named trigger), **reject**.
Generated code is never counted as handwritten code.
The decision log with one-line entries is `DECISIONS.md` (M-001..M-011); this
file is the full reasoning. The disposition of the campaign's remaining items
as of 2026-12-30 is in `evidence/modernization/HANDOVER-DISPOSITION-2026-12-30.md`.

---

## ADR-M1 — Wrangler `createTestHarness()` for the browser-tier executor

**Adopt** (M-001). Companion rejections: MSW (ADR-M2).

1. **Existing problem.** ECO-03 (Cashu settles), ECO-04 (Lightning pays once) and
   ECO-05 (one verdict on every executor) could not run in the browser tier
   (`E2E-MATRIX.md` point 3): the tier's Worker was a detached `wrangler dev`
   child process, and nothing on the page's side could answer that process's
   outbound settlement calls.
2. **Existing implementation and burden.** ~1,390 lines of custom process
   management (`scripts/dev/worker.mjs`, `e2e-local.mjs`, `lib.mjs`): state
   files, health polls, signal forwarding, orphan cleanup. Correct and reviewed,
   but it cannot intercept the child's outbound traffic by construction.
3. **Candidate alternatives.** (a) wrangler `createTestHarness()` (first-party,
   ships with the installed wrangler 4.172.1); (b) `@cloudflare/test-server`
   `createTestServer()` (the `cf` CLI path — for new projects); (c) MSW; (d) a
   bespoke HTTP mock proxy.
4. **Runtime and toolchain compatibility.** Verified by a probe, not by reading:
   `scripts/dev/harness-outbound-probe.mjs` starts a three-line Worker on the installed
   wrangler (4.172.1, and 4.173.1 after the merge of `main`), replaces the Node process's
   `globalThis.fetch`, and observes the Worker's outbound call answered by it; a `fetch`
   replaced while the Worker runs is what the next call meets. The unit tier runs the probe on
   every pull request (`tests/dev/ecosystemBrowser.test.ts`), so a wrangler upgrade that changes
   the wiring fails there. Node 24, pnpm 11: fine.
5. **Dependency and licensing.** Zero new packages (wrangler was already a
   devDependency; MIT).
6. **Security.** Three layers, each held by something that can fail:
   - the harness binds 127.0.0.1 with an ephemeral port and throwaway storage, and the
     target passes the repo's fail-closed resolver (D-040 preserved; D-003's purpose kept —
     loopback only, no default target, no collision with another session's Worker — though not
     its letter, since the harness API has no port option and D-003 names the 8890–8898 pool;
     recorded in M-001 for the owner);
   - the journey's stub layer is the test process's `fetch` from before the Worker exists
     until after the harness is closed: it answers the two stub hosts and records and refuses
     every other host before a packet leaves the process. The spec asserts the positive half
     (both stand-ins served the Worker) and the negative half (the record of refused hosts is
     empty, after teardown too), and the page is held to the harness's origin. A refusal is not
     a network failure as the Worker sees it: inside the harness it arrives as a 500 response
     carrying the error's text (observed by the probe), which is why the run holds to the stub
     layer's record and not to the Worker's behaviour;
   - the runner's own harness (it exists for the suite's operator login, which makes no
     outbound call) sits under a fetch that refuses and records every call; a recorded call
     fails the run. The runner owns the signals once the harness listens, so a signal stops
     Playwright and closes the harness (seen by hand on 2026-12-17: exit 143 and 130, no
     process left behind).
   In CI the workflow runs the executor inside a network namespace with no network, and fails a
   preflight step on a runner that cannot provide one; the same run passed under `unshare -rn`
   on 2026-12-17. The namespace comes two ways, tried in turn: an unprivileged user namespace
   (what the campaign host allows), then root's own network namespace through the runner's
   passwordless sudo. The first dispatch on the GitHub runner (2026-12-17, `ubuntu-26.04`)
   had the first way only and stopped at the preflight, as designed, without running the
   executor: that runner creates the user namespace but refuses the uid map (`unshare: write
   failed /proc/self/uid_map: Operation not permitted`). The second way passed the same
   executor on the campaign host as root, without a user namespace (same digest, exit 0).
   The next dispatch on the GitHub runner (run 50146605192) passed the preflight — the
   runner refused the first way and accepted root's own namespace — and then failed in
   the executor step for a reason of its own: that image's sudo ignores `--preserve-env`,
   so the step ran with `HOME=/root` and Playwright found no browser there. The
   invoking user's home is now passed into the namespace explicitly. That run also
   shows the guard holding: Miniflare's startup fetch of a `Request.cf` placeholder
   was refused (`getaddrinfo EAI_AGAIN workers.cloudflare.com`) and fell back to its
   default. The run of record followed (run 50148449519, on `main` at `44daacd`,
   2026-12-17): the preflight chose root's own namespace, the three journey legs
   passed, the verdict carried the golden digest, and the executor judged the run
   `total=1 passed=1 failed=0 skipped=0 flaky=0`. The same refused startup fetch
   is in that log too.
7. **Handwritten code size.** +1 spec (182 lines) + 1 runner (230) + 1 probe (150) + their
   unit tests (186) + a manual workflow, reusing the existing journey harness
   (`makeStubbedBackends`, `browserHttpPort`, `modelCardFor`) unchanged. Nothing removed yet —
   retiring the custom Worker management is the A2 follow-up.
8. **Test coverage and quality.** The browser executor prints the digest-identical golden
   verdict as the node and pipeline tiers (`sha256:6bce3757…`), the strongest cross-executor
   check the repo has. A run is green only on its JSON report, checked against the
   `ecosystem-browser` allow-list tier (one test passed, none skipped, none flaky;
   `--fail-on-flaky-tests` too): Playwright exits 0 for a skipped test, so its exit code is
   not the verdict. The spec skips itself without `ECOSYSTEM_BROWSER=1`, a declared skip of the
   standard browser suite; the probe's `--self-test` shows the probe fails with the guard
   removed.
9. **Migration complexity.** Low. One import attribute on `ecosystem.json`
   (native ESM requirement), `tsconfig module` es2022→esnext (TS2823), a
   testMatch entry, an npm script (`test:e2e:ecosystem`). Both harnesses are created with
   `root`, so the Worker's config resolves from the repository whatever the working directory.
10. **Infrastructure actually retired.** None yet (by design); the path to
    retiring `scripts/dev/worker.mjs`'s e2e role is now open.
11. **Rollback plan.** Delete the spec, the runner, the probe and their tests, the workflow,
    the npm script, the two allow-list entries (the spec's declared skip and the
    `ecosystem-browser` tier) and the testMatch entry; revert the two tsconfig lines. No
    production code touched.
12. **Recommendation.** Adopt. On branch `w7/ext-b-ecosystem-browser-executor` (pull request
    225), reviewed independently, then corrected on that review's findings and extended as
    items 4, 6, 7 and 8 describe.

## ADR-M2 — Mock Service Worker (MSW)

**Reject** (M-002).

1. **Existing problem.** Outbound mocking for the browser tier — solved by
   ADR-M1 through the platform's own hook.
2. **Existing implementation.** `tests/journeys/ecosystem.ts
   makeStubbedBackends()`: the adapter fakes (`tests/adapters/fakes`) answer
   two hosts, record every `RecordedRequest`, and refuse all other hosts.
3. **Candidates.** `msw/node` + `@msw/cloudflare` (the documented Cloudflare
   pattern) vs the existing stub layer over the platform hook.
4. **Compatibility.** Fine (msw 3.x, MIT) — not a blocker.
5. **Dependencies/licensing.** +2 packages and a handler DSL.
6. **Security.** Equivalent isolation possible (`onUnhandledRequest: "error"`).
7. **Code size.** Would rewrite the stub layer as MSW handlers (net negative
   LOC, positive concepts) to gain nothing measured.
8. **Coverage.** The stub layer already provides the shared fixtures across all
   three tiers and the exact request recording the verdict checks assert on.
9. **Migration complexity.** Medium, touching every tier's harness.
10. **Retired infrastructure.** None — it duplicates what exists.
11. **Rollback.** N/A (not adopted).
12. **Recommendation.** Reject; revisit only if outbound mocking needs to run
    where the platform hook does not reach (e.g. Playwright workers outside
    the harness process).

## ADR-M3 — `@cloudflare/vitest-plugin` (from deprecated pool)

**Adopt** (M-003; campaign unit A3).

1. **Problem.** `@cloudflare/vitest-pool-workers@0.23.0` is deprecated; it
   carried a transitive `zod@4.4.3` high advisory (GHSA-mrhx-c7xc-m3w5).
2. **Existing burden.** None beyond the deprecation and the advisory.
3. **Candidates.** `@cloudflare/vitest-plugin` (successor; peer `vitest ^4.1.0`
   — the repo pins 4.1.12).
4. **Compatibility.** Verified: configs already used the `cloudflareTest`
   plugin shape; tests already import `cloudflare:workers`/`cloudflare:test`.
   The only real delta was the fault suite's esbuild resolution (the pool
   bundled it; the plugin hoists differently) — fixed with a plugin path plus
   pnpm-store fallback.
5. **Dependencies.** Dev-only swap; MIT.
6. **Security.** Removes the `zod` advisory from `pnpm audit` (verified). The
   remaining `ws` advisory is the pre-existing dev-only one (issue #50).
7. **Code size.** −405/+103 lines net (mostly the lockfile); 3 config imports,
   1 types reference, the esbuild resolver block.
8. **Coverage.** All workerd tiers re-verified green on the plugin: DO 310,
   integration 212+1, fault 63 (both project tiers).
9. **Migration complexity.** Low (half a day of the window in the first run,
   minutes on the rebase).
10. **Retired infrastructure.** The deprecated pool package and its advisory.
11. **Rollback.** Revert the commit; the old package is still on npm.
12. **Recommendation.** Adopt (landed).

## ADR-M4 — Executable architecture rules (dependency-cruiser)

**Adopt** (M-004; P2).

1. **Problem.** The layering rules existed only in prose (AGENTS.md,
    ARCHITECTURE.md); nothing mechanically prevented a PR from breaking them.
2. **Existing burden.** Manual review attention per PR.
3. **Candidates.** dependency-cruiser 16 (rules + graph), Knip 6 (dead
   exports/deps), typescript-eslint 8 (unsafe async), ESLint `no-restricted-imports`.
4. **Compatibility.** dependency-cruiser needs TS-aware resolution configured
   (`tsConfig`, `extensions`, workerd condition names) for the repo's
   `.js`-extension TS imports — configured and verified (159 modules, 699
   dependencies). typescript-eslint does NOT support TypeScript 7.0.2 (the
   repo's compiler) — its scan runs through a TS6-API sidecar, advisory only.
   Knip 6 needs `KNIP_DISABLE_RAW_TRANSFER=1` on some hosts.
5. **Dependencies.** Dev-only; MIT.
6. **Security.** None affected.
7. **Code size.** +1 rules file (74 lines) + baseline script (90 lines) + 2
   npm scripts.
8. **Coverage.** Six rules, all passing on trunk, **mutation-tested**: an
   injected upward import (`utils/envFlags.ts → handlers/statusHandler.ts`)
   is caught and reported; after restore the cruise is clean again.
9. **Migration complexity.** Zero for compliant code; the rules encode what
   the graph already satisfies.
10. **Retired infrastructure.** None; it PREVENTS retirement of the clean
    graph.
11. **Rollback.** Remove `lint:arch` from the lint chain.
12. **Recommendation.** Adopt (landed, wired into `npm run lint`, so every PR
    gate and the deploy gate run it).

## ADR-M5 — Dead-code retirement (knip + grep cross-check)

**Adopt** (M-005).

1. **Problem.** Dead exports and imports accumulate noise for future agents
   (the campaign's stated objective is a smaller, easier-to-understand app).
2. **Existing burden.** Reader confusion; `no-unused-vars` findings.
3. **Candidates.** Knip's list, manually verified.
4. **Compatibility.** Each candidate was grep-verified as having zero
   non-export usages anywhere including tests, on the CURRENT upstream tip
   (which had moved since the first run — `refundHandler`'s `logger` gained a
   real use and was correctly kept).
5. **Dependencies.** `tailwindcss` devDependency removed — the
   `@tailwindcss/cli` bundles its own copy (`npm view` verified) and nothing
   imports it directly.
6. **Security.** Neutral or slightly positive (less shipped surface).
7. **Code size.** −3 exports (`doRequiredPost`, `cardTapWithAmountSchema`,
   `isDeployInfoInitialized`), −7 dead imports, −1 devDependency, 1 prefer-const
   fix (with the length check kept before the slice read).
8. **Coverage.** typecheck, bolt11 (71), crypto-fuzz (344), vectors (49),
   buildProvenance/schemas/staticScriptAddressing/card (56) all green after.
9. **Migration complexity.** Low; behavior-preserving by construction
   (zero usages).
10. **Retired infrastructure.** The dead code itself.
11. **Rollback.** Revert the commit.
12. **Recommendation.** Adopt (landed).

## ADR-M6 — Workers Static Assets for the build pipeline

**Defer** (M-006; P3). Revisit trigger: Wrangler ships binding-path immutable
caching keyed on the query string, or the asset count grows past what the
codegen comfortably serves.

1. **Problem.** 38 JS assets inlined as TS string constants (9.8K generated
   lines in `static/js/exports.ts`) + `sync-js-exports.mjs` codegen (136
   lines) — generated-but-reviewed surface.
2. **Existing burden.** The sync script must run (`deploy` already chains it);
   the mirror under `public/` once drifted and caused security finding E2b F3.
3. **Candidates.** (a) keep as is; (b) `[assets]` + `run_worker_first`;
   (c) `[assets]` with Worker-mediated `env.ASSETS.fetch` delegation;
   (d) Vite + native assets (rules out: a second build system for 38 plain
   ESM scripts with no framework).
4. **Compatibility.** Measured on the installed wrangler in an isolated
   worktree (removed after measurement — no dual pipelines).
5. **Dependencies.** None (platform feature).
6. **Security.** The native layer's ETag for pos.js is `c601e28bd8bd` —
   the first-12-hex SHA-256, IDENTICAL to the Worker registry's hash: the two
   systems agree byte-for-byte. Security headers pass through when the Worker
   serves.
7. **Code size.** Would retire the codegen (~136 lines + the generated file)
   but require re-adding a `public/` tree.
8. **Coverage.** The spike measured, but the decisive fact is a POLICY gap:
   `env.ASSETS.fetch` answers `max-age=0, must-revalidate` with a 32-hex ETag —
   the binding path cannot express D-042's versioned-address immutable policy
   (`?v=<hash>` → `immutable, max-age=31536000`), which lives in the Worker's
   `cacheControlFor()`.
9. **Migration complexity.** Medium; touches every page's asset addressing and
   the CSP/immutable review surface.
10. **Retired infrastructure.** The sync script and exports.ts — only if the
    policy is reproduced first.
11. **Rollback.** N/A (spike removed; nothing landed).
12. **Recommendation.** Defer (decision recorded; spike evidence in the
    campaign report).

## ADR-M7 — Native Durable Object RPC

**Adopt the read-only seam; defer every migration** (M-007; P4).

1. **Problem.** Every card operation pays HTTP serialization: stub → fetch →
   URL dispatch → JSON parse (~40 lines of transport per route, ~20 routes).
2. **Existing burden.** The facade (`card/doFacade.ts`) is careful (optional/
   strict read split) but hand-rolled; the DO's `fetch` is a long if-chain.
3. **Candidates.** Typed RPC methods on the DO (platform-native, no deps).
4. **Compatibility.** The DO class already extends `DurableObject<Env>`. The
   method is listed in `CardReplayRpc` (`durableObjects/cardReplay/routes.ts`),
   which the class implements, and `card/cardStore.ts` types its stub from the
   class (`Pick<DurableObjectStub<CardReplayStore>, "fetch" | "getBalanceRpc">`),
   so a method renamed on one side fails the typecheck on the other. The
   in-memory mock (`tests/replayNamespace.ts`) answers the same method from its
   own state. There is no fallback from the RPC read to the HTTP route.
5. **Dependencies.** None.
6. **Security.** Read semantics are the crux: absent card → `null`;
   infrastructure failure → throws (5xx), never a balance. The HTTP route can
   say neither (it answers `200 {balance: 0}` for a card with no row, and the
   facade's optional read answers `{balance: 0}` when the Durable Object cannot
   be reached), which is why `httpCardStore` is the facade read as deployed and
   is not a `CardStore` (it answers `{balance: 0}` for an absent card, an absent
   binding and an error answer, and rejects only when the call throws), and why
   nothing falls back to it. A stub without the
   method makes the read throw: during a deploy a Worker version that lacks the
   method fails closed (recorded in M-007). No production caller uses either
   store yet.
7. **Code size.** +1 seam file (~95 lines incl. comments), 2 types in the route
   contract, 1 RPC method of 3 lines that shares `readBalanceRow` with the HTTP
   route, and 3 test files (9 tests on the mock, 2 on the real object, 3 through
   the whole Worker). Nothing retired: no caller moved.
8. **Coverage.** On the real object and through the whole Worker: 500 after a
   credit and 300 after a debit agree between the two reads; an absent card is
   `null` against `{balance: 0}`; a missing binding throws. On the mock
   additionally: a stub without the method throws, a rejected call propagates,
   an absent binding and an error answer both read `{balance: 0}` while a thrown
   call rejects, and a UID resolves to one object
   whatever its case. The three numbers are literals on all three objects.
9. **Migration complexity.** Per-op, low; wholesale, high (the facade is
   load-bearing test surface — mockConformanceCases runs identical steps over
   the same HTTP routes; journeys' `cardObject` port speaks HTTP).
10. **Retired infrastructure.** None: no caller moved.
11. **Rollback.** Nothing runs on it in the deployed Worker. Deleting
    `card/cardStore.ts`, `getBalanceRpc`, the `CardReplayRpc` type and the three
    test files removes the seam whole (`readBalanceRow` may stay: the HTTP
    route's `getCurrentBalance` reads through it). There is no fallback whose
    removal could change a caller's answer.
12. **Recommendation.** The read-only seam is adopted as a seam and left unused.
    Moving a production caller onto it is a separate decision, to be taken after
    the ledger model has run against the RPC surface; writes only after that.

## ADR-M8 — Explicit workflow state machines (reducer vs XState vs flags)

**Defer both; reducer-first on one page** (M-008; P5).

1. **Problem.** NFC pages use flags+callbacks; stale-response handling is
   actively managed per-fix (recent commits added regression tests per
   behavior).
2. **Existing burden.** Implicit state machines spread across callbacks; each
   fix must rediscover the transitions.
3. **Candidates.** Pure typed reducer (no deps, fast-checkable with
   `fc.commands`); XState v5 (graph-based tests, ~50 KB runtime).
4. **Compatibility.** Both fine; XState adds a bundle dependency to pages
   served under a strict CSP with zero-dependency browser code.
5. **Dependencies.** Reducer: none. XState: +1 runtime package.
6. **Security.** Neutral; the invariant to encode — client cancellation must
   never cancel a committed financial operation — is enforced server-side
   (D-020/D-021 idempotency) regardless.
7. **Code size.** Reducer on `/operator/pos` only: a few hundred lines with
   tests. XState: rewrite of the interaction glue across 38 scripts.
8. **Coverage.** The campaign's P1 deliverable (the browser executor) is the
   prerequisite evidence base; a bounded reducer spike is next, not a
   same-window rewrite.
9. **Migration complexity.** Reducer: low, one page. XState: high.
10. **Retired infrastructure.** None either way, initially.
11. **Rollback.** Per-page revert.
12. **Recommendation.** Defer; start with a reducer on `/operator/pos`; adopt
    XState only if the reducer demonstrably fails to keep the invariants.

## ADR-M9 — Financial architecture services (outbox / Queues / Workflows / alarms)

**Reject for now** (M-009; P6).

1. **Problem.** None measured: the authoritative ledger is the DO's SQLite,
   written synchronously (read-check-write with no await between).
2. **Existing burden.** The audit log and shift summary are KV side-writes
   after the ledger answers — not atomic with it, but append-only,
   idempotent (D-039 key scheme), derived-on-read (D-023), and fault-tested
   (`tests/fault/`, LEDGER_STRICT=1).
3. **Candidates.** Transactional outbox, Queues, Workflows, DO alarms.
4. **Compatibility.** All available on the platform; none required by a
   requirement.
5. **Dependencies.** Each adds a service to reason about (and, for Queues,
   at-least-once redelivery semantics a system must then handle).
6. **Security.** Neutral.
7. **Code size.** Net positive (new infra) for zero measured defect.
8. **Coverage.** The fault suite already injects the failures these services
   would address (duplicate delivery, crash between ledger and KV, ambiguous
   retry) and the outcomes are owner-documented.
9. **Migration complexity.** High (financial migration rules).
10. **Retired infrastructure.** None.
11. **Rollback.** N/A (not adopted).
12. **Recommendation.** Reject — revisit only with a requirement a synchronous
    ledger cannot meet (e.g. scheduled settlement sweeps).

## ADR-M10 — Protocol/security libraries (jose, BOLT11 libs, logging, rate limiting)

**Mixed: defer jose with a trigger; keep the rest** (M-010; P7).

- **jose** — defer. The VC module (~400 lines) is vector-tested and part of the
  audited surface; replacing it mid-campaign changes the crypto-surface review
  posture for no measured defect. Trigger: a third proof format or external
  JWK-set verification, at which point migrate and differential-test old vs
  new on the published vectors (D-010/D-018 apply).
- **BOLT11 libraries** — keep as differential oracles, which is already the
  practice: the decoder is checked against three outside decoders and
  NXP/published vectors (B1/B2/B2b). No replacement.
- **Browser/backend invoice handling** — already consolidated on
  `utils/bolt11.ts`; no action.
- **Vendored crypto (aes-js)** — stays: owner rule (no `node:crypto`-dependent
  libs; CSP `script-src 'self'`; vendored same-origin).
- **Request-scoped logging / AsyncLocalStorage** — measured unnecessary: the
  Worker is stateless per request and the logger carries explicit context
  objects.
- **Native Cloudflare rate limiting** — deferred with the pre-real-funds
  checklist; the KV limiter is optional and degrades gracefully today.

## ADR-M11 — Secondary frameworks (Hono, Lit, Drizzle, StrykerJS, JSX templates)

**Reject all adoptions; one deferral** (M-010; P8).

| Candidate | Verdict | One-line reason (details in the campaign report) |
|---|---|---|
| Hono vs itty-router | reject | routing is not a maintenance burden; auth/CSRF/host-pinning semantics are reviewed as hand-rolled middleware |
| Hono HTML/JSX vs tagged templates | reject | the auto-escaping templates ARE the audited XSS surface (zero-innerHTML policy); JSX rewrites 45+ files for no security gain |
| Lit vs DOM scripts | reject | plain ESM scripts are CSP-strict and zero-dependency by design |
| Drizzle durable-sqlite vs versioned raw SQL | reject | hand-reviewable migrations + documented `jsg.Error` escape family (ops#37/65/71) that a query builder would mask |
| StrykerJS mutation testing | defer (E6) | Node-tier only; the repo already has defect-injection discipline; bounded first run on `utils/bolt11.ts` + `utils/cardAuth.ts` when the window allows |

---

## Reproduction

```bash
# The campaign's branch was never pushed; its adopted work is on `main` (#223, #224, #225).
git checkout main
pnpm install --frozen-lockfile && node scripts/build_keys.js
pnpm run typecheck && pnpm run lint   # lint includes lint:arch
pnpm test && pnpm run test:do && pnpm run test:integration
npx vitest run --config tests/fault/vitest.fault.config.js
node scripts/dev/ecosystem-browser.mjs   # ECO-03/04/05 browser executor
npm run arch:baseline                    # regenerate the dependency baseline
```
