# AGENTS.md — proposed changes (need the owner's approval to apply)

The campaign could not edit `AGENTS.md`: writes to agent-instruction files are gated behind an
interactive approval and nobody was present to approve. Nothing below has been applied. Each block
is ready to paste; the section anchors name where it goes in the current file.

## Why these changes

- The owner asked that the ecosystem-first requirement be captured permanently in `AGENTS.md`.
- `AGENTS.md` still tells agents to use `npm ci` and that the Playwright suite "hits the public demo
  host by default"; both are no longer true after unit A1 (pnpm; fail-closed Playwright target).
- The local development commands changed: `npm run dev` and its companion scripts exist now.

## 1. New section — insert before "## Test Baseline — 3-Tier Architecture"

```markdown
## Ecosystem-first engineering (binding)

Before writing new infrastructure, utilities or protocol functionality, find out whether an
established solution already exists — a dependency already in `package.json` (valibot, fast-check,
vitest, `@cloudflare/vitest-pool-workers`, miniflare, wrangler, `@noble/*`, `@scure/base`, aes-js,
`@ntag424/crypto`, itty-router), the platform (`URL`, `crypto.subtle`, `TextDecoder`), another
Amperstrand repository (`ntag424-vectors`, `ntag424-crypto`, `bolty-rs`, `boltcard-rig`), or code in
this repo. Reuse it before inventing. Typical things that must not be hand-rolled: input validation,
URL parsing, serialization, cryptographic primitives, BOLT11 decoding, state-machine and
model-based testing, fixture generation, retry policies, structured logging, accessibility checks,
browser automation, test reporting.

Do not replace stable code merely because another library is popular. For every dependency or
architectural substitution, evaluate and record: workerd compatibility, maintenance status,
security history, dependency footprint, bundle size, license, API stability, performance, testing
maturity, interoperability impact and the reduction in maintenance burden. Record the adopt/reject
reasoning in the pull request. Prefer incremental simplification over rewrites.

Test-oracle rule: a simulator or test must not be the only source of truth for the behaviour it
checks. Pin cryptography and protocol behaviour to published vectors or an independent
implementation (see "Boltcard line canon" below); mark tests that recompute expectations with the
code under test as self-referential.
```

## 2. "Cursor Cloud specific instructions" — replace the setup sentence

Current: "After `npm ci`, run `node scripts/build_keys.js` …". Replace with:

```markdown
This repo uses **pnpm** with a frozen lockfile (`pnpm install --frozen-lockfile`; there is no
`package-lock.json`) on **Node 22**. After installing, run `node scripts/build_keys.js` if
`utils/generatedKeyData.js` is missing or `keys/` changed (also runs via `prebuild` on deploy).
```

## 3. "Local dev server" — replace the section body

```markdown
### Local dev server

One command, non-interactive, isolated storage:

```bash
npm run dev          # starts the Worker detached, waits for /status, prints WORKER_URL=http://127.0.0.1:<port>
npm run dev:status   # pid, port, uptime, live /status
npm run dev:logs 50
npm run dev:stop     # stops only the tree it started (persistent storage kept)
npm run dev:reset    # stop + wipe storage + start
```

- Port: `PORT` pins one; otherwise the first free port in 8890–8898. Storage under `.wrangler/dev/<env>/`.
- Independent concurrent environments: `DEV_ENV=b npm run dev` (own port, storage, pid file, log).
- Ephemeral storage: `DEV_PERSIST=ephemeral` (deleted on stop).
- Health: `GET /status` → JSON with `kv_status: "working"`. Operator demo PIN: `1234`.
- Details: `docs/LOCAL-DEVELOPMENT.md`.

### Browser tests never default to production

`npx playwright test` **refuses to run** without `PLAYWRIGHT_BASE_URL`; a non-loopback host also
needs `PLAYWRIGHT_ALLOW_REMOTE=1`. The suite performs financial operations, so there is no default
target any more.

```bash
npm run test:e2e:local                       # isolated throwaway Worker + full suite + report
PLAYWRIGHT_BASE_URL=http://127.0.0.1:<port> npx playwright test tests/e2e/operator-ui.spec.ts
```

The Playwright-managed local server follows the base URL's port (never a hard-coded one) and local
runs stay at `workers: 1` (workerd deadlock under parallel DO load, issue #64).
```

## 4. "Tier 2c: Playwright E2E Tests" — replace the first bullet

Current: "Config: `playwright.config.ts` — baseURL: `https://boltcardpoc.psbt.me`". Replace with:

```markdown
- Config: `playwright.config.ts` — **fail-closed**: `PLAYWRIGHT_BASE_URL` must be set; loopback is
  allowed, any other host needs `PLAYWRIGHT_ALLOW_REMOTE=1` (the evidence pipeline sets both). Logic
  in `scripts/dev/playwright-target.mjs`, unit tests in `tests/dev/`.
```

## 5. "Optional (out of scope for default cloud setup)" — replace the Playwright bullet

Current: "Playwright (`npx playwright test`) — hits the public demo host by default". Replace with:

```markdown
- Playwright against a deployment — needs an explicit `PLAYWRIGHT_BASE_URL` and
  `PLAYWRIGHT_ALLOW_REMOTE=1`; local runs need neither deployment nor credentials
  (`npm run test:e2e:local`).
```

## 6. New pointer section — insert before "## Observability / Workers Logs policy"

```markdown
## Engineering campaign (2026-12)

Baseline measurements, architecture and test matrices, issue dispositions, security findings,
dependency decisions and readiness assessments live in `docs/engineering-campaign/` (start with
`README.md` and `STATUS.md`). Safety rule that outranks convenience: **a push to `main` deploys to
staging and production** — autonomous work lands on feature branches and the owner merges.
```

## Later additions

The final campaign report (`docs/engineering-campaign/FINAL-REPORT.md`) lists any further proposed
`AGENTS.md` changes that come out of later units.
