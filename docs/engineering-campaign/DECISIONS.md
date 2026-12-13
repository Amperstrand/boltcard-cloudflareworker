# DECISIONS — record of engineering decisions

Format: ID · decision · why · status. Decisions that belong to the owner are marked OWNER and are
never taken by the campaign.

## Process and safety

| ID | Decision | Why | Status |
|---|---|---|---|
| D-001 | All campaign work lands on `campaign/*` branches with a non-deploying trunk `campaign/integration`; a draft rollup PR to `main` is do-not-merge and the owner lands it. | A push to `main` auto-deploys to staging and production and publishes evidence. | active |
| D-002 | No deploy, no live smoke, no evidence publishing, no production requests from any campaign job. | Payment and authentication system; owner boundaries. | active |
| D-003 | Playwright is run only against an explicit loopback base URL on ports 8890–8898. | Default base URL is production and the suite performs top-ups and charges. 8787/8788/8899 belong to other projects. | active |
| D-004 | The campaign changes the Playwright default from production to fail-closed: unset base URL refuses to run; non-loopback hosts need an explicit opt-in. | "Default test commands must not be able to hit a live deployment." The owner's evidence pipeline keeps working by setting the base URL and the opt-in explicitly. | adopted — unit A1, integrated 6fd6ba1; the evidence pipeline sets both variables explicitly |
| D-005 | At most two lane workers run concurrently on this host. | ~2.5 GB free memory; the host is shared with the owner's other sessions. | active |
| D-006 | Orchestrator recovery uses a model-free watchdog cron keyed on a process heartbeat. | A lease failure already cost 4 h 21 m of the window. | active |
| D-007 | Synthetic virtual-card UIDs are prefixed by lane (`04B1..` A, `04B2..` B, `04B3..` C, `04B4..` D, `04B5..` E, `04B6..` F, `04C0..` event simulation). | Concurrent workstreams must never share card identities; synthetic cards stay distinguishable from real ones. | active |
| D-008 | Evidence stays local: `/root/handoffs/boltcard-campaign-2026-12/evidence/` (raw) and `docs/engineering-campaign/evidence/` (curated). | Publishing is out of scope; secrets and card identifiers must be redacted. | active |
| D-009 | Posture flags stay default-OFF and protocol compatibility is unchanged. Changing either needs an explicit migration proposal. | Existing documented production posture. | active |
| D-010 | Cryptographic truth is a published vector or an independent implementation, never the implementation under test. A discrepancy is proven against the spec before any code changes. | Anti-self-confirmation principle. | active |

## Toolchain

| ID | Decision | Why | Status |
|---|---|---|---|
| D-011 | pnpm with the frozen lockfile is the package manager; `npm ci` is not applicable. | There is no `package-lock.json`; CI uses pnpm. | active |
| D-012 | Node 22 is the reference runtime. | CI pins Node 22; `CONTRIBUTING.md` ("Node 18+") is stale. | active |
| D-013 | Cloudflare's own local runtime (wrangler dev / Miniflare / vitest-pool-workers) is retained; no homegrown Cloudflare mock replaces it. | Accuracy of the runtime is the point of the simulator. | active |
| D-014 | The `c` gate contract: an odd-length or non-hex `c` answers 400; an even-length `c` that is not 16 hex characters is refused with 403 by the normal validation path on every route. | Both answers are refusals and no 500 remains (units B2 and B2b). A strict 16-hex 400 gate would change three deliberately pinned tests (operator routes keep their 403 contract) with no security benefit. Decided by the orchestrator when unit B2b asked. | active |

## Process additions (second half of the campaign)

