# BASELINE — campaign starting point (main@f6c4cbe)

This is the measured ground truth the campaign diffs against. Every number below was produced by a
command whose log is stored under `evidence/` (see "Evidence" at the end). Nothing here is carried
over from older stamps.

## Starting commit

| Item | Value |
|---|---|
| Repository | `Amperstrand/boltcard-cloudflareworker` |
| Commit | `f6c4cbefb62a56f194cacdb9d4f78d6ebe8f9e9d` (`origin/main`, "Merge pull request #112 … ops70-posture-watch") |
| Fetch / fast-forward | local `main` fast-forwarded 2a02e49 → f6c4cbe on 2026-12-10 (clean, ff-only) |
| Working tree | clean (`dirty=0`) |
| Open issues at start | 14: #3 #14 #15 #16 #33 #34 #35 #36 #37 #50 #52 #64 #65 #69 |
| Open pull requests at start | 3 Dependabot: #113 (dev-minor group), #114 (valibot 1.6.0), #115 (@noble/hashes 2.5.0) |

## Toolchain (measured, not assumed)

| Item | Value | Note |
|---|---|---|
| Node | v22.23.1 | CI pins Node 22 (`actions/setup-node`) |
| Package manager | pnpm 12.23.0, `node-linker=hoisted` | CI pins pnpm 11. **There is no `package-lock.json`**: `npm ci` is not applicable. `AGENTS.md` ("After `npm ci`") and `CONTRIBUTING.md` (Node 18+, npm) are stale. |
| TypeScript | ^7.0.2 (`tsc --noEmit`) | strict, `noUncheckedIndexedAccess` |
| vitest | 4.1.12 | 3 tiers: node / `@cloudflare/vitest-pool-workers` 0.23.0 |
| Wrangler / workerd | wrangler 4.160.0, workerd-linux-64 1.20261110.1 | `miniflare` 4.20260730.0 |
| Playwright | @playwright/test 1.65.0 | chromium headless shell 1254 (installed during the campaign) |
| `@ntag424/crypto` | 1.4.0 = GitHub tarball pinned at commit `436d907…` with sha512 integrity in `pnpm-lock.yaml` | reproducible |
| Host | Linux 7.0.0-43-generic x86_64, 20 cores, 31.9 GB RAM | shared host: 2.5–5.7 GB available, swap full |

## Results at f6c4cbe

Run 1 (vitest tiers) started 2026-12-10T18:02:50Z. Run 2 (Playwright) ran 2026-12-10T22:35:11Z–22:37:36Z
against a campaign-owned local Worker (127.0.0.1:8891, fresh Miniflare persist dir).

| Step | Command | Result | Duration | Evidence file |
|---|---|---|---|---|
| Typecheck | `npm run typecheck` | PASS | 0.7 s | `typecheck.log` |
| Lint | `npm run lint` | **FAIL** — only `lint:build-info`: `BUILD_REVISION` 79c215b ≠ HEAD f6c4cbe (merge commits never carry the stamp) | 0.5 s | `lint.log` |
| Unit | `npm test` | **2296 passed, 0 failed, 0 skipped** (101 files) | 5.5 s | `unit.json`, `test-unit.log` |
| Durable Object | `npm run test:do` | **250 passed, 0 failed, 0 skipped** (2 files) | 21.5 s | `do.json`, `test-do.log` |
| Integration | `npm run test:integration` | **91 passed, 0 failed, 0 skipped** (9 files) | 12.7 s | `integration.json`, `test-integration.log` |
| Crypto vectors | `npm run vectors:check` | PASS | 0.6 s | `vectors-check.log` |
| Browser E2E | Playwright vs local Worker, `workers: 1` | **129 passed, 0 failed, 15 skipped, 0 flaky, 0 retries** | 145 s | `baseline-f6c4cbe-pw2/playwright.json` |
| Coverage | `vitest --coverage` | **NOT MEASURABLE** — `@vitest/coverage-v8` is not installed | — | `coverage-unit.log` |

Totals: 2637 vitest tests + 129 browser tests green at the starting commit.

### Skipped browser tests (15) and reasons

| File | Count | Reason |
|---|---|---|
| `tests/e2e/dashboard.spec.ts` | 2 | Production-only: query public Nostr relays for published evidence events |
| `tests/e2e/dashboard.spec.ts` | 2 | Skipped as "inherently flaky" (relay WebSocket + SPA timing) — this is a tracked debt, not a pass |
| `tests/e2e/hardware-financial.spec.ts` | 7 | Require `TEST_PROVIDER=usb` (physical reader + card) |
| `tests/e2e/hardware-lifecycle.spec.ts` | 4 | Require a physical USB card reader (write/wipe cycles) |

