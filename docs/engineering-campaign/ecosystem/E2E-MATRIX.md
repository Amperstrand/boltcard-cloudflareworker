# End-to-end matrix: every story against every executor

Written 2026-12-14 (campaign window 4, unit W4-U2), corrected the same day after its review
(unit U2B). Companion of
[USER-STORIES-ECOSYSTEM.md](USER-STORIES-ECOSYSTEM.md): each story is listed against the
executors that can run it, with whether the run is virtual, on hardware, and in continuous
integration. "Exists" means the executor file is in the tree and ran green on 2026-12-14 where
the status says so, and on 2026-12-17 for the ecosystem browser executor; "missing" means no executor can
run the story today.

## Executors

| Executor | Kind | Hardware | Runs in CI | Location |
|---|---|---|---|---|
| node tier | model card, in-memory Durable Object | none | yes (`npm test`) | `tests/journeys/journeys.test.ts`, `tests/journeys/ecosystemJourney.test.ts` |
| pipeline tier | model card, real Durable Object under `workerd` | none | yes (`npm run test:integration`) | `tests/integration/journeys.test.ts`, `tests/integration/ecosystemJourney.test.ts` |
| browser, virtual card | Chromium, the page's own virtual card and fetch | none | yes (`e2e-local`) | `tests/e2e/journeys.spec.ts`, `tests/e2e/providers/virtual-provider.ts` |
| ecosystem browser executor | Chromium, the page's own fetch; the Worker runs in the test process on wrangler's `createTestHarness()`, with the journey's settlement stubs as that process's `fetch` | none | by hand: `workflow_dispatch` (`.github/workflows/ci-ecosystem-browser.yml`), in a network namespace with no network | `tests/e2e/ecosystem.spec.ts`, `scripts/dev/ecosystem-browser.mjs` |
| virtual reader | `bolty-cli` over a software NTAG 424 DNA | none (a software reader) | `bolty-cli` interop: no, by hand. The virtual reader's own round trip: a capability-gated nightly job (`.github/workflows/ci-extended.yml:146`) | `tools/vpcsc/`, `docs/BOLTY-RS-INTEROP.md` |
| regtest node | real Core Lightning in Docker, local | none | no, opt-in | `tests/regtest/run-clnrest-contract.sh` |
| bench harness | phone as reader, labgrid places, by hand | yes | no: local only, nothing in CI runs it (`tests/hil/README.md:8`) | `tests/hil/` |
| USB provider | `pcscd` bridge to an ACR1252 | yes | no, by hand | `tests/e2e/providers/usb-provider.ts` |

## The matrix

Status words and citation forms are those of ECOSYSTEM-MAP.md. "CI" is whether a run happens without a person.

| Story | Node tier | Pipeline tier | Browser, virtual card | Virtual reader | Bench (labgrid) | CI | Status |
|---|---|---|---|---|---|---|---|
| ECO-01 keys endpoint serves the programmer | exists | exists | exists (programming page + model, `tests/e2e/journeys.spec.ts:6`) | by reading | missing | yes | proven by run on 2026-12-14 (node, pipeline); the real app: no executor |
| ECO-02 tap verifies, tampered tap refused | exists | exists | exists: a tap verifies (`tests/e2e/journeys.spec.ts:4`); a tampered tap is refused (`tests/e2e/identity-2fa.spec.ts:171`, `tests/e2e/pos-keyboard-wedge.spec.ts:147`) | by reading | reported, not re-run (`handoff:NIGHT3-REPORT.md`) | yes | proven by run on 2026-12-14 (node, pipeline) |
| ECO-03 Cashu card settles at its backend | exists | exists | exists (`tests/e2e/ecosystem.spec.ts:95`, ran green 2026-12-17) | n/a | missing | yes; the browser run by hand | proven by run on 2026-12-14 against the stub (node, pipeline) and on 2026-12-17 in the browser; the real backend: not verified |
| ECO-04 Lightning card pays once | exists | exists | exists (`tests/e2e/ecosystem.spec.ts:95`, ran green 2026-12-17) | n/a | missing (regtest executor exists, not run) | yes; the browser run by hand | proven by run on 2026-12-14 against the stub (node, pipeline) and on 2026-12-17 in the browser |
| ECO-05 one verdict on every executor | exists | exists | exists (`tests/e2e/ecosystem.spec.ts:95`): the browser prints the node tier's golden verdict, digest for digest | n/a | n/a | yes; the browser run by hand | proven by run on 2026-12-17 on all three software tiers |
| ECO-06 `bolty-cli` programs a card the Worker verifies | n/a | n/a | n/a | exists (`docs/BOLTY-RS-INTEROP.md`); a run is recorded there at `476ac34` | missing | no | reported, not re-run: this unit read the record and did not run it |
| ECO-07 no wipe on a reusable card | n/a | n/a | n/a | n/a | `tests/e2e/hardware-lifecycle.spec.ts` is skipped in the virtual mode | no | by reading; a prohibition, not a flow |
| ECO-08 the oracle agrees across projects | exists (`tests/ntag424Vectors.test.ts`) | n/a | n/a | n/a | n/a | yes | the Worker's half proven by the gate; other repositories: by reading |
| ECO-09 the programmer app on a phone | n/a | n/a | n/a | n/a | missing | no | no executor |
| ECO-10 nucula as the card on the bench | n/a | n/a | n/a | n/a | on this branch: missing (refused by design, `tests/hil/card_source.py:22`). On the harness's own branch: ran on 2026-12-14, relaying a real card's message | no | no executor on this branch; the relay of a real card's tap: reported, not re-run (`handoff:W4/hardware-run7`) |
| ECO-11 boltcard-hce phone as the card | n/a | n/a | n/a | n/a | missing | no | no executor |
| ECO-12 an Android Cashu wallet pays a nucula-presented request | n/a | n/a | n/a | n/a | missing (lives in `cashu-nfc-matrix`) | no | no executor |
| ECO-13 a real reader presents a real card | n/a | n/a | n/a | n/a | executor exists (`tests/e2e/providers/usb-provider.ts`); no run of it is on record | no | not verified |

