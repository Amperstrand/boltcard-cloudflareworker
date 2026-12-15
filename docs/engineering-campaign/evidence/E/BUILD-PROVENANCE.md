# Build Provenance and Content-Addressed Cache Busting (Unit E1)

## Problem (Before)

1. **Self-referential commit stamp**: `scripts/sync-js-exports.mjs` ran `git rev-parse --short HEAD` and wrote `export const BUILD_REVISION = "<sha>";` into `utils/buildInfo.ts`. `scripts/check-build-info.js` (`npm run lint:build-info`) then failed unless `BUILD_REVISION === HEAD`. Because `.husky/pre-commit` ran before the commit object existed, every commit carried its parent's hash, making `npm run lint` red on every clean checkout and merge commit. `main` accumulated interleaved `chore: sync buildInfo revision for lint gate` commits, and `.github/workflows/ci.yml` masked drift by running `node scripts/sync-js-exports.mjs` immediately before `npm run lint`.
2. **Wrong cache key for immutable static JS**: `staticScript("file.js")` in `utils/rawTemplate.ts` emitted `/static/js/file.js?v=${getDeployRevision()}` (the commit SHA), while `serveStaticJs()` in `static/js/registry.ts` served `Cache-Control: public, max-age=31536000, immutable` with a per-file SHA-256 `ETag`. Using a commit id invalidated all 34 assets on unrelated commits and risked 1-year stale caching whenever the committed stamp lagged.

## Design (After)

1. **Content-addressed cache busting (`static/js/registry.ts`, `utils/rawTemplate.ts`, `templates/pageShell.ts`)**:
   - `static/js/registry.ts` exports `getStaticJsHash(file)` and `getStaticJsHashes()` backed by `STATIC_JS_FILES` (with `Object.hasOwn()` prototype safety).
   - `staticScript(filename)` and `getStaticScriptCacheKey(filename)` in `utils/rawTemplate.ts` set `?v=` to `getStaticJsHash(filename)` (the 12-hex-char SHA-256 prefix of the served asset body, identical to its `ETag`), and fail closed by throwing on unregistered filenames (updated in unit E1b, commit `1caa619`).
   - `templates/pageShell.ts` uses `getStaticScriptCacheKey()` for non-deferred `client-error.js` and `csrf.js` and `TAILWIND_CSS_HASH` (12-hex-char SHA-256 prefix of served `TAILWIND_CSS`, generated once in `static/tailwind-css.ts` by `scripts/sync-tailwind-css.mjs` and imported/re-exported by `templates/pageShell.ts`) for `tailwind.css` (updated in units E1b `01ff7f0` and E1c `0c1be96`).
   - `scripts/sync-js-exports.mjs` is now purely content-driven: it syncs `static/js/*.js` into `static/js/exports.ts` (never touching `utils/buildInfo.ts`, never invoking `git`), and skips rewriting when `exports.ts` is already up to date.
2. **Build-time provenance (`utils/buildInfo.ts`, `.github/workflows/ci.yml`)**:
   - `utils/buildInfo.ts` is a static source file (no longer auto-generated). It reads compile-time `__BUILD_REVISION__` via `typeof __BUILD_REVISION__ !== "undefined" ? __BUILD_REVISION__ : undefined` and falls back to `"dev"` locally and in tests.
   - `JS_FINGERPRINT` is derived at module load from `getStaticJsHashes()` (sorted, comma-joined), preserving the exact value without committing a duplicate string.
   - All existing consumers (`handlers/statusHandler.ts`, `handlers/healthHandler.ts`, `handlers/reportsHandler.ts`, `static/pwa-assets.ts`, `utils/deployInfo.ts`, `templates/pageShell.ts`, `handlers/testErrorHandler.ts`) keep their exact import contract.
3. **Content-driven audit (`scripts/check-build-info.js`)**:
   - `npm run lint:build-info` no longer calls `git`. It verifies that:
     - `utils/buildInfo.ts` uses compile-time `__BUILD_REVISION__` and does not hardcode a commit SHA literal;
     - `utils/rawTemplate.ts` derives `staticScript()` keys via `getStaticJsHash()`;
     - Every `static/js/*.js` file on disk matches `FILE_ORDER`, `static/js/exports.ts` (exact normalized body and 12-char SHA-256 hash), and `static/js/registry.ts` (each served entry binds its own content and hash constants).
   - `npm run lint` passes on any clean checkout or merge commit with no preceding sync step.
