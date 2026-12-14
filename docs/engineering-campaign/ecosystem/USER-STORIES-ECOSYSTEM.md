# Cross-project user stories and what proves them

Written 2026-12-14 (campaign window 4, unit W4-U2), corrected the same day after its review
(unit U2B). These are the stories that cross a project boundary: a card programmed by one
project must verify at this Worker, and a withdrawal verified
by this Worker must settle somewhere else. The Worker's own stories stay in
[`docs/USER-STORIES.md`](../../USER-STORIES.md) (`OP-`, `CH-`, `IN-`, `AU-`); this file links to
them and does not repeat them.

Each story names its **executor** — the thing that stands in for the other projects when the
story is tested — and its **status**:

- **proven by run on 2026-12-14**: executed by this unit; the verdict is in the evidence.
- **by reading**: read in the cited file, not executed by this unit.
- **reported, not re-run**: another lane's evidence.
- **not verified**: no evidence either way.
- **no executor**: nothing can run this story today.

Citations follow `docs/engineering-campaign/ecosystem/ECOSYSTEM-MAP.md`: `path:line` is this
repository, `repo:path:line` is a sibling checkout, `handoff:file` is the campaign's handoff
directory.

The executable stories are the legs of `tests/journeys/ecosystem.json`. Run them with
`npx vitest run tests/journeys/ecosystemJourney.test.ts` (node tier, no Durable Object runtime)
and `npx vitest run --config vitest.integration.config.js tests/integration/ecosystemJourney.test.ts`
(real pipeline). One card runs through all legs in order.

## What stands in for what

| In the story | In the test | Where the stand-in is defined |
|---|---|---|
| The real NTAG 424 DNA card | The APDU model in `tools/ntag424/`, programmed as the reference programmer programs (`tests/journeys/cards.ts:171`) | `tests/journeys/cards.ts:238` |
| The bolt-card-programmer app | That programming sequence, driven by the Worker's keys endpoint | `tests/journeys/cards.ts:5` |
| The Cashu backend (lnforward and its mint) | `makeFakeCashu` | `tests/adapters/fakes/fakeCashu.ts:18` |
| The Core Lightning node | `makeFakeClnRest` | `tests/adapters/fakes/fakeClnRest.ts:23` |
| The wallet | The journey's own HTTP steps (step 1, an invoice, the callback) | `tests/journeys/ecosystem.json` |
| The operator who switches a card's backend | The card's Durable Object routes `/get-config` and `/set-config` | `tests/journeys/ecosystem.ts`, `switchSettlement` |

## Executable on every tier (proven by run on 2026-12-14)

### ECO-01 The keys endpoint serves the programmer
As the card programmer, I want the keys endpoint to hand me every key and the URL base the card
must carry, so that a card I write verifies at this Worker.
- Given a card that was never provisioned, when the keys endpoint is asked, then it answers
  `NEW_BOLT_CARD_RESPONSE`, version 1, and five 16-byte keys, and the model card accepts them
  over the same APDU sequence the reference programmer sends.
- Proven by: `tests/journeys/ecosystemJourney.test.ts`, leg `ecosystem-program-and-verify`, step
  `keys-endpoint-serves-the-programmer`; observation `programmed-by: apdu-write`. The sequence
  follows `bolt-card-programmer:app/components/SetupBoltcard.tsx:166` (by reading).
- Executor: model card. Related: `OP-` lifecycle stories in `docs/USER-STORIES.md`.

### ECO-02 A tap verifies, and a tampered tap does not
As the operator, I want the Worker to verify each tap's CMAC, so that a forged tap is refused.
- Given the programmed card, when it taps, then the Worker answers a withdraw request whose `k1`
  is the card's CMAC; when the same tap is presented with one digit of its CMAC flipped, then
  the Worker answers 403.
- Proven by: same leg, step `tap-is-verified` and observation `tampered-cmac-refused: 403`.
- Executor: model card. The Worker's own half is `CH-08` and `IN-15` in `docs/USER-STORIES.md`;
  what this story adds is that a card programmed by the programmer's sequence yields a CMAC the
  Worker accepts. On a real card, reported, not re-run: the card under the bench phone, read by
  the phone, a tampered tap refused 403 by a local Worker (`handoff:NIGHT3-REPORT.md`).

