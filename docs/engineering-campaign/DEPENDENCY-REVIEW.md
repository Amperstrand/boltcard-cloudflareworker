# DEPENDENCY-REVIEW

Final report of unit E3 (dependency and supply-chain review), finished 2026-12-11 on `campaign/integration` at `8c94881`
and merged at `ba757f0`. Tooling at the time of the review: Node `v22.23.1`, pnpm `12.23.0` on the host (CI installs
pnpm 11 through `pnpm/action-setup@v6`), `node-linker=hoisted`, `pnpm-lock.yaml` `lockfileVersion: '9.0'`.

Checked again by the orchestrator on the trunk after the merge: `pnpm audit --json` reports 2 high and 0 runtime
advisories, and `pnpm why zod ws` shows the only dependents are `miniflare`, `wrangler` and
`@cloudflare/vitest-pool-workers`, all dev dependencies. Raw logs of the lane:
`/root/handoffs/boltcard-campaign-2026-12/evidence/E/e3-*.log`.

---

## 1. Per-Update & Direct Dependency Review Table

### 1a. Evaluated Updates (PR #113, PR #114, PR #115)

| Update | From → To | Scope | Changelog read | Security | Compatibility & Tests | Decision | Owner action |
|---|---|---|---|---|---|---|---|
| PR #113: `@playwright/test` | `1.65.0` → `1.65.1` | dev | [v1.65.1](https://github.com/microsoft/playwright/releases): fixes #43936 (decorated class static field), #43934 (Bun columns), rolls Chromium to r1255 (`159.0.8154.6`) | No advisories | Requires `npx playwright install chromium` (r1255); after install, `test:e2e:local` passed 130/130 (15 skipped) on port 8891 | **Defer** (grouped with `wrangler` in PR #113) | Update browser cache/install for r1255 when landing |
| PR #113: `better-sqlite3` | `13.0.3` → `13.2.0` | dev | [v13.1.1 / v13.2.0](https://github.com/WiseLibs/better-sqlite3/releases): SQLite 3.54.1, node-gyp 13.1.0, Linux musl detection via `/proc/self/maps`, throw on `unsafeMode()` on closed DB | No advisories | Unit suite (incl. `tests/cardReplayDO.test.ts`) passed 2893/2893 (1 skipped) | **Defer** (grouped in PR #113) | None (clean on its own) |
| PR #113: `fast-check` | `4.10.2` → `4.11.0` | dev | [v4.10.3 / v4.11.0](https://github.com/dubzzz/fast-check/blob/main/packages/fast-check/CHANGELOG.md): `noDefaultPlugins`, `noGlobalPlugins`, sync predicate on `asyncProperty`, regex/scheduler fixes | No advisories | Property tests in unit suite passed 2893/2893 (1 skipped) | **Defer** (grouped in PR #113) | None (clean on its own) |
| PR #113: `wrangler` | `4.160.0` → `4.166.0` | dev | [wrangler@4.166.0](https://github.com/cloudflare/workers-sdk/releases): `images.url_transformations`, `triggers deploy --show-diff`, waits for uploaded versions | No new advisories | **Breaks `npm run typecheck`**: introduces `cloudflare@5.2.0` → `@types/node@18.19.130`, hoisted under `node-linker=hoisted`, causing TS2559 in `playwright.config.ts:8-9` | **Defer** | Fix `playwright.config.ts:8-9` `ProcessEnv` typing before merging PR #113 |
| PR #114 (merged): `valibot` | `1.5.0` → `1.6.0` | runtime | [v1.6.0](https://github.com/open-circle/valibot/releases): TS variance perf improvements, `trimmed`/`nonTrimmed`, V8 `RangeError` fixes on long `base64`/`jwsCompact` strings | No advisories | Post-hoc verified on trunk & E3 tip: typecheck, lint, unit, DO, integration all green | **Keep (already merged)** | None |
| PR #115 (merged): `@noble/hashes` | `2.4.0` → `2.5.0` | runtime | [v2.5.0](https://github.com/paulmillr/noble-hashes/blob/main/CHANGELOG.md): unrolled reproducible hot loops (2.2x sha256), minor fixes, requires TS 5.7+ (repo uses TS 7.0.2) | No advisories | Post-hoc verified: `vectors:check` 49/49 pass, unit/DO/integration green | **Keep (already merged)** | None |

### 1b. All Direct Runtime & Dev Dependencies (Baseline `8c94881`)