4. **Pre-commit hook (`.husky/pre-commit`)**:
   - Runs `node scripts/sync-js-exports.mjs`, stages `static/js/exports.ts` only when its content actually changed, and runs `npm run lint && npm run typecheck`. Never modifies or stages `utils/buildInfo.ts`.

## Mechanism Evaluation (Adopt / Reject)

| Candidate | Decision | Rationale |
|---|---|---|
| **Per-file SHA-256 content hash (`exports.ts` + `registry.ts`) for `staticScript()`** | **Adopt** | Standard practice for `Cache-Control: public, max-age=31536000, immutable` assets. Reuses hashes already computed by `sync-js-exports.mjs` and served as `ETag`. Zero runtime cost, zero new dependencies, independent of git HEAD. |
| **Wrangler CLI `--define "__BUILD_REVISION__:\"$REV\""` + `"dev"` code fallback** | **Adopt** | Reproducible from a clean checkout without mutating tracked files; zero runtime overhead (esbuild constant-folds the define); works across `statusHandler`, `healthHandler`, `reportsHandler`, `pwa-assets.ts`, and `deployInfo.ts` (including module-scope consumers that have no `env` parameter); works uniformly for production and `--env staging` without duplicating TOML blocks; falls back cleanly to `"dev"` in local `wrangler dev` and Vitest. |
| **`[define]` block in `wrangler.toml`** | **Reject** | Static TOML cannot run `git rev-parse --short HEAD` (would reintroduce a committed stamp), and Wrangler marks `define` as non-inheritable across `[env.staging]`. A static `"dev"` default in TOML is redundant with the code-level fallback and would require touching `wrangler.toml`. |
| **Worker `--var` / `[vars]` or `version_metadata` binding (`env.CF_VERSION_METADATA`)** | **Reject** | Module-scope consumers (`static/pwa-assets.ts` `SW_JS`, `utils/deployInfo.ts`) and template renderers (`templates/pageShell.ts`, `handlers/reportsHandler.ts`) do not receive `env`; plumbing `env` everywhere is invasive and unnecessary. `--var` interacts with `--keep-vars` on deploy, and `version_metadata` exposes Cloudflare's opaque UUID rather than the git commit SHA. |
| **Vitest `define` in `vitest.config.js`** | **Reject** | Unnecessary: the code-level `"dev"` fallback matches local dev behaviour, `resolveBuildRevision()` is directly unit-tested for injected revisions, and `vitest.config.js` stays untouched. |
| **Committed git-HEAD stamp in `utils/buildInfo.ts`** | **Reject (Removed)** | Mathematically self-referential in git: a commit cannot contain its own SHA. Forced interleaved sync commits and CI self-healing that masked real `exports.ts` drift. |

## Exact CI Deploy Invocation

`.github/workflows/ci.yml` removes the three `node scripts/sync-js-exports.mjs` steps (so `test` and `deploy-production` verify clean-checkout `exports.ts` parity without masking drift) and injects the commit short SHA at bundle time:

- **Staging (`deploy-staging`)**:
  ```bash
  REV=$(git rev-parse --short HEAD)
  npx wrangler deploy --env staging --define "__BUILD_REVISION__:\"$REV\""
  ```
- **Production (`deploy-production`)**:
  ```bash
  REV=$(git rev-parse --short HEAD)
  npx wrangler deploy --define "__BUILD_REVISION__:\"$REV\""
  ```
- **Local dev (optional revision override)**:
  ```bash
  # Default: /status reports "version": "dev"
  npx wrangler dev --ip 127.0.0.1 --port 8895 --host 127.0.0.1:8895 --show-interactive-dev-session false

  # With injected revision: /status reports the commit short SHA
  REV=$(git rev-parse --short HEAD)
  npx wrangler dev --ip 127.0.0.1 --port 8895 --host 127.0.0.1:8895 --show-interactive-dev-session false --define "__BUILD_REVISION__:\"$REV\""
  ```