### Flaky tests, crashes, resource use

- Flaky: none observed in the measured runs (no Playwright test needed its retry).
- Runtime crashes: none. Known hazard stays open: a workerd deadlock under parallel Playwright against
  one local server (issue #64), currently mitigated by `workers: 1` for local runs.
- Resource consumption: not instrumented at baseline (no peak-RSS capture). The Playwright run was
  observed to consume roughly 0.8 GB (host "available" memory fell from ~3.3 GB to ~2.5 GB).

### Features that cannot be exercised locally at baseline

- Physical USB provider (11 browser tests above).
- Real Lightning settlement for `clnrest`, `proxy` and `cashu` adapters — only fakewallet and
  stubbed paths run locally.
- Virtual PC/SC reader: exists only outside the repository (`/root/src/boltcard-rig`), not
  reproducible from a clean checkout.
- Production evidence pipeline (publishing + relay monitors) — deliberately out of scope: publishing is forbidden for this campaign.

## Technical debt present at baseline

1. Self-referential `BUILD_REVISION` stamp: `scripts/check-build-info.js` wants stamp == HEAD, but the
   husky pre-commit writes the stamp of the *parent* commit; CI "self-heals" by re-running
   `sync-js-exports` first, and `main` carries interleaved `chore: sync buildInfo revision` commits.
2. `playwright.config.ts` defaults to the **production** base URL and hard-codes port 8787 in its
   `webServer` block. First baseline attempt failed for exactly this reason.
3. No one-command local environment (start / reset / status), no isolated concurrent environments.
4. No coverage tooling; no empty-suite / missing-file guard beyond `lint:testmatch`.
5. Stale `CONTRIBUTING.md` (Node 18, npm, hard-coded test counts) and stale setup notes in `AGENTS.md`.

## Existing security findings (not yet re-verified by this campaign)

`docs/security-audit-2026-11-13.md` is the audit of record for the tap/withdraw crypto and LNURL flow:
fixed #12 (amount-only callback re-debit) and #9 (non-hex `c` → 500); owner-decision items #20 (public
key-material endpoints), #10 (replay enforcement off by design), #18 (host pinning), #13 (`k1 = c`),
each behind a default-OFF flag; #19 conscious accept; #4 contained. This campaign does not change that
posture; new findings are logged in `SECURITY-FINDINGS.md`.

## Historical comparison (context only)

| Stamp | Unit | DO | Integration | Local E2E |
|---|---|---|---|---|
| 2026-10-17 (#64 comment) | 2183 | 52 | 86 | — |
| 2026-10-18 (#69, main@4565f3b) | 2256 (97 files) | — | — | — |
| 2026-10-18 (#64 comment 2) | 2207 | 52 | 86 | 129 pass / 15 skip |
| **This campaign (f6c4cbe)** | **2296 (101 files)** | **250** | **91** | **129 pass / 15 skip** |

## Evidence and reproduction

Evidence root: `/root/handoffs/boltcard-campaign-2026-12/evidence/`

- `baseline-f6c4cbe/` — run 1: `env.txt`, `steps.tsv`, per-step logs, `unit.json`, `do.json`, `integration.json`
- `baseline-f6c4cbe-pw2/` — run 2: `steps.tsv`, `status.json`, `commit.txt`, `playwright.log`, `playwright.json`, `artifacts/`

Reproduce from a clean checkout of `f6c4cbe`:

```bash
pnpm install --frozen-lockfile
npm run typecheck && npm run lint          # lint is red on BUILD_REVISION only
npm test && npm run test:do && npm run test:integration && npm run vectors:check
npx wrangler dev --ip 127.0.0.1 --port 8891 --persist-to .wrangler/baseline --show-interactive-dev-session false
PLAYWRIGHT_BASE_URL=http://127.0.0.1:8891 npx playwright test   # webServer block hard-codes 8787: use an override config with webServer disabled
```

These are the commands as they were run at that commit. A Worker started this way names the
production route in its pages (issue #157), and that commit's browser suite has no cut-off, so
do not repeat the last two lines against a Worker on this machine that you did not start
yourself; on a current checkout `npm run dev` and `npm run test:e2e:local` do both safely.