| Package | Scope | Installed | Latest (`pnpm outdated`) | Status | Licence | Advisories (installed) | Bundle relevance |
|---|---|---|---|---|---|---|---|
| `@noble/hashes` | runtime | `2.5.0` | `2.5.0` | Active | MIT | None | Bundled in Worker |
| `@noble/secp256k1` | runtime | `3.2.0` | `3.3.0` | Active | MIT | None | Bundled in Worker |
| `@ntag424/crypto` | runtime | `1.4.0` (git tag `v1.4.0`) | `1.4.0` | Active (org repo) | MIT | None | Bundled in Worker |
| `@scure/base` | runtime | `2.4.0` | `2.5.1` | Active | MIT | None | Bundled in Worker |
| `itty-router` | runtime | `5.0.24` | `5.0.24` | Active | MIT | None | Bundled in Worker |
| `valibot` | runtime | `1.6.0` | `1.6.0` | Active | MIT | None | Bundled in Worker |
| `@cloudflare/vitest-pool-workers` | dev | `0.23.0` | **Deprecated** | **Deprecated** → `@cloudflare/vitest-plugin` (owned by unit A3) | MIT | Transitive `zod@4.4.3` (GHSA-mrhx-c7xc-m3w5), `ws@8.21.0` (GHSA-37g9-w4hg-h9qr) | Test only |
| `@noble/ciphers` | dev | `2.4.0` | `2.5.0` | Active | MIT | None | Test only |
| `@playwright/test` | dev | `1.65.0` | `1.66.0` | Active | Apache-2.0 | None | E2E test only |
| `@tailwindcss/cli` | dev | `4.3.5` | `4.3.5` | Active | MIT | None | CSS build only |
| `aes-js` | dev | `3.1.2` | `3.1.2` | Mature/pinned | MIT | None | Vendored to `public/static/js/vendor-aes-js.js` (browser) |
| `better-sqlite3` | dev | `13.0.3` | `13.2.0` | Active | MIT | None | Unit test only (`tests/cardReplayDO.test.ts`) |
| `fast-check` | dev | `4.10.2` | `4.11.0` | Active | MIT | None | Property tests only |
| `husky` | dev | `9.1.7` | `9.1.7` | Active | MIT | None | Git pre-commit hook only |
| `miniflare` | dev | `4.20260730.0` | `5.20261208.1` | Active | MIT | Transitive `ws@8.21.0` (GHSA-37g9-w4hg-h9qr) | Local dev / test only |
| `tailwindcss` | dev | `4.3.5` | `4.3.5` | Active | MIT | None | CSS build only |
| `typescript` | dev | `7.0.2` | `7.0.2` | Active | Apache-2.0 | None | Typecheck only |
| `vitest` | dev | `4.1.12` | `5.1.2` | Active | MIT | None | Test runner only |
| `wrangler` | dev | `4.160.0` | `4.173.1` | Active | MIT OR Apache-2.0 | Transitive `ws@8.21.0` (GHSA-37g9-w4hg-h9qr) | Build / deploy / local dev |

---

## 2. PR #113 Experimental Verdict

We merged `origin/dependabot/npm_and_yarn/dev-minor-1eb366b3a7` cleanly into `campaign/E3-dependency-review` (`--no-commit`), ran `pnpm install --frozen-lockfile`, and executed all gated tiers (`--maxWorkers=2`) plus `DEV_PORTS=8891 npm run test:e2e:local`:

| Tier | Trunk baseline (`integ-00cdf50/steps.tsv`) | PR #113 experiment (`8c94881+pr113-merged`) | Log |
|---|---|---|---|
| `typecheck` | PASS (1s) | **FAIL** (2 TS2559 errors in `playwright.config.ts:8-9`) | `e3-04-pr113-fast-gates.log` |
| `lint` | PASS (0s) | PASS | `e3-04-pr113-fast-gates.log` |
| `vectors:check` | PASS (1s) | PASS (49/49, 199ms) | `e3-04-pr113-fast-gates.log` |
| `unit` (`--maxWorkers=2`) | PASS (17s) | PASS (2893 pass, 1 skip, 25.22s) | `e3-05-pr113-unit.log` |
| `do` (`--maxWorkers=2`) | PASS (21s) | PASS (257 pass, 24.22s) | `e3-06-pr113-do.log` |
| `integration` (`--maxWorkers=2`) | PASS (17s) | PASS (152 pass, 1 skip, 75.90s) | `e3-07-pr113-integration.log` |
| `test:e2e:local` (port 8891) | PASS (131s, 129 pass / 15 skip) | Initial FAIL (missing Chromium r1255); after `npx playwright install chromium`: **PASS** (130 pass, 15 skip, 2.6m) | `e3-08-pr113-e2e-local.log`, `e3-09-pr113-e2e-local-green.log` |