## What the matrix says

1. **The software spine is closed and in CI.** ECO-01 to ECO-05 and ECO-08 run on every push
   with no hardware: model card, real Durable Object, and (for 01 and 02) a real browser. The
   browser run of 03 to 05 is by hand (point 3).
2. **Every hardware story is a person's run.** ECO-09 to ECO-13 have no executor that CI can
   start, and two of the five (ECO-09, ECO-11) have no executor anywhere. ECO-10 has one on the
   harness's own branch (pull request 163, not merged) and ECO-13 one in this repository; this
   unit ran neither. That is the owner's standing rule (hardware runs by hand, from the
   session), so the gap is not "automate it" but "name the card, run it once, and record the
   verdict".
3. **The browser tier runs ECO-03, ECO-04 and ECO-05 since 2026-12-17, by hand.** The ecosystem
   browser executor (`npm run test:e2e:ecosystem`, decision M-001) runs the Worker inside the test
   process on wrangler's `createTestHarness()`. The harness routes each outbound call of that
   Worker through the Node process's `fetch`, which is where the journey's stub layer is installed
   (`tests/e2e/ecosystem.spec.ts:70`): the same stubs as the node and pipeline tiers
   (`tests/journeys/ecosystemJourney.test.ts:79`,
   `tests/integration/ecosystemJourney.test.ts:53`). The run is accepted only on its JSON report
   (one test passed, none skipped, none flaky), it asserts on the stubs' own record that the
   settlement calls were answered and that nothing else was asked, and the run recorded on
   2026-12-17 passed inside a network namespace with no network. What has not changed: the
   standard local suite's Worker is still a detached process (`scripts/dev/worker.mjs:399`) that no
   stub can reach, and this executor is not in the gate: it runs when a person dispatches it.
4. **Stubs prove the Worker's half only.** ECO-03 and ECO-04 prove what this Worker sends and how
   it reads the answer. The behaviour of the real backend and the real node is proven by the
   adapter contract tests against documented shapes (`tests/adapters/`), by the regtest run for
   the node (opt-in), and by nothing automated for the Cashu backend.

## What a run cannot prove, by executor

| Executor | It cannot prove |
|---|---|
| node tier, pipeline tier | the card side: a real chip's APDU timing, its random fill, a reader's quirks |
| browser, virtual card | a physical card; a real phone's NFC stack |
| ecosystem browser executor | the right-hand side of the stub; how a refused call looks to a Worker outside the harness (inside it, a refusal arrives as a 500 response carrying the error's text) |
| virtual reader | a physical reader's firmware, the ACR1252's polling behaviour |
| bench harness, fake suite | the real Chrome build, the real logcat format, the coordinator under contention (`tests/hil/README.md:80`) |
| every stub | the right-hand side of the stub |