## Local Worker Verification (Port 8895)

Verified against a local Worker on `127.0.0.1:8895` (raw log: `/root/handoffs/boltcard-campaign-2026-12/evidence/E/local-worker-8895.log`):

1. **Without `--define` (default local dev)**:
   - `GET /status` → `{"status":"OK","message":"Server is running","version":"dev","kv_status":"working","do_status":"working"}`
   - `GET /card` emits:
     - `/static/js/helpers.js?v=84e8b5eb92ca`
     - `/static/js/sw-register.js?v=1da706e9bede`
   - `GET /static/js/helpers.js`:
     - Response body SHA-256: `84e8b5eb92cac675a3bf5bf5e73bd6b393b16dcbd03e759009826c9d071a7592` (first 12 hex chars: `84e8b5eb92ca`)
     - `ETag: "84e8b5eb92ca"`
     - `Cache-Control: public, max-age=31536000, immutable`
   - Emitted `?v=` (`84e8b5eb92ca`) === response body SHA-256 prefix (`84e8b5eb92ca`) === `ETag` (`"84e8b5eb92ca"`).
2. **With `--define "__BUILD_REVISION__:\"6772dd4\""`**:
   - `GET /status` → `{"status":"OK","message":"Server is running","version":"6772dd4","kv_status":"working","do_status":"working"}`
   - `GET /card` `<meta name="deploy-revision" content="6772dd4">`
   - `GET /sw.js` `var CACHE_NAME = 'boltcard-6772dd4';`
   - `GET /card` still emits `/static/js/helpers.js?v=84e8b5eb92ca` — proving static JS cache keys are content-addressed and unaffected by revision changes.

## What Changed After the Review (Unit E1b)

Independent review of unit E1 (`APPROVE WITH FOLLOW-UPS`) surfaced five code/CI follow-ups plus one accepted operational trade-off. All five code/CI items are resolved in unit E1b:

1. **Manual deploy provenance (review finding 1 — commit `3875e07`)**: `package.json`'s `deploy` script now computes `REV=$(git rev-parse --short HEAD)` and passes `--define "__BUILD_REVISION__:\"$REV\""` to `wrangler deploy` (matching `.github/workflows/ci.yml`), while preserving all surrounding steps including `npm run live:smoke`. A regression test in `tests/buildProvenance.test.ts` fails if `wrangler deploy` drops the define.
2. **Shell asset content hashes and audit coverage (review finding 2 — commit `01ff7f0`)**:
   - `templates/pageShell.ts` now emits content hashes for `/static/js/client-error.js` and `/static/js/csrf.js` via `getStaticScriptCacheKey()` while keeping their non-deferred `<script>` tag shapes byte-identical apart from `?v=`.
   - For `/static/css/tailwind.css`, `templates/pageShell.ts` computes and exports `TAILWIND_CSS_HASH` directly from the bundled `TAILWIND_CSS` string via `@noble/hashes/sha2.js` (already in the Worker bundle). This introduces zero new generated artifacts, stays reproducible from any clean checkout without editing unowned `static/tailwind-css.ts`, and cannot drift from the bytes served by `routes/static.ts`. `scripts/sync-tailwind-css.mjs` was also updated to export `computeTailwindCssHash()` / `buildTailwindCssModule()` and emit `export const TAILWIND_CSS_HASH` on future `npm run build:css` runs.
   - `scripts/check-static-script.js` removes the `ALLOWED_RAW` exemption for `pageShell.ts` and verifies that every `/static/js/` `<script>` tag and shell `tailwind.css` link uses its matching content-hash cache key and is registered in `registry.ts` and `sync-js-exports.mjs`.