**Root cause of `typecheck` failure:**
`wrangler@4.166.0` adds `cloudflare@5.2.0` → `@types/node@18.19.130`. Because `.npmrc` sets `node-linker=hoisted`, `@types/node` is hoisted into `node_modules/@types/node` and automatically loaded by `tsc --noEmit`. Its `NodeJS.ProcessEnv` interface triggers TS2559 against the weak-type parameter annotations in `playwright.config.ts:8-9`.

**Verdict: DEFER.** PR #113 was aborted (`git merge --abort`) and is **not** on `campaign/E3-dependency-review`.

---

## 3. Lockfile Integrity, Provenance & pnpm Supply-Chain Policy

- **`@ntag424/crypto` Git pin verification:**
  - `pnpm-lock.yaml` resolves `github:Amperstrand/ntag424-crypto#v1.4.0` to:
    - Tarball: `https://codeload.github.com/Amperstrand/ntag424-crypto/tar.gz/436d9074be9cf02bbb1f44370bc0a76dbe8119cb`
    - Integrity: `sha512-XP2nXpIp8CoFSgP0Ev3nn8+XRRI/sWtl88cn/tRa+p0ral6R+QgsoH21eMDCFPNybH8IjjJqAy9yCud6D3fuEw==`
  - Local read-only repo check: `git -C /root/src/ntag424-crypto rev-parse 'v1.4.0^{commit}'` → `436d9074be9cf02bbb1f44370bc0a76dbe8119cb` (**exact match**).
- **Clean-copy lockfile reproducibility:**
  - Copied `package.json`, `pnpm-lock.yaml`, `pnpm-workspace.yaml`, `.npmrc` to `/tmp/opencode/bcw-clean-lockcheck` and ran `pnpm install --frozen-lockfile --ignore-scripts` (127 packages installed in 537ms). `diff -u pnpm-lock.yaml ...` returned `LOCKFILE_DIFF=IDENTICAL` (`e3-10-clean-lockfile-check.log`).
