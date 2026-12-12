# Independent review log

One entry per review. The reviewer never authored the change. Verdicts: APPROVE · APPROVE WITH
FOLLOW-UPS · REQUEST CHANGES. A unit counts as reviewed only when an entry here says so.

## A1 — dev-env (scripts/dev tooling, fail-closed Playwright target, test:e2e:local) and 6fd6ba1 (evidence pipeline target)

- Reviewed: diff `f6c4cbe...campaign/A-dev-env` (6 commits, 13 files) and `6fd6ba1`; integration state a9dfd26/6fd6ba1.
- Method (experimental, port 8897 only, under the campaign gate): 29 `playwright test --list` interlock cases; 8 injected mutants (each restored, worktree left clean); live start/status/stop/reset/logs for a named environment; kill-safety with 5 crafted state files naming decoy processes; real Ctrl-C through a pty during start-up and during a test; SIGKILL of the recorded launcher (orphan path).
- Verdict: **REQUEST CHANGES**.

| # | Severity | Finding | Disposition |
|---|---|---|---|
| 1 | high | `scripts/dev/worker.mjs:551` `cmdStatus` calls `statusEnvironment()` without the environment name, so `DEV_ENV=<name> npm run dev:status` always inspects the `default` environment while printing the requested name (false "not started", or another environment's pid/port/storage shown under the wrong name) | fix-up unit A1b |
| 2 | medium | After the recorded launcher is killed, `dev:stop` reports "stopped … 0 process(es) signalled" and deletes the state file while orphaned workerd descendants keep serving the port | A1b |
| 3 | medium | In `scripts/dev/e2e-local.mjs` a Ctrl-C during the Worker start (up to 60 s) is swallowed and the full suite is then launched | A1b |
| 4 | low | Hard-killed `test:e2e:local` leaves its ephemeral Worker running and the next run's advice does not work | A1b |
| 5 | low | `*.localhost` names count as loopback by name, not by address (resolver-dependent); the mutant `host.endsWith('localhost')` survived the suite | A1b |
| 6 | low | An explicit default port (`:80`/`:443`) is dropped by the URL parser, so a disagreeing `PLAYWRIGHT_PORT` is silently accepted | A1b |
| 7 | low | Four spec files still read the raw environment variable with a production fallback; divergent for the port-less form; `dashboard.spec.ts` has its own `isLocal` heuristic | A1b (baseURL lines only) |
| 8 | low | `CONTRIBUTING.md` clone URL uses a dashed repository name that does not exist | A1b |
| 9 | low | No test exercises the CLI wiring (`worker.mjs`, `e2e-local.mjs`); a mutant dropping the managed-process condition survived | A1b |
| 10 | info | Dead conditional in `lib.mjs:279`; `buildPlaywrightInvocation` outside the `try/finally` | A1b |
| 11 | info | `6fd6ba1`: no defect; same effect for the owner's pipeline; no deploy trigger or credential touched | none |

Held up under attack: the interlock refused 13 hostile targets with zero tests listed; the managed-process check refused five decoy state files and signalled only the exact mimic; Ctrl-C during the Playwright phase stops the Worker; reports and benchmark numbers match the raw evidence.

Not verified by the reviewer: full browser suite re-run (read from the orchestrator's gate evidence), Chromium-side name resolution and proxy variables, non-Linux branches, concurrent starts of one environment, the workflow in execution.

## B1 — conformance-oracle (independent known-answer, cross-language and negative conformance tests)

- Reviewed: diff `f6c4cbe...campaign/B-conformance-oracle` at 4f87929 (8 commits, 29 files); merged into the trunk as 6c2ec7f.
- Method: full read of every helper, producer and generator; independent recomputation of 549 pinned values with the reviewer's own implementations (pycryptodome AES + hand-written RFC 4493 CMAC; Python cryptography; own bech32 decoder + libsecp256k1); provenance hashes matched against the local source clones; 11 mutants re-run or newly injected; vendored vectors compared byte-for-byte with `Amperstrand/ntag424-vectors`.
- Verdict: **APPROVE WITH FOLLOW-UPS**.

Held up: no oracle or producer derives an expected value from the code under test; the Worker appears only as a recorded column and as the live side; every published value traces to RFC 4493, the pinned AN12196 PDF, DETERMINISTIC.md, BOLT 11 or the bolt11 README; 549 recomputed values equal, the 8 remaining differences are the declared deviations; vendored vectors byte-identical (sha256 `522cab96…`); no production crypto code changed; 309 conformance tests green (1 explicit skip).

| # | Severity | Finding | Disposition |
|---|---|---|---|
| 1 | high (tool safety) | `generators/defect_injection.py` applied mutants by writing in place to `node_modules/@ntag424/crypto/dist/*`, which are pnpm hard links shared with every checkout on the machine; the documented command swapped the crypto code of all worktrees at once | fixed on the trunk right after the merge: mutants and restores are now written to a sibling file and renamed over the directory entry; README warning rewritten; store integrity re-verified against tag v1.4.0 (9 files, 0 mismatches) |
| 2 | medium | `regenerate.py:167` builds the "even-index bytes" negative from every second hex CHARACTER, so the suite's parity negative has no teeth (a fail-open truncation mutant survived; only a pre-existing test kills it) | unit B2 |
| 3 | medium | Lane finding B-F10 has a second cause: `@noble/secp256k1` 3.2.0 prehashes by default, so `utils/bolt11.ts` hashes the message hash again in recover/verify/sign; with padding fixed alone the recovered payee is still wrong | unit B2 (production fix with independent review) |
| 4 | low | B-F1 confirmed by code reading: a 16-character non-hex `c=` reaches `hexToBytes` through `handleLnurlw` and answers 500; audit #9's test only covers `/card/info` | unit B2 |
| 5-7 | low | Coverage gaps shown by surviving mutants: ISSUER_KEY-only K1 derivation, a missing `c` accepted (fail-open) in `validateCmac`, counter-boundary tests run on the mock only | unit B2 |
| 8-9 | low | Lenient assertions in `crossLanguage.test.ts`; generator hygiene (offline builds not enforced, temp dirs not removed, crate versions not recorded) | unit B2 |
| 10 | low | B-F2 confirmed: `tests/crypto-fuzz.test.ts` asserts `toContain([200, 403, 400])` in tests named "HTTP rejects …" | unit B2 |
| 11 | low | B-F8 confirmed: CDN script tags under `script-src 'self'` | lane E |
| 12-13 | info | README wording stronger than the code for KNOWN DEFECT pins; producer descriptions slightly overstated (independence unaffected) | unit B2 |

Not verified by the reviewer: Go and Rust producers not built (accepted on provenance the reviewer hash-matched); `regenerate.py` not executed; B-F1 not reproduced in the integration tier; whole tiers read from the orchestrator's gate.