3. **Typed hardcoded-SHA audit regex (review finding 3 — commit `96df138`)**: `scripts/check-build-info.js` now matches optional TypeScript type annotations and single/double/backtick quotes on `BUILD_REVISION` SHA literals, catching review mutant M5 (`export const BUILD_REVISION: string = "267c1d2";`).
4. **Fail-closed staging revision assertion (review finding 4 — commit `6d96e73`)**: `.github/workflows/ci.yml`'s `Staging health check` step now captures the `/status` response body, extracts `.version` with `jq`, and exits `1` whenever `.version` is missing, non-string, or differs from `REV=$(git rev-parse --short HEAD)`. Workflow triggers, deploy targets, and credentials are unchanged.
5. **Fail-closed `staticScript()` lookup (review finding 7 — commit `1caa619`)**: `getStaticScriptCacheKey()` and `staticScript()` in `utils/rawTemplate.ts` now throw `Error("Unregistered static JS asset: <name>")` for unregistered asset names instead of silently falling back to `getDeployRevision()`.

### Accepted Trade-Off (Review Finding 9)

Edits to `static/js/*.js` made without running the `.husky/pre-commit` hook (for example via the GitHub web UI, merge-conflict resolution, or `--no-verify`) now fail CI's `npm run lint` (`scripts/check-build-info.js`) instead of being silently repaired by the removed CI `sync-js-exports.mjs` step. This is the intended trade-off so bundle drift cannot slip past review, and the audit error message names `node scripts/sync-js-exports.mjs` as the fix.

## What Changed After the E1b Review (Unit E1c)

Independent review of unit E1b (`APPROVE WITH FOLLOW-UPS`: zero critical/high/medium, five low findings) surfaced four actionable items inside E1c ownership (findings 1, 2, 3, and 5; finding 4 is owned by unit E2b). All four are resolved in unit E1c:

1. **Single source of truth for `TAILWIND_CSS_HASH` (E1b finding 1 — commit `0c1be96`)**:
   - **Choice**: keep `export const TAILWIND_CSS_HASH` in `scripts/sync-tailwind-css.mjs`, regenerate and commit `static/tailwind-css.ts`, and import (and re-export) `TAILWIND_CSS_HASH` in `templates/pageShell.ts` instead of hashing the 84 KB stylesheet at Worker isolate cold start.
   - **Why**: matches the generated `static/js/exports.ts` (`*_JS` + `*_JS_HASH`) architecture, removes 3 imports (`@noble/hashes/sha2.js`, `cryptoutils.js`, `TAILWIND_CSS`) and cold-start SHA-256 work from `pageShell.ts`, lets `routes/static.ts` and `templates/virtualCardPage.ts` import `TAILWIND_CSS_HASH` directly from `static/tailwind-css.ts` without depending on `pageShell.ts`, and ensures `node scripts/sync-tailwind-css.mjs` / `npm run build:css` leaves a clean checkout clean (`changed: false`).
   - `tests/buildProvenance.test.ts` now asserts `buildTailwindCssModule(diskCss) === tracked static/tailwind-css.ts` in addition to verifying `TAILWIND_CSS_HASH === sha256Prefix12(TAILWIND_CSS)` (confirmed red before regeneration in `evidence/E1c/d1-red.log`).
2. **Executable behavioural test for the CI staging health check (E1b finding 2 — commit `012db0c`)**:
   - Replaced substring assertions in `tests/buildProvenance.test.ts` with a test that extracts the `Staging health check` `run: |` block verbatim from `.github/workflows/ci.yml` and executes it under `bash -e` with shell-function stubs for `curl`, `jq`, `sleep`, and `git` (zero network access).
   - Asserts exit `0` only when HTTP 200 and `/status` `.version` matches `$REV`, and exit `1` for `"dev"`, different SHA, missing/number/null/array/object `.version`, invalid JSON, empty body, HTTP 500 with matching version, missing `jq`, `curl` connection failure, and empty git revision.
   - Mutation verification in a scratch copy (never committed) proved the new test kills both E1b review survivors: mutant M2 (removing `exit 1` from the version-mismatch branch) fails 10 of 34 tests (`evidence/E1c/d2-mutant-m2-red.log`), and mutant M3 (guarding with `[ -n "$ACTUAL_REV" ]`) fails all 8 fail-open scenarios (`evidence/E1c/d2-mutant-m3-red.log`).