- **pnpm supply-chain policy (`✓ Lockfile passes supply-chain policies (verified 7h ago)`):**
  - pnpm 12 runs built-in lockfile supply-chain verification on `pnpm install` (checking registry provenance/trust and release age against cached lockfile state).
  - Currently `pnpm-workspace.yaml` explicitly configures `allowBuilds` (only `better-sqlite3`, `esbuild`, `workerd` allowed; `@parcel/watcher`, `sharp` blocked) and `overrides` (`undici: '>=7.30.1'`, `sharp: '>=0.35.5'`), but relies on pnpm defaults for release-age and trust policies.
  - **Recommendation for `pnpm-workspace.yaml` (not verified against CI's pnpm 11 runner; verify there before adding):** explicitly add `minimumReleaseAge: 1440` (24h cool-down on new npm releases) and `trustPolicy: no-downgrade` (rejects packages whose npm provenance/trust level downgraded from a previous release), while keeping `allowBuilds` explicit.

---

## 4. Runtime vs Dev Exposure (`pnpm audit --json`)

Command: `pnpm audit --json` (`e3-02-audit.json`) at `8c94881`:
- **Total vulnerabilities:** `0 critical`, `2 high`, `0 moderate`, `0 low`.
- **Runtime-reachable:** **0**.
- **Previously reported `undici` and `sharp` advisories:** resolved in the lockfile by `pnpm-workspace.yaml` `overrides` (`undici: '>=7.30.1'`, `sharp: '>=0.35.5'`).

| Advisory | Package | Installed → Patched | Path | Classification | Owner action |
|---|---|---|---|---|---|
| `GHSA-mrhx-c7xc-m3w5` (high, CWE-770) | `zod` | `4.4.3` → `>=4.6.6` | `.>@cloudflare/vitest-pool-workers>zod` | Dev/test-only (unreachable in Worker runtime) | Cleared when unit A3 migrates to `@cloudflare/vitest-plugin`; dismiss in GitHub Security UI if open |
| `GHSA-37g9-w4hg-h9qr` (high, CWE-400/770) | `ws` | `8.21.0` → `>=8.23.0` | `.>miniflare>ws`, `.>wrangler>miniflare>ws`, `.>@cloudflare/vitest-pool-workers>...>ws` | Dev/test-only (local loopback WebSocket in miniflare/wrangler) | Dismiss in GitHub Security UI (issue #50); re-audit on next `miniflare`/`wrangler` bump |

**Why dev-only is not automatically harmless:**
A compromised `devDependency` (especially one with `allowBuilds: true` like `esbuild`, `workerd`, `better-sqlite3`, or a build/deploy CLI like `wrangler`) runs with full privileges in three high-value contexts:
1. **CI deploy jobs:** access to `CLOUDFLARE_API_TOKEN` in `deploy-staging` and `deploy-production`.
2. **Published Worker bundle:** `wrangler` / `esbuild` can inject arbitrary code into the bundled Worker uploaded to production.
3. **Developer machines:** arbitrary code execution during `pnpm install` (for allow-listed build scripts) or `npm test` / `wrangler dev`.
Both open advisories above (`zod` memory exhaustion, `ws` pong DoS) are availability/DoS issues rather than RCE/supply-chain compromise, and neither is reachable from untrusted network input in CI or local dev.

---

## 5. Software Bill of Materials (SBOM)

- **Tool chosen:** built-in `pnpm sbom --sbom-format cyclonedx --sbom-type application --out docs/engineering-campaign/evidence/E/sbom.cdx.json` (no new dependency added to `package.json`).
- **Output:** `docs/engineering-campaign/evidence/E/sbom.cdx.json` — valid CycloneDX `1.7`, `176 KB`, `127` components, `128` dependency graph entries.

---

## 6. Hygiene Changes Made & Deferred

- **Committed (`e8ad9f0`):** added `"engines": { "node": ">=22 <23", "pnpm": ">=11" }` to `package.json`. Verified `pnpm install --frozen-lockfile`, `lint`, and `typecheck` pass.
- **Deferred `packageManager`:** `.github/workflows/ci.yml` sets `pnpm/action-setup@v6` with `version: 11`; adding `packageManager` to `package.json` while `with: version: 11` is present causes `pnpm/action-setup` to fail with a duplicate-version error. Coordinate with unit E4.
- **`.github/dependabot.yml`:** left untouched (not broken or dangerous). Note that the comment explaining why `undici` is ignored is now outdated because `pnpm-workspace.yaml` overrides `undici: '>=7.30.1'`.

---

## 7. CI Recommendations for Unit E4

1. **Remove unused `../ntag424-crypto` clone & build steps:** `.github/workflows/ci.yml` (3 jobs: `test`, `deploy-staging`, `deploy-production`) and `.github/workflows/publish-evidence.yml` (1 job) run `git clone https://github.com/Amperstrand/ntag424-crypto.git ../ntag424-crypto && cd ../ntag424-crypto && npm install && npm run build`. Zero source or test files import `../ntag424-crypto`; the Worker uses the lockfile-pinned tarball. Removing this eliminates an unpinned `main`-branch clone and unverified `npm install` in deploy jobs.
2. **Align pnpm version:** remove `version: 11` from `pnpm/action-setup@v6` in workflows and add `"packageManager": "pnpm@11.x.y"` (or `12.x.y`) to `package.json` as a single source of truth.
3. **Least privilege & action pinning:** add explicit minimal `permissions:` blocks per job and pin third-party Actions (`actions/checkout`, `actions/setup-node`, `pnpm/action-setup`) to full commit SHAs.

---

## 8. Needs the Owner

1. **PR #113 (`dev-minor` group):** fix `playwright.config.ts:8-9` `ProcessEnv` typing (so `npm run typecheck` passes when `wrangler@4.166.0` hoists `@types/node@18.19.130`), and ensure Playwright Chromium r1255 is installed/cached, before merging. The typing fix is prepared on the integration branch by unit E4; it has to reach `main` before PR #113 can merge.
2. **Issue #50 (GitHub Security UI):** bulk-dismiss the remaining dev-scope Dependabot alerts (`ws`, `zod`, and any stale `undici`/`sharp`/`postcss` alerts) in Repo → Security → Dependabot Alerts (automation lacks `security_alerts` write scope).
3. **Deprecated `@cloudflare/vitest-pool-workers@0.23.0`:** track migration to `@cloudflare/vitest-plugin` (owned by unit A3), which will also remove the `zod@4.4.3` transitive advisory.