### ECO-03 A Cashu card settles at its backend, and the Worker keeps no ledger for it
As a Cashu cardholder, I want my tap passed to the Cashu backend, so that the mint settles it.
- Given a card switched to `cashu`, when it taps, then the Worker sends the tap's `p` and `c` to
  the configured backend with the card's UID and its own CMAC verdict (`X-BoltCard-CMAC-Validated:
  true`), and passes the backend's withdraw request to the wallet unchanged; the `k1` is the
  backend's, not the card's; the Worker's balance for the card stays 0.
- Proven by: leg `ecosystem-cashu-withdraw`; observations `stub-mint-received-p`,
  `stub-mint-received-c`, `stub-mint-told-cmac-validated`, `k1-is-the-mints-not-the-cards`,
  `worker-ledger-balance: 0`. The Worker's own half is `IN-09` and `IN-10` in
  `docs/USER-STORIES.md`; this story adds the cross-project half (what the backend receives).
- Executor: stub Cashu backend. The real backend: not verified by this unit.

### ECO-04 A Lightning card pays once, through the node
As a Lightning cardholder, I want the callback to pay my wallet's invoice through the Lightning
node, so that I receive the money exactly once.
- Given a card switched to `clnrest`, when the wallet calls the callback with an invoice, then
  the Worker sends one `POST /v1/pay` carrying the invoice and its rune, the node answers
  complete, the wallet gets `200 {"status":"OK"}`, and the same callback again is refused 409
  without the node being asked again.
- Proven by: leg `ecosystem-lightning-withdraw`; observations `stub-node-asked: 1`,
  `stub-node-request: POST /v1/pay`, `stub-node-paid-invoice-is-the-one-sent`. The invoice is
  the Worker's own synthetic one (`/api/fake-invoice`), a stand-in for the wallet's provider.
- Executor: stub Lightning node. A real node on regtest: the executor exists
  (`tests/regtest/run-clnrest-contract.sh`), not run by this unit.

### ECO-05 Every executor prints the same verdict
As the owner, I want a journey that reads the same whichever executor runs it, so that a
difference is a finding and not a formatting accident.
- Given the recorded verdict (`tests/journeys/ecosystemGolden.ts`), when the node tier or the
  real pipeline replays the journey, then each prints exactly that text and the same digest.
- Proven by run on 2026-12-14 in both tiers. A failing leg is reported `failed` and the legs
  after it `skipped`, never passed: pinned by the cases under "a leg is reported, never passed"
  in `tests/journeys/ecosystemJourney.test.ts` (a wrong CMAC key, a refusing node, a backend on
  a host no stub answers, a missing rune).

## Read, not run

### ECO-06 `bolty-cli` programs a card this Worker verifies
As a bench operator, I want the native programmer to write keys this Worker accepts, so that a
card can be programmed without the Android app.
- Status: reported, not re-run. `docs/BOLTY-RS-INTEROP.md` records a measured run over
  `tools/vpcsc/` at `bolty-rs` commit `476ac34`, software only; this unit read that record and
  did not run it.
- Executor: the virtual card in `tools/vpcsc/`, by hand.

### ECO-07 A wipe is never run on a reusable card
As the owner, I want destructive card operations confined to cards named expendable, so that a
reusable card keeps its known key.
- Status: by reading. `boltwipe.py wipe` changes keys 1 to 4 to zeros and key 0 last, then
  clears the NDEF file (`ccid-firmware-rs:host-tools/boltwipe.py:19`); `verify` performs no card
  authentication (`:18`). `AGENTS.md` forbids an irreversible setting or a destructive test on a
  reusable card.
- Executor: none, on purpose. This story is a prohibition, not a flow.

### ECO-08 The oracle agrees across projects
As the line's maintainer, I want one vector set to judge every implementation, so that a
disagreement is settled by provenance and not by vote.
- Status: the Worker's half is proven by the gate (`tests/ntag424Vectors.test.ts:41` pins the
  vendored `tests/conformance/ntag424-vectors/vectors.json` by SHA-256); the other consumers' half is by reading
  (`ntag424-vectors:AGENTS.md:14`). This unit did not run another repository's drift check.

## No executor in this repository today

| Story | Why there is none | The cheapest executor that would close it |
|---|---|---|
| **ECO-09** The programmer app on a phone writes keys; the Worker accepts the card's first tap | Needs a phone with NFC and a card. On the bench the app builds but its NFC reader does not start (reported, not re-run: `handoff:NIGHT3-REPORT.md`). `docs/PROGRAMMER-APP-ON-EMULATOR.md:3` is a plan, never run | Run that plan once, or name the bench phone and card and run the app by hand |
| **ECO-10** A nucula board is the card on the bench, and the Worker verifies its tap | On this branch the harness refuses nucula as a card source by design (`tests/hil/card_source.py:22`): the firmware has no NFC listen mode on the local branch, and the NDEF presentation commands are on `origin/main` only. The harness's own branch (pull request 163, not merged) has a board source; on 2026-12-14 it presented a real card's signed message through the board to the phone, the page read it and the Worker verified it (reported, not re-run: `handoff:W4/hardware-run7`). A tap of the board's own making, with the board's keys, verified by this Worker: not verified | Merge pull request 163, then one harness run in which the board presents its own tap |
| **ECO-11** A phone running boltcard-hce is the card, and the Worker verifies its tap | No executor in this repository. What the cited note proves is the relay only: on 2026-10-25 a reader under test sent its commands through the phone, running boltcard-hce in relay mode, to a real card, and the host read the card's live message three times (`boltcard-hce:AGENTS.md:58`), reported there. No Worker is in that loop: the Worker half of this story is not verified | A `card_source` for the harness that presents an HCE phone, and one recorded run against a local Worker |
| **ECO-12** An Android Cashu wallet reads a nucula-presented request and pays | Lives in `cashu-nfc-matrix`, with phones, by hand (`wallet-matrix:README.md:3`); nothing here drives it | Record one run of the matrix against a local Worker as evidence |
| **ECO-13** A real reader presents a real card to the Worker | `TEST_PROVIDER=usb` exists (`tests/e2e/providers/usb-provider.ts`) but runs only by hand on a card the owner names; no run of it is on record, so the story is not verified | One by-hand run, recorded |