3. **Bounded retry for edge propagation delay in staging health check (E1b finding 5 — commit `a1bf5d2`)**:
   - Updated only the `Staging health check` `run:` block in `.github/workflows/ci.yml` to retry up to 10 attempts (5 s apart) when staging `/status` returns HTTP 200 with a valid JSON object whose non-empty string `.version` still differs from `$REV`, exiting `1` after the final attempt.
   - HTTP errors, `curl` failures, missing `jq`, empty bodies, invalid JSON, concatenated JSON objects, and missing/non-string `.version` still fail closed immediately on attempt 1 (`curlCalls === 1`).
   - Added executable retry assertions in `tests/buildProvenance.test.ts`, including "wrong on the first attempt, right on the third" (`exit 0`, 3 `curl` calls, 3 stubbed `sleep 5` calls; confirmed red before the change in `evidence/E1c/d3-red.log`).
4. **Static-script audit false negatives closed (E1b finding 3 — commit `5b949fa`)**:
   - `scripts/check-static-script.js` drops the `!line.includes("staticScript(")` exemption and same-line `<script` requirement: it flags any `src=` pointing at `/static/js/` that is not one of the allowed `getStaticScriptCacheKey()` forms (quoted or unquoted), and also inspects multi-line `<script ...>` opening tags that reference `/static/js/` without a same-line `src=`.
   - Added fixtures in `tests/buildProvenance.test.ts` for same-line `${staticScript("nfc.js")}<script src="/static/js/helpers.js?v=1"></script>` and multi-line split `<script>` tags (both confirmed passing undetected before the fix in `evidence/E1c/d4-red.log`).

## Remaining Follow-Ups Outside Lane E1 Ownership

1. ~~**`package.json` (`deploy` script)**~~: **Done in unit E1b (`3875e07`)** — `REV=$(git rev-parse --short HEAD) && wrangler deploy --define "__BUILD_REVISION__:\"$REV\""` added and pinned by `tests/buildProvenance.test.ts`.
2. ~~**`templates/pageShell.ts` + `scripts/sync-tailwind-css.mjs` + `scripts/check-static-script.js`**~~: **Done in units E1b (`01ff7f0`) and E1c (`0c1be96`, `5b949fa`)**.
3. ~~**Regenerate tracked `static/tailwind-css.ts` with `TAILWIND_CSS_HASH`**~~: **Done in unit E1c (`0c1be96`)** — `node scripts/sync-tailwind-css.mjs` leaves a clean checkout clean.
4. **`.github/workflows/publish-evidence.yml`** (owner / other lane): line 56 still runs `node scripts/sync-js-exports.mjs`; it is now redundant and can be removed.
5. **`AGENTS.md`** (owner approval required): remove the outdated "Lint gotcha" note stating that `lint:build-info` compares `BUILD_REVISION` against `git rev-parse --short HEAD`, and note the removed `[assets]` binding / `public/static/js/` drift from E1 review finding 8.
6. ~~**Production smoke test (`/status` revision check — E1b info finding 8)**~~: **Done in units A5 (`f9a04f2`, PR #120) and A5b** — `deploy-production` now runs `Production revision read-back` (`scripts/ci/check-deploy-version.sh "https://boltcardpoc.psbt.me" "$REV" "Production"`) after `Deploy to production` and before `Production smoke test`, polling `/status` over HTTPS and failing closed if `.version` does not exactly match `$REV` (skipping `Production smoke test` and marking the job red).
7. **`templates/virtualCardPage.ts:235` (E1b finding 4 — owned by unit E2b)**: embed mode still emits `<link rel="stylesheet" href="/static/css/tailwind.css" />` without a `?v=` cache key on an asset served `immutable, max-age=31536000`. It can now import `TAILWIND_CSS_HASH` directly from `../static/tailwind-css.js`; once updated, `scripts/check-static-script.js` can tighten its CSS rule to require `?v=${TAILWIND_CSS_HASH}` on every template rather than exempting empty queries outside `pageShell.ts`.
8. **`routes/static.ts`** (optional hardening): can add `ETag` / `If-None-Match` support for `/static/css/tailwind.css` using `TAILWIND_CSS_HASH` from `../static/tailwind-css.js`.
