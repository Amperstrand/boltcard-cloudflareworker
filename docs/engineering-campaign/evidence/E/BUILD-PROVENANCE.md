# Build Provenance and Content-Addressed Cache Busting (Unit E1)

## Problem (Before)

1. **Self-referential commit stamp**: `scripts/sync-js-exports.mjs` ran `git rev-parse --short HEAD` and wrote `export const BUILD_REVISION = "<sha>";` into `utils/buildInfo.ts`. `scripts/check-build-info.js` (`npm run lint:build-info`) then failed unless `BUILD_REVISION === HEAD`. Because `.husky/pre-commit` ran before the commit object existed, every commit carried its parent's hash, making `npm run lint` red on every clean checkout and merge commit. `main` accumulated interleaved `chore: sync buildInfo revision for lint gate` commits, and `.github/workflows/ci.yml` masked drift by running `node scripts/sync-js-exports.mjs` immediately before `npm run lint`.
2. **Wrong cache key for immutable static JS**: `staticScript("file.js")` in `utils/rawTemplate.ts` emitted `/static/js/file.js?v=${getDeployRevision()}` (the commit SHA), while `serveStaticJs()` in `static/js/registry.ts` served `Cache-Control: public, max-age=31536000, immutable` with a per-file SHA-256 `ETag`. Using a commit id invalidated all 34 assets on unrelated commits and risked 1-year stale caching whenever the committed stamp lagged.

## Design (After)

1. **Content-addressed cache busting (`static/js/registry.ts`, `utils/rawTemplate.ts`)**:
   - `static/js/registry.ts` exports `getStaticJsHash(file)` and `getStaticJsHashes()` backed by `STATIC_JS_FILES` (with `Object.hasOwn()` prototype safety).
   - `staticScript(filename)` in `utils/rawTemplate.ts` sets `?v=` to `getStaticJsHash(filename)` (the 12-hex-char SHA-256 prefix of the served asset body, identical to its `ETag`), falling back to `getDeployRevision()` only for unregistered filenames.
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
  npx wrangler dev --ip 127.0.0.1 --port 8895 --show-interactive-dev-session false

  # With injected revision: /status reports the commit short SHA
  REV=$(git rev-parse --short HEAD)
  npx wrangler dev --ip 127.0.0.1 --port 8895 --show-interactive-dev-session false --define "__BUILD_REVISION__:\"$REV\""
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

## Follow-Ups Outside Lane E1 Ownership

1. **`package.json` (`deploy` script)**: update `wrangler deploy` to `REV=$(git rev-parse --short HEAD) && wrangler deploy --define "__BUILD_REVISION__:\"$REV\""` so manual local deploys also inject the revision instead of `"dev"`.
2. **`templates/pageShell.ts`**: lines 43, 44, and 50 still emit `?v=${deployVersion}` for `/static/css/tailwind.css`, `/static/js/client-error.js`, and `/static/js/csrf.js` (excluded from `check-static-script.js` because `client-error.js` and `csrf.js` omit `defer`). Switching those two scripts to `getStaticJsHash("client-error.js")` / `getStaticJsHash("csrf.js")` (and adding a `TAILWIND_CSS_HASH` export in `scripts/sync-tailwind-css.mjs`) completes content-addressed cache busting for shell assets too.
3. **`.github/workflows/publish-evidence.yml`**: line 56 still runs `node scripts/sync-js-exports.mjs`; it is now redundant and can be removed.
4. **`AGENTS.md`**: remove the outdated "Lint gotcha" note stating that `lint:build-info` compares `BUILD_REVISION` against `git rev-parse --short HEAD`.
