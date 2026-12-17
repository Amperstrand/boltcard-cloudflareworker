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

### 7. New paragraph under "Boltcard line canon (cross-repo)" — unit W4-U2, 2026-12-14; awaits the owner

Unit W4-U2 wrote this paragraph into `AGENTS.md` in pull request #169. The review of that pull
request asked that the hunk wait for the owner's approval, so the fix lane (U2B) withdrew it
from the pull request and it stands here instead. It goes at the end of the section "Boltcard
line canon (cross-repo)", after the paragraph "The vertical test rig contract". Its statements
about the three documents are held by `tests/journeys/ecosystemDocs.test.ts` and were re-read
on 2026-12-14; read it again before applying it if the documents have changed since.

```markdown
**Cross-project map, stories and matrix (unit W4-U2, 2026-12-14):** `docs/engineering-campaign/ecosystem/` holds the line's map ([`ECOSYSTEM-MAP.md`](docs/engineering-campaign/ecosystem/ECOSYSTEM-MAP.md): the projects on record, each with its role, licence, hardware and test assets, read from the sibling checkouts and cited as `repo:path:line`; those left out are named there), the stories that cross a project boundary ([`USER-STORIES-ECOSYSTEM.md`](docs/engineering-campaign/ecosystem/USER-STORIES-ECOSYSTEM.md), prefix `ECO-`) and the story × executor table ([`E2E-MATRIX.md`](docs/engineering-campaign/ecosystem/E2E-MATRIX.md)). The executable stories are the legs of `tests/journeys/ecosystem.json`: one card is programmed as the reference programmer programs it, taps, is verified, and settles against the stub Cashu backend and then the stub Lightning node (`tests/journeys/ecosystemJourney.test.ts` on the node tier, `tests/integration/ecosystemJourney.test.ts` through the real pipeline). Both must print the verdict recorded in `tests/journeys/ecosystemGolden.ts`; `ECOSYSTEM_RECORD=1` re-records it, and a recording is a decision — read the diff. The stubs answer on two hosts and refuse every other one, so the journey cannot reach a network. A leg that fails is reported `failed` and the legs after it `skipped`, never passed. Everything on the far side of a stub, and every hardware story, stays unproven until a by-hand run records it: extend the matrix before adding an executor. `ccid-firmware-rs` and `bolty-rs` are copyleft — design references and bench peers only; no source crosses from them into this repository.
```

### 8. The sentence on page scripts in the build-and-lint section — lane 170 (window 6), 2026-12-15; awaits the owner

Lane 170 wrote this into `AGENTS.md` in pull request #195 (issue #170: a changed page script reaches a browser that
loaded the page before). The coordinator returned the file to `main`'s wording before the review, because
`AGENTS.md` is reserved for the owner's approval, and the change stands here instead. It replaces the sentence of the
paragraph that describes `npm run lint` and `lint:build-info`, from the words that describe the deferred assets to the
end of the serving policy. Its statements are held by `tests/staticScriptAddressing.test.ts`,
`tests/staticScriptCachePolicy.test.ts` and `tests/documentCachePolicy.test.ts`; read those again before applying it
if the code has changed since.

```markdown
- **Cache busting**: `staticScript("file.js")` from `utils/rawTemplate.ts`, with `{ defer: false }` for the two shell scripts that are not deferred; `staticJsUrl("file.js")` is the only place a `/static/js/` address is spelled (`/static/js/<file>?v=<content hash>`); `TAILWIND_CSS_HASH` for the stylesheet — enforced by `lint:static-script` CI check, which refuses a hand-built `src="/static/js/…"` in `templates/`, `handlers/` and `routes/`. Serving policy: a script is `immutable` only under the address that carries its own hash; under a bare address or another version the Worker sends the same bytes with `public, max-age=0` (`static/js/registry.ts`); a `text/html` answer that carries no policy is sent with `Cache-Control: no-cache` (`withDocumentCachePolicy` in `index.ts`; the `no-store` of operator and cardholder routes is unchanged); the request log names a `/static/` request with its query and every other path by its pathname. Held by `tests/staticScriptAddressing.test.ts`, `tests/staticScriptCachePolicy.test.ts`, `tests/documentCachePolicy.test.ts`, `tests/requestLog.test.ts`, `tests/serviceWorkerScriptCache.test.ts` and `tests/e2e/script-versioning.spec.ts`
`npm run lint` includes `lint:build-info`, which fails when a hash or body in `static/js/exports.ts` no longer matches the file in `static/js/`, or when `utils/buildInfo.ts` hardcodes a commit SHA (it must read the build-time `__BUILD_REVISION__`; the deploy script injects it). If it fails on an asset, run `node scripts/sync-js-exports.mjs` (do **not** add this to the VM update script). `npm run dev` does not run that sync either: after a change to a file in `static/js/`, run `node scripts/sync-js-exports.mjs` and restart the local Worker, or it still serves the previous bytes under the previous hash.
```

### 9. The lint sentence in the build-and-lint section — branch `w7/ext-a-toolchain-arch-deadcode`, 2026-12-17; applied

**Status (2026-12-17).** Applied with #223's follow-ups (branch `chore/ext-a-followups`), at the owner's instruction to work through all of the campaign's work; nothing of this proposal is still standing.