| ID | Decision | Why | Status |
|---|---|---|---|
| D-015 | Known-good advances only on a gate PASS with zero failed and zero flaky browser tests, recorded from the measured reports; a run with a flaky test is repeated on the same code before it counts. | One passing run carried a host network change on its first attempt; a flaky pass is not a clean pass. | active |
| D-016 | The fault suite is a permanent gate step; a fix that concerns a failure mode registers its scenario, and `FAULT_STRICT=1` asserts the documented outcome. | The suite sat red for 86 minutes without the gate noticing. | active |
| D-017 | A gate runs on an untouched tree: nothing edits the trunk worktree while a gate runs, and a run that overlapped an edit is not used as evidence. | It happened once; the gate was repeated on a clean tree. | active |
| D-018 | Every payment, authentication and deploy-adjacent change gets an independent review before it is called reviewed; a review's follow-ups become a named unit or a recorded open item. | Reviews found a medium or high item in most units they covered. | active |

## Settlement, claims and accounting

| ID | Decision | Why | Status |
|---|---|---|---|
| D-019 | Withdrawal claims are never deleted. A claim is filed under the key version that authenticated the tap (`tap_claims`), each key version has its own counter mark (`counter_marks`), and Durable Object `/reset` is retired. | Deleting claims on a proving activation opened a double-settlement window (C2d review M1) and erased a legitimate new-key claim (residual 8). Unit C3e, merged at f1df923. | active |
| D-020 | Operator top-up and POS charge are idempotent when the request carries a key; the operator pages generate one per submission and keep it across failed attempts; a request without a key keeps the old behaviour. | No protocol change for API clients, and the double application of a retried request (FAULT-FINDING-2) is closed where operators work. Units C3c and C3g. | active |
| D-021 | A lost or still-pending external outcome is recorded `unknown` (non-terminal), never `failed`; the transmitted marker is written before the node is called and a failed marker means no payment. | A payment that settled at the node was recorded like one never sent (FAULT-FINDING-3). Unit C3c. | active |
| D-022 | The lifecycle allow-list is enforced inside the Durable Object where the balance is written, not only in the handlers. | A card terminated between a handler's state check and its write could still be debited (FAULT-FINDING-6). Units C2c and C3c. | active |
| D-023 | Shift totals are appended records derived on read; a listing that stops at its page bound is logged and reported (`truncated: true`), never silent. | Concurrent top-ups lost an update (ledger F7), and the first fix could under-report without a signal. Unit C2b and the orchestrator (403fd0a). | active |
| D-024 | A bound limit that cannot be read fails closed: `MAX_TOPUP_AMOUNT` that is not a positive integer answers 500. | The strict parser had made a mistyped limit disappear (C2b review, finding 2). Orchestrator, 403fd0a. | active |
| D-025 | External payment adapters are pinned by contract tests against in-process fakes; a real node is used only through the opt-in local regtest lane (Docker, regtest). | Reproducible without credentials, and measured node behaviour where it matters. Unit B3. | active |
| D-026 | The CLN REST pay call has a 10 s timeout and records a timeout as `unknown`. The request carries `retry_for: 8` (never below one second): a documented but unmeasured trade-off, the owner's to revisit. | A hung call left a tap `paying` for ever, and an `AbortError` is not a `TypeError`. Units B3 and C3f; the cost is in `PAYMENT-INTENTS.md` section 5. | active; owner may revisit |
| D-028 | A review finding is adjudicated by a run before anything is fixed or recorded as open. | The review of C3f read a state restore as reopening settled taps (its M1); the restore case of `tests/integration/claimVersions.test.ts` shows the old tap refused, because a restored row counts as a claim for every version. Only the document was wrong. | active |
| D-029 | A browser-script mutation is judged on the served bundle: `static/js/exports.ts` is regenerated before the browser suite runs against the mutation. | A mutation of the source files alone left all four cases green (review of C3f, L8). | active |
| D-027 | OWNER: removing the read-only production smoke from pull requests, serialised pushes to `main`, the extra checks on the job that gates deploys, and a conditional `python3-yaml` install inside the production deploy job are posture changes that need the owner's approval before the merge to `main` (the full list is `evidence/E/CI-TIERS.md` section 6). | The campaign may edit CI but does not change the owner's posture unnoticed. Units E4 and E4b; review findings I1 and L4. | owner decision |
| D-030 | A change made by the orchestrator follows the lane rule: one commit and a stamped red log per follow-up, and it gets its own independent review before it is called reviewed. | Three follow-ups shared one commit and left an empty green log; the review of that commit found the first fix accepted `host:port` (its M1, L2). | active |
| D-031 | The CLN REST settlement call sets `redirect: "manual"` and treats any 3xx response as `unknown` (`500 "Payment request failed"`, marker kept). | Following 307/308 redirects could forward the `Rune` header to another origin, and a redirect is not an answer from the node (C3FR-12). In workerd, `redirect: "manual"` returns the real 3xx status (never an opaque redirect). Units C5w, C5b. | active |
| D-032 | On CLN REST, any non-2xx response whose body cannot be read (`responseBody === null`) or is not the node's JSON-RPC error object (an object with a finite numeric `code` and a string `message`) is recorded `unknown` with the transmitted marker kept; only a non-2xx carrying that JSON-RPC error object is recorded `failed`. An intermediary that answers with that same shape — a numeric `code` and a string `message` (for example a flattened JSON-RPC error or a gateway that serialises its own status) — is still recorded `failed`, because the Worker has nothing else to go on. Wallet replies stay unchanged (`500 "Payment request failed"` when unreadable; upstream status otherwise). | Reverse proxies, Cloudflare origin errors (520/522/524 HTML), API gateways (`{"message":"..."}`), or an unreadable 500 cannot prove the node did not pay (C3FR-4); `F-EXT-06` retargeted accordingly. Units C5w, C5b. | active |
| D-033 | The CLN REST `FETCH_TIMEOUT_MS` bound covers both the response headers and reading the response body; a stalled body stream aborts into `500 "Payment request failed"` with tap `unknown` and marker kept. | Clearing the timer on headers left a node that sends headers and stalls unbounded (C3FR-5). Proven at the unit tier with a stalled `ReadableStream`. Unit C5w. | active |
| D-034 | Proxy (`handlers/proxyHandler.ts`) and Cashu (`handlers/proxyHandler.ts`, `handlers/balanceCheckHandler.ts`) enforce `FETCH_TIMEOUT_MS` across headers and body read and refuse redirects (`redirect: "manual"`). Transmitted marker, settled-invoice lookup, and `retry_for` do not apply to proxy or Cashu. | Neither adapter executes settlement or receives a `bolt11` invoice: both only relay step-1 LNURL-withdraw discovery (and Cashu balance check), while the wallet calls the downstream/lnforward callback directly with zero DO settlement state (C3FR-7). Unit C5w. | active |
| D-035 | Keep `/api/keys` reachable for the 104 per-card recovery UIDs and derive missing `K3`/`K4` from the matching bundled issuer key (`boltpoc-3` v1), refusing with `422` if an incomplete per-card entry matches no known issuer key; make `POST /api/identify-card` fall back to bundled issuer and per-card K1 scanning (reporting `legacy_family` metadata without raw keys) while keeping `ENABLE_PERCARD_FALLBACK` off on payment paths. | `ENABLE_PERCARD_FALLBACK` retired anonymous taps only; operator recovery/wipe links (`/api/keys?format=boltcard`, `POST /api/keys`) and `/api/identify-card` still serve legacy cards (`docs/research/PROXY-AND-LEGACY-CARDS.md`, section 4 notes 2–3). Fabricating `K3 = K1` and `K4 = K2` leaves chip slots 3 and 4 un-wiped on the 104 cards; matching the issuer derivation yields all five true keys while keeping payment-path posture unchanged (unit C7w; open exposure recorded as `OWNER-14`). | active |
| D-036 | A withdrawal refuses a windowed-MAC card at step 1 only behind `REFUSE_WINDOWED_MAC` (default OFF), and the refusal asks the callback's own check with the callback's inputs, so step 1 and the callback cannot disagree about a tap. | Step 1 accepting what the `k1 = c` callback must refuse is the defect under either choice the owner has (issue #132); refusing by default would take that decision for the owner. | active; the default is the owner's decision (issue #132) |

## Lane decisions

Lane-level adopt/reject decisions (dependencies, libraries, patterns) are recorded in the pull
request that makes the change and summarised here once integrated.
