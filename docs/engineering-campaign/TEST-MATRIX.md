# TEST-MATRIX — every test layer, what it proves and what it cannot prove

Measured at `campaign/integration@1e98f76` by the orchestrator (gate evidence `integ-1e98f76`; the unit-tier subdirectories
are counted from the same run's report). Numbers are counts of tests, not of files, unless a file count is given.

The user's view of the same evidence — each story with its acceptance criteria and the one test that proves it, plus the stories that have no test — is in [`docs/USER-STORIES.md`](../USER-STORIES.md).

| # | Layer | Tool and location | Measured size | What it proves | What it cannot prove |
|---|---|---|---|---|---|
| 1 | Unit | Vitest, Node environment, in-memory Durable Object mock — `tests/*.test.ts` and the directories below | 140 files, 3042 pass + 1 explicit skip | Handler logic, input validation, templates, the pages' scripts, the operator pages' key handling, the integration-gate tooling itself | Real SQL, routing under a real runtime |
| 1a | Security | `tests/security` (inside layer 1) | 9 files, 102 pass | Authentication-bypass shapes, security headers and CSP, the key-endpoint gate, environment guards, host pinning, CDN origin, the `/card/info` flag, fiat-rail fallback, the unserved mirror's parity | Anything a scanner would also miss; see `SECURITY-FINDINGS.md` |
| 1b | Cryptographic conformance | `tests/conformance`, `npm run vectors:check` | 9 files, 328 pass + 1 skip; vectors 49 | NTAG 424 SDM/SUN against NXP vectors, the deterministic key derivation specification, AES-CMAC known answers, BOLT 11 against published invoices and three outside decoders (Core Lightning's `bolt11-cli`, python-bolt11, LDK) | That the published vectors cover every input; a wrong oracle |
| 1c | Property-based | fast-check — `tests/property`, `tests/property-based.test.ts` | 3 files, 102 pass | Lifecycle, validation and parsing rules over generated inputs | A rule that is itself wrong |
| 1d | Adapter contracts | `tests/adapters` with in-process fakes of the four external payment adapters | 6 files, 42 pass | How the Worker maps every answer of a CLN REST node, a proxy relay, a Cashu backend and a Lightning Address server to a status, a recorded outcome and a wallet reply | A real service's behaviour (see the regtest lane) |
| 1e | Developer and CI tooling | `tests/dev` (5 files, 64 pass), `tests/ci` (2 files, 18 pass), `tests/buildProvenance.test.ts` | `tests/dev` (5 files, 64 pass), `tests/ci` (2 files, 21 pass), `tests/buildProvenance.test.ts` | 85 pass in the two directories, plus the build-provenance file | A real GitHub Actions run, a real deploy |
| 2 | Durable Object | `@cloudflare/vitest-plugin`, real SQLite — `tests/do` | 4 files, 310 pass (at `main` `8411be9`: two fixed-timestamp order tests were added with the merge) | Every Durable Object route against the real storage engine, upgrade in place, mock-versus-real parity, concurrent same-key requests | Routing, middleware, external services |
| 3 | Integration | `@cloudflare/vitest-plugin`, real router and real Durable Object — `tests/integration` | 20 files, 166 pass + 1 explicit skip | The full pipeline: lifecycle, withdrawal and claims, activation form, Cashu routing, strict amounts, void rule, shift-summary concurrency, restore contract, load, CSRF, user stories | Real Lightning, real Cashu mints |
| 4 | Ledger model | `tests/ledger` (runs under the integration config) — `bash tests/ledger/run-ledger-model.sh` | 28 pass + 1 skip per run; green on the default seed, on 1559256746 and on 1528104734 at this commit (the latter two recorded by the orchestrator); 424242, 987654321 and 20261211 were green under the review of C3h at 46b1213; the strict run fails only for FINDING-1 | Accounting invariants against an independent reference ledger over random command sequences; `LEDGER_STRICT=1` runs the finding reproductions and fails only for the owner's refund decision (FINDING-1) | A decision that is itself wrong: the model mirrors a rule, it does not judge it |
| 5 | Fault injection | `tests/fault` — `npm run test:fault` (`npx vitest run --config tests/fault/vitest.fault.config.js`); before every merge in `ci.yml` and in the nightly | 15 files, 63 scenarios | Durable Object, KV, payment-adapter and restart failures; every finding has a reproduction that pins today's behaviour and a strict variant (`FAULT_STRICT=1`) asserting the documented one | A failure mode nobody wrote |
| 6 | Browser | Playwright, Chromium — `tests/e2e/*.spec.ts`, against a loopback Worker only (`npm run test:e2e:local`) | 15 spec files, 134 pass / 0 fail / 15 skip / 0 flaky in 131–174 s (measured before the ecosystem spec joined the suite; in the standard suite that spec is one more declared skip, and it runs through row 6b) | Operator and cardholder journeys through the real pages with the virtual card; a dropped response and a 409 on both operator pages; content-hash asset keys | Real Web NFC (the browser has no NFC; the virtual card injects the reading event) |
| 6b | Ecosystem browser | Playwright + wrangler `createTestHarness()` — `npm run test:e2e:ecosystem` (`node scripts/dev/ecosystem-browser.mjs`; not in the gate; CI: workflow_dispatch `ci-ecosystem-browser.yml`, in a network namespace with no network. Its first dispatch on the GitHub runner, 2026-12-17, stopped at the namespace preflight — that runner refuses unprivileged user namespaces — and did not run the executor. The next dispatch passed the preflight on root's own namespace but ran with `HOME=/root` and found no browser; the invoking user's home is passed in since. Run of record on that runner: 2026-12-17, run 50148449519 on `main` at `44daacd` — passed on root's own network namespace, golden digest, `total=1 passed=1 failed=0 skipped=0 flaky=0`, report uploaded) | 1 spec, 1 test, about 8 s on this host, measured 2026-12-17 on `w7/ext-b`; the same run passed with no network | The ecosystem journey (ECO-03/04/05) in the browser tier, digest-identical to the node-tier golden verdict; that the Worker's settlement calls were answered by the stubs (asserted on the stubs' own record, so the run cannot pass on a route that bypassed them); that nothing else was asked of any host and that the page stayed on the harness. The run is judged on its JSON report (one passed, none skipped, none flaky), not on Playwright's exit code. Its premise — that the harness routes a Worker's outbound calls through the process's `fetch`, read per call — is held by `scripts/dev/harness-outbound-probe.mjs` in the unit tier, with a self-test that shows the probe can fail | Real Cashu mints and real Lightning nodes (the stubs are the adapter fakes); how a refused call looks to a Worker outside the harness (inside it, a refusal arrives as a 500 response carrying the error's text) |
| 7 | Real node, opt-in | `tests/regtest` — Core Lightning v26.06 in Docker, regtest only | 9 scenarios (not part of the gate) | Rune refusals, an invalid, an expired and an over-capacity invoice, a repeated `pay` of a settled invoice, a paused node and the Worker's timeout, against a real node | Mainnet, other node versions, `xpay` (which replaces `pay` after v27.03) |
| 8 | Virtual PC/SC reader | vsmartcard `vpcd` and a lane-private `pcscd` — `tools/vpcsc`, `tests/vpcsc` | 15 phases including nine error models (not part of the merge gate; the `vpcsc-roundtrip` job of the nightly ran them on the hosted runner in dispatches on 2026-12-18, the first from a throwaway branch, the rest from pull request #234; no scheduled run had run them when this was written; the job skips with a reason when `pcscd` or the driver is not where it looks for them) | NDEF reading of a virtual NTAG 424 through the real reader stack and the bridge | Card authentication, key change, a physical card |

The integration gate runs typecheck, lint, unit, Durable Object, integration, vectors, fault and browser: about 4.5 to
5 minutes on this host (sum of the steps: median 276 s over 31 passing runs). 31 passing and 3 failing gate runs
are recorded in the campaign evidence.

## Route coverage

See `ROUTE-INVENTORY.md` (generated by a script, not hand-written): 95 registrations, 45 behind the operator session,
27 that authenticate the card tap with a CMAC. Six routes have no test that refers to them by path or by handler
name: `GET /operator/audit/export` and `GET /operator/shift/report` (the issue #35 and #34 features exist as routes
but are untested), `POST /api/client-log`, `GET /nfc-uid`, `GET /test-error` and `GET /sw-clear`.

Five routes are reachable without an operator session and do not authenticate a CMAC: `POST /login` (the UID-only
login is behind the key-endpoint gate since `dddb510`; an unverified p/c tap is refused with `403` since PR #139, which closes OWNER-12 with the owner's confirmation requested on issue #133; the UID-only form still returns keys, ORCH-1 and OWNER-5),
`/api/vc/keys` and the pull-payment issuer (behind the owner-decided gate, open by default, OWNER-5),
`GET /operator/login` (a page) and `GET /nfc-uid` (a demo helper).

## Scenario and provider matrix

| Journey | Direct API (integration, Durable Object) | Browser with virtual card | Virtual PC/SC reader | Real node (regtest) | Physical reader |
|---|---|---|---|---|---|
| Provision, activate, tap, withdraw, top-up, POS charge, refund, void, terminate, re-provision | yes (lifecycle, ledger model, user stories) | yes (operator and cardholder specs) | read a tap (NDEF) | a withdrawal | not run |
| A retried submission after a dropped response | yes (idempotency on the real Durable Object, `fault-2`) | yes (`idempotency.spec.ts`, both operator pages; `login-topup-idempotency.spec.ts`, the login page's top-up) | no | no | not run |
| A replayed or racing callback | yes (`claimOrder`, `claimVersions`, the fault suite) | no | no | a repeated `pay` of a settled invoice | not run |
| An audit download cut at its bounds, newest first | yes (`tests/reportsHandler.test.ts` with the handler's bounds; `audit-and-shift-reports.test.ts` with a six-listing bound on the tier's own store; `tests/newestKeyPager.test.ts` for the walk on an ordered store, 300 random stores) | no (a whole download's shape only, `operator-tools.spec.ts`) | no | no | not run |
| External service failure (bad status, lost response, timeout, restart) | yes (adapter contracts with fakes; the fault suite) | no | no | a paused node and the Worker's timeout | not run |
| Reader loss, truncated NDEF, daemon restart | no | no | yes | no | not run |

A shared scenario definition that runs unchanged against several providers was planned (unit A5) and **not built**;
the browser, integration and reader suites each carry their own steps.

## Not exercised anywhere in this campaign

- Physical hardware: no reader, card or labgrid resource was used; the hardware specs report their skips.
- A real Cashu mint, real Web NFC, and the deployed Cloudflare configuration: no request was sent to any deployed host.
- The new tiered workflows on GitHub: `ci.yml` runs only on `main` and on pull requests to `main`, so they have
  never executed on GitHub. They were verified by running their commands locally and by structural tests.
- A coverage ratchet (unit A3): planned and not started. Event simulation (`tests/integration/eventSimulation.test.ts`, unit C4) now runs in the integration tier (`smoke` default: 12 cards, 4 shifts, ~82 ops; `EVENT_SIM_PROFILE=medium` verified at 40 cards, 5 shifts, 338 ops; `stress` profile available at 100 cards, 6 stations, not run in the fast gate).
- What a physical card's counter does after reprovisioning (see `HARDWARE-READINESS.md`).