An external agent's modernization campaign of 2026-12-16 wrote this sentence into `AGENTS.md` in its copy of the tree. The campaign's coordinator carried the change it describes into a pull request (the architecture rules under `npm run lint:arch`) and, `AGENTS.md` being reserved for the owner's approval, kept the file at `main`'s wording; the sentence stood here until then. It replaces the line of the build-and-lint section that describes what `npm run lint` includes. Its statements are held by `package.json` (`lint`, `lint:arch`) and `.dependency-cruiser.cjs`; read those again before applying it if they have changed.

```markdown
- Lint: `npm run lint` (innerHTML zero-tolerance + staticScript enforcement + build-info + Playwright `testMatch` audit + dependency-cruiser architecture rules)
```

### 10. The rest of the campaign's `AGENTS.md` text: a renamed heading, two run lines, three bullets — 2026-12-17; applied

**Status (2026-12-17).** Applied in #225, at the owner's instruction to work through all of the campaign's
work: the ecosystem browser executor bullet (rewritten, since the independent review of #225 changed what it
describes) and the clause on the E2E-coverage line. Applied in #224: the `CardStore` bullet (rewritten too:
the review of #224 removed the HTTP fallback that the campaign's text described). Applied with #223's follow-ups
(branch `chore/ext-a-followups`): the renamed heading, the two run lines and the architecture-rules bullet — the
bullet rewritten to what the rules enforce since that change (the `replayProtection.ts` barrel counts as the card
domain; four modules are exempt by name). Nothing of this proposal is still standing.

Proposal 9 quoted one line of what the external agent's modernization campaign of 2026-12-16 wrote into `AGENTS.md`. This entry carries the rest, so the whole change sits in one place. Since #223 landed (branch `w7/ext-a-toolchain-arch-deadcode`), `AGENTS.md` on `main` names the retired test package in a section heading and in two run lines: the three renames below are corrections of fact, not new policy. The three bullets are new statements; each names the pull request that holds the code it describes. The campaign placed them immediately before the existing E2E-coverage bullet.

The renamed lines, true on `main` since #223:

```markdown
### @cloudflare/vitest-plugin
- Run: `npm run test:do` (Vitest, `@cloudflare/vitest-plugin` with real SQLite)
- Run: `npm run test:integration` (Vitest, `@cloudflare/vitest-plugin`, full Worker pipeline)
```

The new bullets, in the campaign's order: the first describes the browser executor (branch `w7/ext-b-ecosystem-browser-executor`, the pull request that follows #223); the second the architecture rules (#223, landed); the third the `CardStore` seam (#224):

```markdown
- **ECO browser executor**: `npm run test:e2e:ecosystem` (`node scripts/dev/ecosystem-browser.mjs`) runs the ecosystem journey (ECO-03/04/05) in the browser tier on wrangler `createTestHarness()` — the Worker runs in the test process and its outbound fetches route through the process `fetch`, where `makeStubbedBackends()` answers; the verdict must equal the node-tier golden digest, and the stubs' own record must show both stand-ins served the Worker and that no other host was asked. The spec (`tests/e2e/ecosystem.spec.ts`) skips itself unless `ECOSYSTEM_BROWSER=1`. The runner is green only on its JSON report (one passed, none skipped, none flaky; tier `ecosystem-browser` in `scripts/ci/skip-allowlist.json`). `scripts/dev/harness-outbound-probe.mjs`, run by the unit tier, holds the wrangler property the executor rests on. CI reaches it only by hand: `ci-ecosystem-browser.yml`, inside a network namespace with no network (decision M-001).
- **Architecture rules**: `npm run lint` ends with `lint:arch` (dependency-cruiser, `.dependency-cruiser.cjs`): browser code may not import Worker internals, DO/card stay below the HTTP layer, utils is a leaf layer, templates never reach storage, no cycles, no orphans. Baseline: `npm run arch:baseline`.
- **CardStore seam**: `card/cardStore.ts` is the application-facing seam over the card Durable Object. `CardStore` is what a caller may use: `getBalance` answers `null` for a card with no row and throws for any failure — a missing binding, a stub without the method, a rejected call — never a zero balance. `rpcCardStore` meets it through the typed Durable Object RPC (`CardReplayStore.getBalanceRpc`, listed in `CardReplayRpc`); `httpCardStore` is the facade read as deployed (zero for an absent card, an absent binding or an error answer; a call that throws rejects) and is not a `CardStore`; nothing falls back from one to the other. No production caller uses either store yet, and writes stay on the HTTP routes (M-007).
```

The existing E2E-coverage bullet also changed: the campaign appended one clause to it, about this spec's skip. Its full line as the campaign wrote it:

```markdown
- **E2E coverage is not optional**: every user-visible feature (new page, new UI section, new endpoint driving UI) ships with Playwright coverage in `tests/e2e/` — auth protection + API shape + UI render parity with the API — and the spec file must be added to `testMatch` in `playwright.config.ts` (it is an allowlist; unlisted specs silently never run, enforced by `lint:testmatch`; `ecosystem.spec.ts` is listed but skips itself unless `ECOSYSTEM_BROWSER=1`)
```

The lint line is proposal 9. The code these sentences describe may have moved on since; read the files each sentence names before applying it.
