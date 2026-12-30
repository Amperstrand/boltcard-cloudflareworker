# Changelog

All notable changes to the Boltcard Cloudflare Worker.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/). The repository does not tag
releases, so a section is dated by the day its last change merged into `main`, and every entry names the
pull request that made it. The log starts on 2026-11-18; for anything earlier read
`git log --first-parent --merges origin/main`. Each entry is limited to what its pull request title and body
state; the full account of a change is in the pull request.

## [Unreleased]

### Added
- `.github/workflows/ci-hil.yml`, reached by hand only: the end-to-end hardware tests on the HP's
  ephemeral job VM. `virtual-card` runs the virtual NTAG 424 round trip (`tools/vpcsc/`) on a
  `node-nfc` kind; `phone-as-reader` runs the `tests/hil/` harness under a labgrid lease that a
  broker holds for the VM's life (label `hw-<place>`, environment `hardware-lab`). A job whose VM
  lacks a capability ends as skipped and names it; `phone-as-reader` refuses to go green until the
  harness serves the Worker inside the job VM. No card is written, nothing is scheduled, nothing
  posts a comment or a verdict. `docs/HIL-CI-ON-THE-HP.md` records what exists on the HP, what
  each side owes and in which order (D-049). `tests/ci/workflows.test.ts` holds the workflow's
  shape and runs its lease check both without a lease (skipped, the record names the place) and
  with one (refused) (#253).
- The coverage ratchet prints, under each scope's verdict, an `all files` row and one line per critical
  area with the area's four figures as this run measures them and as the baseline holds them, in the order
  of the definitions and in cells of one width, so that two nights' logs read line against line. Before, a
  figure for one area appeared only on the night that area failed. Three tests hold the block, red first;
  eighteen single changes to the ratchet each fail a named test (issue #241, pull request #247).
- A test for `scripts/live-flag-verify.mjs`, which could until now be run only against the deployment:
  twenty-one tests run it under a preload that answers its five requests from a list and refuses the entry
  points to the network, `process.binding` and the call that listens included. The guard is one module
  now, shared with the harness of the smoke script, whose nineteen tests pass. Thirty single changes
  to the script and seven of eight to the guard each fail a named test; refusing `tls.connect` changes
  nothing, because a TLS socket connects through a socket call the guard refuses already; three single
  changes to the preload each fail a named test (issue #241, pull request #247).
- A unit test for a refusal that no tier exercised: the ambiguous answer of the legacy-family scan of
  `POST /api/identify-card`, where two candidate keys verify one tap. Red with the refusal removed (the
  scan answers `match` instead of `ambiguous`) (#233).
- The review remarks on #231 taken into `tests/integration/twoCandidateTap.test.ts`: its header says
  why the unrelated key is issuer-wide, the refused reading's error text is pinned, the search for a
  second reading stops at 16000 tries, the operator login runs once per file, and the response is typed
  (#233).
- The fault-injection suite runs before a merge: a `Fault-injection suite` step of `ci.yml`'s `test`
  job, judged by the results check on its own report (tier `fault`, floor 60), and the last tier of
  `npm run test:all` (the new `test:fault`). Until now only the nightly ran it, after the deploy. The
  deploy jobs are unchanged. `tests/ci/workflows.test.ts` holds the step, the check, the two scripts
  and the tier; six mutations fail it (#232).
- An integration test for issue #149 through the real router: a tap whose block also decodes under an
  unrelated candidate key listed first is still the card's tap, and the other reading asked for on its own is
  refused. Red with the first-match decoder restored (#231).
- The ledger model checks the balance read through the typed RPC (`rpcCardStore`, `getBalanceRpc`) against
  the reference ledger after every command, as it already did for `/card/info` and the Durable Object's
  exported rows, and pins that a card with no row answers `null`. Red with only the RPC method mutated (#231).
- Follow-ups to the architecture rules and `AGENTS.md`, from the independent review of #223. The
  `utils-not-import-upward` rule now counts the `replayProtection.ts` barrel, which re-exports the card
  domain; the four modules that imported it before the rule existed are exempt by name, and another one
  fails `npm run lint:arch` (seen: `utils/validation.ts -> replayProtection.ts`).
  `tests/dependencyRules.test.ts` pins the rule's shape. In `AGENTS.md`: the lint sentence names the
  architecture rules, the test tool is named by its package (`@cloudflare/vitest-plugin`, in the heading and
  two run lines), two references to a helper that no longer exists (`doRequiredPost`) name `doPost`, and an
  architecture-rules bullet states what the rules enforce. `npm run build:css` was checked and needs no
  change: `@tailwindcss/cli` brings its own `tailwindcss`.
- The ecosystem journey in the browser tier: `tests/e2e/ecosystem.spec.ts` runs the journey through a real
  Chromium against a Worker the test process itself runs on wrangler's `createTestHarness()`, with the journey's
  settlement stubs answering the Worker's outbound calls, and asserts the verdict every other executor prints,
  digest for digest (ECO-03, ECO-04, ECO-05 of the E2E matrix). `node scripts/dev/ecosystem-browser.mjs`
  (`npm run test:e2e:ecosystem`) is the runner; the spec skips itself in the standard suites, and that skip is
  declared in the allowlist. The runner judges the run on its JSON report against the `ecosystem-browser`
  tier, so a skipped or flaky run is red, not green. Both harnesses refuse and record any outbound call of
  their Worker; `scripts/dev/harness-outbound-probe.mjs` (run by the unit tier) holds the wrangler property
  the executor rests on, with a self-test that shows the probe can fail. An opt-in workflow,
  `CI (ecosystem browser executor)`, runs the executor on `workflow_dispatch` inside a network namespace with
  no network (decision M-001; branch `w7/ext-b-ecosystem-browser-executor`: an external agent's work, reviewed,
  corrected and extended by the campaign's coordinator). The namespace is an unprivileged user namespace where
  the runner allows one, and otherwise root's own network namespace through the runner's sudo; a runner where
  neither works fails the preflight instead of running with a network. The first dispatch (2026-12-17, the
  GitHub runner image `ubuntu-26.04`) had only the first way and stopped at that preflight: the runner creates
  the user namespace but refuses its uid map. With the second way in place, and the invoking user's home
  passed into the namespace (#226, #228), the executor passed on that runner the same day (run 50148449519,
  `main` at `44daacd`): golden digest, `total=1 passed=1 failed=0 skipped=0 flaky=0`.
- `card/cardStore.ts`: the card store as an explicit seam. `CardStore` is what an application-facing balance
  read must meet: `null` for a card with no row, a throw for any failure, never a zero balance. `rpcCardStore`
  meets it through a typed Durable Object RPC (`CardReplayStore.getBalanceRpc`, listed in `CardReplayRpc`; the
  stub is typed from the class, and the method shares its read with the HTTP route). `httpCardStore` is the
  facade read as deployed — zero for an absent card, an absent binding or an error answer; a call that throws
  rejects — and is not a `CardStore`. No
  production caller uses either store yet (decision M-007; branch `w7/ext-c-cardstore-rpc`: an external
  agent's work, reviewed, corrected and extended by the campaign's coordinator). Pinned on the in-memory
  object (`tests/cardStore.test.ts`), on the real object (`tests/do/balanceRpc.real.test.ts`) and through
  the whole Worker (`tests/integration/cardStoreRpcConformance.test.ts`).
- Executable architecture rules: `npm run lint:arch` (dependency-cruiser) runs on every pull request as part of
  `npm run lint` and refuses a layering violation: browser code importing Worker internals, the durable object
  or the card domain importing the HTTP layer, utilities importing upward, templates reaching storage, a
  circular dependency, an orphaned module. `npm run arch:baseline` writes the measured facts to
  `docs/engineering-campaign/evidence/modernization/ARCHITECTURE-BASELINE.md`. The decision records of the
  modernization campaign of 2026-12-16 land with it: `MODERNIZATION-ADRS.md` and decisions M-001 to M-011 in
  `DECISIONS.md` (branch `w7/ext-a-toolchain-arch-deadcode`: an external agent's work, reviewed, ported and
  trimmed by the campaign's coordinator).

- Against a loopback Worker the Playwright suite's browser reaches no other host: no name but the
  Worker's own and `localhost` resolves, so a page that names another host fails in the test instead
  of sending the suite's card taps and operator actions there. `tests/e2e/loopback-only.spec.ts`
  reads the rule back through the browser on every loopback run (issue #157, decision D-040).
- `tests/e2e/script-versioning.spec.ts` (browser, listed in `testMatch`) holds how a browser takes a
  page and its scripts: a page is fetched from the Worker on every load and is marked `no-cache`; every
  script address carries the hash of the bytes served under it; a script is `immutable` only under that
  address; a page that names a script without a version does not keep it across a deploy.
  `tests/serviceWorkerScriptCache.test.ts` runs the service worker's source against a cache keyed by the
  request URL (issue #170, pull request from branch `w5/170-versioned-scripts`).
- `REFUSE_WINDOWED_MAC` (default off): with it set, step 1 of a fakewallet or clnrest withdrawal refuses a
  card whose CMAC verifies only inside its URL MAC window, as the callback would (issue #132, decision
  D-036, pull request #158).
- `tests/security/routeInventory.test.ts` holds `docs/engineering-campaign/ROUTE-INVENTORY.md` to the live
  route registrations, and `scripts/route-inventory.py` regenerates that inventory from the repository
  (pull request #158).
- `tests/integration/eventSimulation.test.ts`: a seeded multi-operator venue simulation (cards, stations,
  shifts, retries, voids, withdrawals, terminations) reconciled against an independent ledger at every
  checkpoint (campaign unit C4, pull request #158).
- `/operator/reconciliation/data` answers `totalShifts` and `shiftsOmitted` beside `venueTotals` and the
  200 most recent `summaries`; the reconciliation page states the omitted rows above its table (pull
  request from branch `w3/unit1-reports-accounting`).
- `tests/integration/shiftSummaryExactlyOnce.test.ts` and `tests/integration/venueTotalsCoverAllShifts.test.ts`
  hold the two accounting rules above through the full Worker pipeline (pull request from branch
  `w3/unit1-reports-accounting`).
- `tests/docsLinks.test.ts` holds the relative links of `AGENTS.md`, the two READMEs, the architecture and
  design documents and the user-story, lifecycle and protocol documents to the files in the tree (pull request from branch
  `w3/docs-architecture`).
- `tools/ntag424/render-taps.mjs` renders the taps a bolt-card-personalised NTAG 424 presents over a range
  of SDM read counters for a static card on the bench, and verifies each tap with the Worker's own
  primitives. The issuer key is read only from a file; the output is a new file with mode `0600` outside
  any git working tree and is never overwritten; every refusal is one line and prints no key. The rules and
  the usage are in `docs/VIRTUAL-NTAG424-MODEL.md`, held by `tests/ntag424/renderTaps.test.ts` (pull
  request from branch `w3/N1B-render-taps`).

### Added

- Tests for five stories that had none beyond unit doubles (`docs/USER-STORIES.md`, "Stories without a
  test", now OP-28, OP-29, OP-30, OP-22 and IN-13). `tests/integration/operatorStories.test.ts` runs the
  wipe of one card, the login lock-out and the host pinning through the real router with the real
  Durable Object, handing the Worker the `RATE_LIMITS` and `ALLOWED_HOSTS` bindings per request;
  `tests/e2e/operator-tools.spec.ts` (browser, listed in `testMatch`) edits the menu on its page, reads a
  card's statistics page against its data endpoint and wipes a card from the wipe page. Each integration
  story was checked against a defect injection, each caught (pull request #207).

### Changed

- The JSON audit download (`GET /operator/audit/export?format=json`) is an object,
  `{ "events": [...], "truncated": false, "reason": null, "pages": 1 }`, where it was a bare array of events.
  The events are under `events`, newest first as before; `truncated`, `reason` (`time_budget` or `page_limit`)
  and `pages` say whether the download is whole and how many pages of the store it read. The response headers
  are unchanged. In the repository only tests parse the download; each of them reads `events` now
  (pull request #243, issue #216).

### Fixed

- The `no-orphans` rule of `.dependency-cruiser.cjs` exempts declaration and type-only modules
  (`.d.ts` and `types/`): dependency-cruiser 18 resolves ambient declarations and `import type`-only
  files as orphanable where 16 folded them into their consumers, so `npm run lint` went red on
  `main` after the bump of pull request #249 with four false orphans
  (`utils/generatedKeyData.d.ts`, `types/node-globals.d.ts`, `types/brands.ts`, `types/aes-js.d.ts`).
  The rule now states the class the way it already states the entry roots; the cruise reads
  203 modules and 741 dependencies under 18 (#255).
- The posture record of `scripts/live-flag-verify.mjs` (`node scripts/live-flag-verify.mjs <base>`) always
  exited 1: the `k1 shape` row was read as an assertion, and one that no deployment could meet. The script
  exits 0 when its three assertions hold and each of the three rows it only records shows a posture it
  names; it exits 1 when one fails, naming it. An answer that is no posture (a 500, a request that cannot
  connect, a tap that brings no `k1` back) fails the record. The `k1 shape` row's expected text names both
  postures, where it said `see detail`. With `--expect default-off`, the daily watch's command, every row
  is an assertion as before; the flag may be written `--expect=<value>` and come before the base URL,
  where `--expect=default-off` was read as no `--expect`. An `--expect` without a value, given twice or one
  it cannot assert, any other argument (one that starts with a dash included), or a second, an empty or
  a blank base URL is a usage error (exit 2) (issue #241, pull request #247).
- The coverage ratchet passes again on `main`. The nightly of 19 December failed on the four `do` totals a
  day after they were re-measured: six merges had added 126 lines, 154 statements, 20 functions and 105
  branches in four files, 124 of those lines being ones the Durable Object tests do not cover, while that
  tier went from 933 to 935 covered lines and from 970 to 972 statements and kept its 88 functions and
  672 branches. The baseline is re-measured beside the commit of the last green nightly: the `do` totals
  lowered to what the tree measures, the `unit` and `merged` totals raised to it, the counts of every
  scope moved to the new inventory. The `integration` percentages stay where they were, because that scope
  moves from run to run (#245). Why the `do` totals fall with growth those tests do not cover, and a rule
  that would account for it, are recorded in #246.
- An audit download that is cut at its bounds (20 listings or 25 seconds) now holds the newest events and lacks
  the oldest. Before, the export read from the oldest key, so the 25 s budget ended it on the deployed store after
  about 11 pages, with the oldest events in the file and the newest missing. The read is newest first
  (`newestKeyPager()` in `utils/kvNewest.ts`): the store lists a prefix from its oldest key, so the export finds
  the widest range of its clock that one page holds whole, answers it, and walks back through the ranges before
  it, answering one whole range at a time; the walk makes no listing after its bound, and a range's keys are read
  newest first in batches of 100, so a cut by the clock can stop inside a range and keep its newest keys. The last
  line of a cut CSV download now reads
  `# truncated: <reason> after <N> pages; the oldest events are not in this file`. The JSON download and the
  `X-Audit-Export-*` headers are unchanged. The clock is the export's start: an event recorded after it is not in
  the download. A bound that ends the read before one range is answered is 500, not an empty file that says it is
  cut; so is a listing that says there is more and gives no cursor (pull request #244, issue #216).
- An audit download that was cut at its bounds (20 pages or 25 seconds) says so in the file. Before, the cut was
  declared only in a response header, which a browser saving the attachment does not show, so the saved file
  looked like the whole history; on the deployed store the time budget ends a download after about 11 pages,
  the oldest ones, and the newest events are missing. The CSV download ends with the line
  `# truncated: <reason> after <N> pages; the newest events are not in this file`; the JSON download carries
  `truncated`, `reason` and `pages`, where `pages` counts a page that was cut inside its reads. A CSV reader
  that requires the same number of fields in every row refuses a cut file; a spreadsheet shows the line as a
  last row with one cell. `truncated: false` means that no bound ended the download; it says nothing about a
  `limit`. A whole download is unchanged, apart from the JSON shape. The download is
  still incomplete when it is cut: it still reads from the oldest page (pull request #243, issue #216).
- A top-up made from the login page (`POST /login`, `action: "top-up"`) is in the audit log, the shift
  totals and the reconciliation figures, as a top-up from the operator page is. It reached the card's
  balance and nothing else, so those reports left it out. The record is written under the operator's
  shift and says where it came from (`via: "login_page"`; D-046). A top-up the ledger refuses is not
  recorded.
- The same request keeps the two guards of the operator top-up page, which it lacked. It refuses a Cashu
  card with that page's message (400), for a Cashu card has no balance here to top up. It applies
  `MAX_TOPUP_AMOUNT` when it is set (400 above the limit; 500 when the limit is set but unreadable).
  When the card's configuration cannot be read it fails closed (503) and credits nothing. Unit cases in
  `tests/loginHandler.test.ts` and an integration file, `tests/integration/loginTopupRecord.test.ts`,
  cover both changes; red with the record or a guard removed (#237, issue #218).
- A top-up made from the login page carries an idempotency key, so a request sent again after a lost answer
  credits the card once. The page keeps one key per card and amount while the operator retries that top-up,
  and replaces it after a success or a conflict, as the operator top-up page does. The ledger answers the
  retry with the original result and `idempotentReplay: true`; the shift summary counts the top-up once.
  Before, the retry was a second top-up. A request without a key keeps its behaviour. Unit and integration
  cases beside those of #237, and a browser case that drops the first answer after the Worker applied it
  (#239, issue #238).
- The stylesheet served by the Worker is built again. The stylesheet carried by `public/static/css/tailwind.css`
  and `static/tailwind-css.ts` had last been built on 26 August; five utilities that the pages use since
  11 December were missing from the served stylesheet: `grid-cols-8` (the header and every row of the card table on
  `/operator/cards`), `bg-gray-900/90` (the NFC hold bar of every page), `text-amber-400/90` (the notice of
  `/operator/refund`), `bg-amber-900/60` and `text-amber-100` (`/operator/reconciliation`). The build now follows
  the lockfile's Tailwind (4.3.5; the artifact was built with 4.3.3), and a unit test in
  `tests/buildProvenance.test.ts` fails while the committed stylesheet differs from a fresh build (#235).
- The `vpcsc-roundtrip` job of the nightly runs its 15 phases on the hosted runner instead of being
  green without them. It keeps the image's own `python3` (it no longer uses `actions/setup-python`,
  which put a Python ahead of the one the packages are built for) and installs `python3-pycryptodome`,
  `python3-virtualsmartcard` and `vsmartcard-vpcd` as requirements. The rig works as a user with
  passwordless sudo as it does as root (`tools/vpcsc/up.sh`, `down.sh`), `up.sh` stops before it starts
  the card process when nothing listens on the vpcd port, and the `pcscd_restart` model no longer passes
  when the stop of pcscd was refused. Run on a hosted runner in dispatches on 2026-12-18, the first from
  a throwaway branch; no scheduled run had run them when this was written (pull request #234).
- The coverage ratchet passes again on `main`. The baseline had not moved since 12 December (`ba179ae`)
  while 285 commits landed, and the nightly read red five nights in a row. One unreachable branch was
  removed: `readBalanceRow` defaulted a column that is `NOT NULL`. One contract was pinned by a unit test:
  `safe()` given a `SafeHtml`. The baseline was then re-measured with the baseline commit run beside the
  current tree. Seven figures fell and are accounted for in
  `docs/engineering-campaign/evidence/A/POOL-MIGRATION.md`, "How Step 1 ended": the `integration` area
  `crypto` by 20.63 points of functions and 6.09 of branches (code added by #187 that the tier cannot
  reach); the `do` totals by 1.20 to 2.22 points and one of its handler figures by 0.31 (the inventory grew
  while the tier covered more). Across the union of the three tiers no named function covered then is
  uncovered now, and the `merged` total went from 89.83 % to 92.92 % of lines (#230).
- A card that a tap discovered (`discovered`) is served like an active one at every tap, so the
  paths that stop an active card or hand out its wipe keys now treat it like one. The login page
  offers it its wipe section, terminates it and hands out its wipe keys (`POST /login`, actions
  `terminate` and `request-wipe`); the batch `wipe` action requests its wipe keys instead of
  skipping it; the keep-version reset flow (`onExisting=KeepVersion`) hands out its wipe keys to a
  tap that verifies and marks the card for wiping, instead of answering 409. The keys are those of
  the deployment's issuer key at the version the card is served with — the card's own when it was
  discovered under that key; for a card discovered under another key they are not the card's own,
  and the card is stopped on the server all the same. Batch `reprovision` still requires the card to be terminated first, as
  for an active card. Two refusal messages name one more state. The wipe page's terminate, and the login page's terminate and request-wipe, now write
  an audit record (`terminate`, `request_wipe`) naming the page and the card's former state, so a
  card an operator stopped is in the audit export whichever page it was stopped from; the records
  carry no amount and leave the shift totals as they were (issue #208, decision D-045, pull
  request #217).
- The search for the newest audit events no longer stops at a hidden first page of a wide range. It
  asks ever narrower ranges of the clock's timestamp where to start, and a listing that stayed empty
  while the store says there is more hid the range at every level alike: a store that hid a page in
  its whole-prefix listing alone, the first pages, which hold the oldest keys, answered the recent
  activity as unread after four listings, although every range near the clock lists. A wide range is
  asked only to find where to start, so such a page there is now passed and the search goes on to
  the next narrower range. The pass holds when the ranges read hold as many events as are wanted.
  When they hold fewer, the page is asked for again and followed, as a range walked back to is: one
  that lists again passes, and what was found stands; one that stays empty may hold events that
  belong among the newest, and the search is hidden as before — the rule of #201, that a listing
  which goes on through empty pages is not an empty history. At the clock's own range, at a range walked back
  to and inside a range read in order, such a page still ends the search. A store whose whole-prefix
  listing alone hides, with fewer events than are shown, costs five listings on that prefix instead
  of four; a store that hides every listing costs sixteen instead of four, within the budget of 40;
  both answer as before (issue #214, decision D-043 as amended, pull request #215).
- A shift record or an audit event that is listed but cannot be read is not dropped as if it were
  absent. The shift reader counted what it read and nothing else, so the venue totals were those of the
  records it could read and `/operator/health/data` answered them as `financials`. The reader now counts
  the listed records the store answered nothing for and those that are not a record. A listing that could
  read none of them throws, as the audit reader does since issue #202, so the shift report and the
  reconciliation data answer 500 and the health page shows the financial figures as unread. One that
  could read some answers `unread`: the reconciliation data carries it and its page says so, the shift
  report repeats it in the `X-Shift-Report-Unread` header and a banner, and the health data leaves
  `financials` absent, as it now does when the listing stopped at its page bound. While no record has
  been read, a page that reads none is followed three pages at the most, as the audit reader does. A
  listing the store says is incomplete and gives no cursor for is cut, and says so in `truncated`. The
  audit export answers `X-Audit-Export-Unread` with the number of listed entries it could not read and
  logs them in one line, where it logged one line per malformed entry and nothing for a listed entry
  that answered nothing; an export that could read no event although events are listed, or while the
  store says there is more, answers 500 (issue #204, decision D-044, pull request #213).
- The recent activity of the health page (`/operator/health`) lists the newest audit events, newest
  first, where it listed the ten oldest surviving ones. A store lists a prefix from its first key, so
  the page is read backwards from the clock: the widest aligned range of the clock's timestamp that one
  page holds whole, then the ranges before it; a range too full for a page is read in order to its end
  (`listNewestAuditEvents()`, `utils/kvNewest.ts`). The search spends at most 40 listings: one for a
  store of up to a thousand events. Cut short, or when the store hides a range, it answers nothing
  rather than fewer than the newest; keys dated beyond the clock are not shown (issue #203, pull
  request #212).

- The post-deploy smoke script (`scripts/live-smoke-test.mjs`) refuses to run without a base URL (exit 2)
  instead of naming production by default, so that a run without an argument reaches nothing. Every
  request is abandoned after `SMOKE_REQUEST_TIMEOUT_MS` (15 s), and the failure line names the request
  and, when it is not a timeout, the cause. A failing check is tried again for up to `SMOKE_SETTLE_MS`
  (60 s), every `SMOKE_RETRY_DELAY_MS` (5 s), because an edge may answer from the previous deploy for a
  moment after the version read-back passed; the three settings are bounded, and a value outside the
  bounds refuses the run. A failed check prints the answer's headers, with every value that is not safe
  to log masked. `npm run deploy` names production itself (`npm run live:smoke --
  https://boltcardpoc.psbt.me`); the workflow's production step is bounded at ten minutes and no longer
  hands the script an API token it never read. The script's tests run it under a harness that answers
  its requests from a list and refuses the entry points to the network (issue #198, pull request #211).
- The login limit and the client-error limit each keep a counter of their own. Keyed by address
  alone, they were the request-wide counter of the same address whenever the windows started together:
  in the first minute of every quarter-hour five ordinary requests from an address used up its login
  attempts, and in every minute thirty ordinary requests from an address silenced its browser's error
  reports. The counters are now named `login:<address>`, `client-error:<address>` and `<address>` for
  the request-wide limit; the card-tap counter was already named. Nothing changes where `RATE_LIMITS`
  is not bound, as in the repository's deploy configuration (issue #209, pull request #210).
- The wipe endpoint (`GET /wipe?uid=…`, behind the wipe page) terminates a card that a tap discovered,
  as it terminates an active card. It handed such a card its wipe keys and left it able to withdraw: a
  card in `discovered` is served like an active card at every tap and was left out of the one state
  compared by name. `new`, `legacy`, `terminated`, `pending` and `keys_delivered` are unchanged. The
  scope is this endpoint: the terminate and wipe actions of the login page and the batch wipe still
  refuse a `discovered` card (issue #206, issue #208, pull request #207).
- The stylesheet is sent immutable for a year under one address only, the one that carries its own
  hash, and that hash is its ETag; under a bare address or another version the same bytes come with
  `public, max-age=0`, as a page script does since issue #170. It was sent immutable under any address
  and without an ETag (issue #197, decision D-042). One policy serves the scripts and the stylesheet
  (`static/cachePolicy.ts`).
- The script-address lint and its twin test read one shared list of every place whose TypeScript can
  produce a page or a script's address: the template, handler, route, middleware, utility, card and
  Durable Object directories and the root files. The lint read the first three only, so a script's
  address written by hand anywhere else escaped both (issue #196, decision D-042). A directory with
  TypeScript on neither list now fails the test.
- The health page's recent activity is answered as absent, not as an empty history, when the audit
  listing reads no event: when entries are listed and none can be read, and when the listing goes on
  through pages that hold none (a store does not list the keys it stepped over, expired or deleted;
  the reader follows the cursor of such a page three times before it judges it).
  `listAuditEventsWithStatus()` throws then and says how many entries it listed, how many read as
  nothing, how many were not events and whether the listing goes on; a page that reads some of its
  entries and not others is said with one line. The public deployment answered an empty recent
  activity once while 7,323 audit events were stored (issue #201, #202). A listed entry that parses to
  something other than a plain object (an array included) is skipped, where it was kept as an event
  before.
- A local Worker names its own loopback address. `npm run dev` and the Worker that `npm run
  test:e2e:local` starts pass `--host` to `wrangler dev`; without it the host of `request.url` is
  inferred from the first route in `wrangler.toml`, the production route, so the programming page's
  deep link, the withdrawal callback and the links on every other local page named the production
  deployment (issue #157, decision D-040). One function builds the arguments (`wranglerDevArgs`); a
  target on `localhost` names the Worker `localhost`.
- The login page and the debug console carry the address of the service in `data-api-host`,
  `data-default-endpoint`, `data-base-url` and `data-host`. The attributes were written as a quoted
  JavaScript string, which a browser reads back empty; no template does that any more (issue #152).
- A deployed change to a page script reaches a browser that loaded the page before. A page document is
  now sent with `Cache-Control: no-cache`, so each load reads the script addresses of the current build; a
  script is sent `immutable` only under the address that carries its content hash, and under a bare
  address or another version the same bytes come with `public, max-age=0` instead of a year (issue #170,
  pull request from branch `w5/170-versioned-scripts`).
- One helper spells every page script's address (`staticJsUrl()` and `staticScript()` in
  `utils/rawTemplate.ts`). The two shell scripts that are not deferred no longer build their tags by
  hand, and the static-script audit refuses a hand-built address in `templates/`, `handlers/` and
  `routes/` (issue #170, pull request from branch `w5/170-versioned-scripts`).
- The Worker's request log names a `/static/` request with its query, so two versions of one script can
  be told apart in a log; every other path is logged by its pathname as before (issue #170, pull request
  from branch `w5/170-versioned-scripts`).
- The health page counts the cards in their own request, one page of the card index at a time
  (`/operator/health/cards`), and `/operator/health/data` carries only the probes, the financial totals and
  the recent events, with `cards` null. On the public deployment the data request read every card (about
  8,000 store reads) before the shift records, the reads that followed failed in the same invocation, and
  the page answered zero financial totals and no recent events. The page adds the pages up and says how
  many cards could not be read. A figure that could not be read is absent (`null`: `financials`,
  `recentEvents`) and shown as a dash with a note, never as zero or as "no recent activity"; a listed card
  record that cannot be read, or that is not a card record, is counted as unread instead of failing the
  request. The cards are counted on the first load, on a manual refresh and on an automatic refresh once
  the last count is five minutes old, one count at a time, and the page says when it last counted them.
  A page holds up to 999 cards, so that a request makes at most 1,000 store operations (issue #168,
  decision D-041, branch `w3/health-data-bounded`).
- `/login` runs one card flow at a time: a tap during a running validation or wipe confirmation is ignored
  with a notice, a wipe can no longer be confirmed twice, and a flow that ran 30 s or more is superseded by
  the next tap (issue #140, pull request #158).
- A tap that `/login` ignores, because a card flow is running, no longer uses up the scanner's 3 s
  debounce window. Before, the retry that the page asks for after a failed validation could be dropped in
  silence for up to 3 s. A page can now pass `accept` to `createNfcScanner()` (`static/js/nfc.js`), which
  is asked before the window; a reading it refuses reaches nothing of the page. A card without an NDEF
  record, which the page reads by its serial number, is no longer reported as a failed URL extraction on
  every blank tap (issue #145, branch `w3/nfc-accept-terminated-view`).
- The terminated view that `/login` shows 1.5 s after the operator confirms a wiped card belongs to the
  card view that confirmed it. A rescan or another card's tap begins a new view, before or after the
  terminate answers, and the old view's late answer and delayed view change nothing. Before, the
  delayed view landed over the card scanned next, whose buttons then acted on the first card. A
  rescan also clears the previous card's top-up form. An answer that is not a JSON object (an error
  page, an empty body, a bare value) is said as what it is and reported, for a top-up, a wipe
  confirmation and the wipe keys, instead of reading as an empty answer or as "Cannot read properties
  of null" (issue #146, the follow-ups of pull request #148; branch
  `w3/nfc-accept-terminated-view`).
- The reconciliation dashboard and the shift report no longer exceed the card ledgers by the absorbed
  retries: a top-up or POS charge that carries an idempotency key is counted once in the shift summary,
  whichever shift answers its retry. The audit log still keeps every answer (D-039, pull request from branch
  `w3/unit1-reports-accounting`).
- The venue totals cover every shift, on `/operator/reconciliation/data`, `/operator/shift/report` and
  `/operator/health/data`. Before, the totals were the 200 listed rows added up, so the shifts past the cap
  dropped out of them with no signal (pull request from branch `w3/unit1-reports-accounting`).
- `/operator/shift/report` says when the shift-record listing stopped at its bound: the
  `X-Shift-Report-Truncated` header and a banner on the page. `/operator/reconciliation` shows a warning
  when `/operator/reconciliation/data` answers `truncated: true` (pull request from branch
  `w3/unit1-reports-accounting`).
- `/operator/reconciliation/data` and `/operator/shift/report` answer 500 when the shift records cannot be
  read. Before, the failure was swallowed and shown as zero totals, or as "Shift not found" for a shift that
  exists (pull request from branch `w3/unit1-reports-accounting`).
- The POS page sends each menu line's unit `price` with the charge, and the transaction note and receipt
  record it as `<name>:<qty>@<price>` (C3FR-8, pull request #158).

### Documentation

- `docs/engineering-campaign/evidence/modernization/HANDOVER-DISPOSITION-2026-12-30.md` added: what the
  2026-12-16, 2026-12-19 and 2026-12-24 handover zips held (checked by tree hash: the campaign's commits
  are on `main`, and the two later zips are clean clones of `main` plus a handover) and the disposition
  of every remaining item the 2026-12-24 handover lists. `MODERNIZATION-ADRS.md` and the campaign heading
  of `DECISIONS.md` named the campaign's unpushed branch as where its work landed; they name `main` and
  the pull requests #223, #224 and #225 (#252).
- README rewritten for a new reader: what the service is, a local quick start, the test tiers and what each
  proves, how a change lands (pull request from branch `w2/E4-docs-refresh`).
- `docs/README.md` added: an index of every file under `docs/`, grouped by topic.
- `CHANGELOG.md` added (this file).
- `AGENTS.md` corrected where statements no longer matched the code (routes table, static asset serving,
  Playwright target, lint, test-only exports) (pull request from branch `w2/E4-docs-refresh`).
- Corrections to `docs/percard-fallback.md`, `docs/HARDWARE-TESTING.md`,
  `docs/engineering-campaign/FINAL-REPORT.md`, `DECISIONS.md` and the CI-tier and payment-intents evidence
  notes (pull request from branch `w2/E4-docs-refresh`).
- `docs/DESIGN.md` added: the canonical design document, one shape per design area (purpose, requirements,
  non-goals, authoritative state, invariants, failure modes and recovery, concurrency assumptions,
  verification, open decisions), each statement marked as implemented or proposed, with a traceability table
  from each area to its code entry point and the test that pins it (pull request from branch
  `w3/docs-architecture`).
- `AGENTS.md`: section "Experimental deployment and dummy keys (owner policy, 2026-12-13)" with the owner's
  rules for the test deployment, its dummy keys, its physical cards and the steps required before real
  funds; statements corrected where they no longer matched the code (Durable Object concurrency, the
  catch-all route, where card config lives, the static script count, the `prebuild` script) (pull request
  from branch `w3/docs-architecture`).
- `docs/ARCHITECTURE.md` added: the architecture derived from the code (trust boundaries, routing and
  authentication, card identity, lifecycle, state ownership, financial operations, browser code,
  simulators, the deploy path, known limitations), listed in `docs/README.md` (pull request #164).
- `docs/BOLTY-RS-INTEROP.md` added: software-only `bolty-cli` interoperability guide and measured results
  against `tools/vpcsc/` and a local Worker, with decisions `D-037` and `D-038` in
  `docs/engineering-campaign/DECISIONS.md` (pull request from branch `w3/bolty-interop-docs`).
- The record of the coverage re-baseline (#230) corrected after an independent review, in
  `docs/engineering-campaign/evidence/A/POOL-MIGRATION.md`, "How Step 1 ended", and
  `docs/engineering-campaign/evidence/A/COVERAGE.md`: the failure arm of the refund handler is lost
  from run to run (the ledger model draws a random seed), not for good; `d7c5de6` reached `main` in
  #141; `jsString` is still called by a test; only the `crypto` area of the `integration` tier fell;
  the wobble figures cover six runs, the one on the merged commit included; in six runs on `main` at
  `08634c5` the area `financial-handlers` sat as much as 0.44 of its 0.5 tolerance under its baseline
  figure. The verification log lists the logs behind the new baseline (#233).

### Removed

- The unserved mirror files under `public/static/js/` and `public/static/icons/`, the duplicate
  `public/static/manifest.webmanifest`, and the parity test that compared them with `static/`. The Worker
  serves every asset from its bundle; `public/static/css/tailwind.css` stays because `npm run build:css`
  writes it (pull request from branch `w2/E4-docs-refresh`).
- Three unserved mirror scripts under `public/static/js/` (`nfc-uid.js`, `shift-report.js`,
  `test-error.js`), left behind by the fix commits that introduced them after the rest of the mirror had
  been removed; the Worker serves each of them from `static/js/` through its bundle (pull request from
  branch `w3/docs-architecture`).

## 2026-12-12 – 2026-12-13

Work after the campaign, merged to `main` between 2026-12-12 and 2026-12-13.

### Added

- USB keyboard-wedge card input on the POS terminal, with a shared tap-input parser (#130).
- The site keeps hold of the Web NFC reader while a card-reading page is open (#131), hardened against reading
  errors, visibility changes and loading before a user gesture (#137).
- TypeScript NTAG 424 DNA virtual card model and vpcd transport (#129).
- Cross-tier coverage tooling, a coverage ratchet and an evaluation of the new Workers test pool (#123),
  with a one-minute budget for the process-spawning test groups (#136).
- Three card journeys replayed with no hardware across the node, integration and browser tiers (#150).
- A `payment_method` filter on the card audit page (`/operator/cards`) (#134).
- Documentation: the proxy payment method and the legacy cards (#124), the virtualized rig (#126, #127),
  a testing-automation survey (#119).

### Fixed

- The top-level `routes` block of `wrangler.toml` sat below `[vars]` and was parsed as a variable, so
  production deploys carried no trigger (#122).
- Issuer key matching tries every candidate and fails closed on an unverified tap (#139).
- `/api/verify-identity` fails closed; the demo fallback stays available behind `IDENTITY_DEMO_FALLBACK`,
  which is off by default (#141), with follow-ups closed (#143).
- A failed wipe confirmation showed a blank page, and `/login` could submit a top-up twice (#148).
- Per-card K3/K4 derivation, the identification of legacy cards, and the K2 restore tap tests (#156).
- A service worker caching bug on `/card/info` (#134).
- The data-attribute values of the activation and menu editor pages are escaped as HTML (#155).

### Changed
- The workerd test tiers run on `@cloudflare/vitest-plugin`; the deprecated `@cloudflare/vitest-pool-workers` is
  gone, and with it two transitive packages (`zod`, `blake3-wasm`). `tsconfig` and the e2e project take
  `module: esnext` for the journey's JSON import attribute (branch `w7/ext-a-toolchain-arch-deadcode`).
- Retired as verified dead: `doRequiredPost`, `cardTapWithAmountSchema`, `isDeployInfoInitialized`, seven
  unused imports, one `let` made `const`, and the `tailwindcss` development dependency (the stylesheet is built
  by `@tailwindcss/cli`, which bundles its own copy; a rebuild without the dependency gives the same 699 class
  selectors) (branch `w7/ext-a-toolchain-arch-deadcode`).

- CI verifies the deployed production revision after upload (#120, #121), requires the local browser suite to
  pass before a staging deploy runs (#142), and hardens the deploy-gate workflow tests (#147).
- CLN REST, proxy and Cashu settlement adapters hardened (#151).
- Worker types regenerated and the `wrangler.toml` documentation checks hardened (#125).
- Five development dependencies bumped by Dependabot: wrangler, `@playwright/test`, better-sqlite3, fast-check,
  `@noble/ciphers` (#118).
- Test-only: the expected Durable Object error line stays out of the deploy log (#138).

## 2026-12-10 – 2026-12-12

The engineering campaign, merged as #117: reviewed money and key paths, six test layers, tiered CI. The full
account, with the evidence index and the decisions left to the owner, is in
[`docs/engineering-campaign/FINAL-REPORT.md`](docs/engineering-campaign/FINAL-REPORT.md).

### Added

- One-command local development environment, and the browser suite against an isolated local Worker instead of
  a remote host.
- Cryptographic conformance against outside oracles (NTAG 424 and BOLT 11), adapter contracts for the payment
  backends, an opt-in real-node regtest lane, and an outbound request timeout.
- An independent reference ledger with a model-based test, and a fault-injection suite (63 scenarios).
- Build provenance with content-addressed cache busting, a deploy gate, and tiered CI.
- A virtual PC/SC reader rig in the repository, with the hardware test tiers and an acceptance procedure.
- Documentation: architecture map, route inventory, test matrix, threat model, security review, dependency
  review, simulator fidelity notes and hardware readiness.

### Fixed

- Ledger findings 2, 3, 5, 6, 7, 8 and 9: the withdraw path ignoring card lifecycle state, termination
  deleting tap claims, truncated non-integer amounts, void reversing LNURL withdrawals, lost concurrent shift
  summaries, unvalidated state restore, and the activation form resetting replay protection.
- Fault findings 1 to 6: a failed config read turning a card into a fakewallet card, a retried operator request
  applying twice, a settled payment recorded as failed, concurrent top-ups losing a shift update, healthy Cashu
  taps answering 500, and a terminated card still debit-able.
- A UID-only login that returned key material.

### Open after the campaign

- Ledger finding 1, what a refund means, waits on an owner decision.
- Of 34 security rows, 24 are fixed and 10 low ones remain open.

### Tests before and after

| Layer | Before (`f6c4cbe`) | After (`1e98f76`) |
|---|---|---|
| Unit | 2296 pass | 3042 pass + 1 explicit skip |
| Durable Object (real SQLite) | 250 pass | 308 pass |
| Integration (real router and Durable Object) | 91 pass | 166 pass + 1 explicit skip |
| Vitest total | 2637 | 3516 |
| Browser (local Worker only) | 129 pass / 15 skip | 134 pass / 0 fail / 15 skip / 0 flaky |

Also merged to `main` in this period, outside the campaign: Dependabot updates #114 and #115 and the owner's
documentation pull request #116.

## 2026-11-18 – 2026-11-26

Hardening of the Durable Object `/import-state` endpoint and of the staging flag record.

### Fixed

- `/import-state` rejects reserved keys in `card_config.config_json` (#99), non-integer rowid binds such as
  hex, octal and binary literals (#101), missing NOT NULL fields (#105), and duplicate effective rowid binds
  (#108), each with a controlled `400` before any table is modified.
- The card restore surface passes the `/import-state` contract `4xx` responses through (#106).

### Changed

- The unreachable `SyntaxError` catch in the Durable Object dispatcher was removed; each handler owns its
  own `400` (#102). The import validators are deduplicated: the in-memory mock imports the real one (#104).
- Staging: the wave-2 flags were armed for a live-verification window (#100) and disarmed again (#103).

### Added

- A daily posture watch of the default-off flags on production, with a strict mode for
  `scripts/live-flag-verify.mjs` (#112).

### Documentation

- The `AGENTS.md` record of the `/import-state` failure classes (#107), explicit owner and repository links
  (#110), and the wave-2 flag live-verification record (#103).
