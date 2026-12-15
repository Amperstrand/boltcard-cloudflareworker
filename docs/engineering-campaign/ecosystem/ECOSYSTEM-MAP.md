# Ecosystem map: the boltcard projects on record, and where each is verified

Written 2026-12-14 (campaign window 4, unit W4-U2), corrected the same day after its review
(unit U2B), on 2026-12-15 after the second review of pull request 169 (issue 173: four
wordings), and on 2026-12-15 after the review of pull request 176 (issue 177: three fork
relationships, replaced by GitHub's answer for each repository). Every statement below carries
where it comes from. Status words mean exactly this:

- **proven by run on 2026-12-14**: this unit executed the named test and read its verdict.
- **by reading**: this unit read the cited file. Nothing was executed.
- **reported, not re-run**: another lane reported it in the campaign's evidence; this unit did not repeat it.
- **not verified**: no evidence either way.

Citations: `path:line` is a file in this repository. `repo-name:path:line` is a file in a
sibling checkout on this host under `/root/src/`, read at the commit named in the table; those
checkouts are not part of this repository and may have moved on. `handoff:file` is a file of the
campaign's handoff directory, outside this repository; it is named, never quoted. A host name is
plain text, never in backticks: the check behind these documents reads a backticked dotted name
as a file citation (`tests/journeys/ecosystemDocs.test.ts:20`).

## 1. The projects

`AGENTS.md` ("Boltcard line canon") calls this a six-repo line. The canon's own table names
those six (`ntag424-vectors:AGENTS.md:23`) and, next to them, two hardware consumers that are
not part of it (`ntag424-vectors:AGENTS.md:30`). The table below lists those eight, four
further first-party projects that meet the line only on a phone or a bench, and the rig; the
last row is third-party. First-party means here: made in the owner's line. For a repository
that is a GitHub account of the owner's, owned or forked (the parent is named where it is a
fork); boltcard-hce and the rig are directories, not repositories, and no repository of their
name appears in the account's list. What is left out, and why, stands under the table.

| Project | Role in a card's journey | Read at | Licence (by reading the checkout) | Verified where |
|---|---|---|---|---|
| **boltcard-cloudflareworker** (this repository) | The read path and the settlement hub: verifies a tap's CMAC, answers the LNURL-withdraw request, settles against its own ledger (`fakewallet`), a Lightning node (`clnrest`), or a backend (`proxy`, `cashu`) | this branch | No licence file at the repository root | unit, Durable Object, integration and browser tiers (`AGENTS.md`, "Test Baseline") |
| **bolt-card-programmer** (fork of boltcard/bolt-card-programmer) | The Android/React Native app that writes the keys the Worker's keys endpoint delivers into an NTAG 424 DNA over IsoDep | `561e3e9` (2026-10-19, `master`); the fork and its parent by the account's repository list, read on 2026-12-15, and called a fork in the vector repository's notes (`ntag424-vectors:AGENTS.md:27`) | No licence file at the repository root | its own `bolt-card-programmer:tests/ntag424Vectors.test.ts`; in this repository only as a model (section 3) |
| **bolt-nfc-android-app** (fork of boltcard/bolt-nfc-android-app) | The original Android provisioning app (React Native): writes keys and NDEF onto an NTAG 424 DNA. Its own note calls it read-mostly and sends new write-path work to bolt-card-programmer (`bolt-nfc-android-app:AGENTS.md:22`) | `3bd58b5` (2026-10-19, `master`) | MIT (`bolt-nfc-android-app:LICENSE.md:1`) | its conformance suite over the vendored vectors, by hand: it has no CI (`bolt-nfc-android-app:AGENTS.md:37`); nothing in this repository |
| **bolty-rs** | Rust workspace: ESP32 firmware and the desktop `bolty-cli` over PC/SC; a native programming and diagnostic peer of the Worker, never a runtime dependency (`docs/engineering-campaign/DECISIONS.md:61`, D-037) | `476ac34` (2026-11-27, `main`) | GNU GPL version 3 (`bolty-rs:LICENSE:1`) | software interop over a virtual card: `docs/BOLTY-RS-INTEROP.md` |
| **ntag424** (not a fork on GitHub; derived from the upstream project of the same name on Codeberg, which is not on GitHub) | The Rust crate both `bolty-rs` and `ccid-firmware-rs` use for EV2, SDM and file operations; a staging area whose changes are meant for upstream (`ntag424:AGENTS.md:20`) | `02f23f5` (2026-10-19, `ai-experiments`); GitHub's answer for the repository (not a fork, no parent), read on 2026-12-15; the two histories compared the same day: the upstream's checkout `ntag424-upstream` at `f540830` (`main`, 2026-05-26) has the same root commit, and all 207 of its commits are in the branch at `02f23f5`, which adds 16 of its own; on GitHub the default branch is 27 ahead of and 0 behind `upstream-sync`, the branch that holds `f540830`; called a fork in its own notes (`ntag424:AGENTS.md:1`) | `MIT OR Apache-2.0` (`ntag424:Cargo.toml:7`); the `LICENSES` directory holds both texts, the MIT one with its copyright line unfilled (`ntag424:LICENSES/MIT.txt:3`) | through its two consumers |
| **ntag424-vectors** | The oracle: one canonical `ntag424-vectors:vectors.json` consumed by independent implementations (`ntag424-vectors:AGENTS.md:14`) | `78410f8` (2026-10-19, `main`) | No licence file at the repository root | the Worker's vendored copy: `tests/ntag424Vectors.test.ts:41` |
| **ntag424-crypto** | Source repository of the AES/CMAC/SUN library the Worker imports as `@ntag424/crypto` (`AGENTS.md`, "Crypto") | `aee2493` (2026-10-19, `main`) | No licence file at the repository root; the package manifest declares `MIT` (`ntag424-crypto:package.json:33`) | through the Worker: `npm run vectors:check` |
| **ccid-firmware-rs** | CCID reader firmware (ESP32, PN7160, MFRC522) and host tools; `ccid-firmware-rs:host-tools/boltwipe.py` verifies and wipes cards over PC/SC (`ccid-firmware-rs:host-tools/boltwipe.py:2`) | `65f6fc0d7` (2026-12-05, `main`) | GPL-2.0-or-later (`ccid-firmware-rs:LICENSE:9`, `ccid-firmware-rs:crates/ccid-core/Cargo.toml:7`); one crate GPL-3.0-or-later (`ccid-firmware-rs:crates/mfrc522-pcd/Cargo.toml:5`) | hardware, by its own bench; nothing in this repository |
| **nucula** (fork of zeugmaster/nucula) | ESP32 Cashu wallet firmware with NFC card emulation on a PN7160 (`nucula:AGENTS.md:3`); on the bench it is the card stand-in and the target of the wallet interop matrix | `36c5f98` (2026-10-30, `research/mcu-money-safety`; 11 ahead of and 7 behind `origin/main`, by `git rev-list`); the fork and its parent by GitHub's answer for the repository, read on 2026-12-15, and said in its own notes (`nucula:AGENTS.md:98`) | No licence file at the repository root | bench, by its own rig |
| **boltcard-hce** | Android host-card-emulation app: a phone that presents a boltcard, either from a local deterministic key or as a relay that forwards a reader's commands to a real card (`boltcard-hce:AGENTS.md:36`, `boltcard-hce:AGENTS.md:45`) | not a git repository on this host | No licence file | the relay half only, on the bench, 2026-10-25: a reader under test read a real card through the phone (`boltcard-hce:AGENTS.md:58`), reported there, not re-run. A Worker verifying a boltcard-hce tap: not verified |
| **cashu-nfc-matrix** (checkout directory `wallet-matrix`) | The NFC interop matrix: Android Cashu wallets with NFC against nucula firmware (`wallet-matrix:README.md:3`) | `ff89d93` (2026-11-17, `main`) | No licence file at the repository root | by hand, with phones |
| **VirtualBoltcardApp** (checkout directory `virtualboltcard`; fork of bitcoin-ring/VirtualBoltcardApp) | Android host-card-emulation app: a phone that presents a boltcard to a point-of-sale reader. Configuring cards over NFC is not supported (`virtualboltcard:README.md:3`) | `5eb1bf1` (2026-10-19, `amperstrand/parity-vectors`) | MIT (`virtualboltcard:LICENSE:1`) | its crypto parity report against the vectors, written on this branch (`virtualboltcard:parity/PARITY.md:37`); reported there, not re-run; nothing in this repository |
| **boltcard-rig** | The vertical test rig: a card stand-in, `bolty-rs` as the read path and a local Worker (`boltcard-rig:RUNBOOK.md:3`). Two directories carry the name, neither a git repository: the October rig on this host (`/root/src/boltcard-rig`) and, on the bench host, the emulator rig that also runs the Worker the bench phone's page talks to (`docs/research/VIRTUALIZED-RIG.md:663`) | October rig: runbook dated 2026-10-17 to 2026-10-19 (`boltcard-rig:RUNBOOK.md:53`). Bench rig: listed over ssh on 2026-12-14 | No licence file in either directory (bench directories, not repositories) | bench rig: the emulator and the virtual-reader proofs, reported there, not re-run (`docs/research/VIRTUALIZED-RIG.md:690`, `docs/research/VIRTUALIZED-RIG.md:748`). October rig: by reading only |
| ntag424-applet, ntag424-upstream | Third-party mirrors (not Amperstrand projects) | n/a | read on 2026-12-14: ntag424-applet is GNU GPL version 3 (`ntag424-applet:LICENSE:1`); ntag424-upstream is `MIT OR Apache-2.0` (`ntag424-upstream:Cargo.toml:7`) | reference only; cite, do not import |

Left out of the table, and why (by the repository list of the owner's account, 2026-12-14):

- **lnforward**, the Cashu backend this Worker proxies to for a `cashu` card (`AGENTS.md`, "Cashu
  Payment Method"). It is a private repository; this map says nothing about it beyond what this
  repository already says.
- **Public repositories of the account with a boltcard name and no checkout on this host**:
  `boltcard`, `boltcard-proxy`, `boltcards`, `Bolty`, `Adafruit-PN532-NTAG424`. Not read: their
  roles are not established here.
- **`nucula-enclosure`**, a companion of nucula, left out for another reason: it has no role in
  a card's journey. A directory of that name is under the source root, not a git checkout; its
  README describes a parametric, 3D-printable enclosure for the Nucula board
  (`nucula-enclosure:README.md:5`, read on 2026-12-15; no commit to name).
- **No repository of the names boltcard-hce or boltcard-rig** appears in that list; both are on
  record above through their directories only.

Two findings a reader should not trip over:

- **ccid-firmware-rs and bolty-rs are copyleft.** They are design references and bench peers for
  this Worker. No source from either may be copied into this repository; interoperation is over
  documented APDUs and HTTP only.
- **Eight of the thirteen first-party projects in the table have no licence file at their
  root** (this repository, bolt-card-programmer, ntag424-vectors, ntag424-crypto, nucula,
  boltcard-hce, cashu-nfc-matrix, and the rig, whose two directories hold no licence of their
  own), by reading each checkout's root on 2026-12-14 (the roots on this host listed again on
  2026-12-15). So whether code, vectors or prose may cross between them is not written down
  anywhere. Two of the eight supply this repository directly: the vendored oracle
  (`tests/conformance/ntag424-vectors/vectors.json`) comes from ntag424-vectors, and the
  `@ntag424/crypto` dependency from ntag424-crypto, which declares MIT in its manifest and ships
  no licence text. This unit changed nothing about it; it is the owner's decision (see the final
  report, "Changes needed outside my ownership").

## 2. Hardware and bench assets

| Asset | What it is in the line | Source |
|---|---|---|
| ACS ACR1252 USB reader | The PC/SC reader the bench and the USB test provider use | `docs/HARDWARE-TESTING.md:29`; `tests/e2e/providers/usb-provider.ts:24` (through the `pcscd` bridge) |
| NTAG 424 DNA cards | The real card; the ACR1252 presents one in Type 4 Tag mode | reported, not re-run: campaign handoff `handoff:NIGHT3-REPORT.md` (2026-12-13) |
| Nucula board (ESP32 XIAO-C3 + PN7160) | A card emulator that presents NDEF; `nfc url` and `nfc ndef` commands and the sleep re-select fix are on `origin/main` only (`nucula` commits `346fd91`, `95ca3cf`), not in the local branch | by reading the nucula checkout, 2026-12-14 |
| Android phone | A phone as the card, by host-card emulation (boltcard-hce, VirtualBoltcardApp); and as the reader, in the bench harness | `tests/hil/README.md:1`; `virtualboltcard:README.md:2` |
| labgrid places | Hardware is reached only through labgrid places, acquired and released per run (`nucula:AGENTS.md:123`); the place `nucula-c3` is named in the boltcard-hce provenance note (`boltcard-hce:AGENTS.md:58`); this harness takes a bench lock before any place (`tests/hil/README.md:31`) | by reading |
| A virtual NTAG 424 DNA | `tools/vpcsc/` (a virtual card behind a lane-private `pcscd`) for software-only PC/SC work | `docs/BOLTY-RS-INTEROP.md:3` |
| A local Lightning node | Docker regtest, opt-in and local only | `tests/regtest/run-clnrest-contract.sh` |

A rule that crosses projects: the ACR1252 automatic-polling register is EEPROM
(`boltcard-hce:AGENTS.md:14`), and writing it from a bench session is forbidden in boltcard-hce
(`boltcard-hce:AGENTS.md:24`), while the nucula rig's NDEF presentation writes that register
first, to quiet the polling (`nucula:AGENTS.md:43`, `nucula:AGENTS.md:46`). Two projects, one
reader, opposite rules. Whoever shares a bench between them resolves this first.

## 3. Test assets by project, and what each can and cannot prove

| Where | Asset | Runs without hardware | In CI | Proves | Cannot prove |
|---|---|---|---|---|---|
| this repository | `tools/ntag424/` — the pure-APDU NTAG 424 DNA model | yes | yes | the Worker's side of EV2, SDM mirroring and SUN against the model | a real chip's timing, its random fill, a reader's quirks |
| this repository | `tests/journeys/` — the journey runner, the arithmetic card and the model card programmed as the reference programmer programs (`tests/journeys/cards.ts:5`, following `bolt-card-programmer:app/components/SetupBoltcard.tsx:166`) | yes | yes (node tier) | one journey data file reads the same on every executor | that the programmer app itself runs |
| this repository | `tests/adapters/fakes/` — stub Cashu backend, stub Lightning node, stub proxy | yes | yes | the Worker's side of each settlement contract, including failure shapes | the real backend's behaviour |
| this repository | `tests/journeys/ecosystem.json`, run by `tests/journeys/ecosystemJourney.test.ts` (node) and `tests/integration/ecosystemJourney.test.ts` (pipeline) | yes | yes | the cross-project journey of `docs/engineering-campaign/ecosystem/USER-STORIES-ECOSYSTEM.md`, one verdict per leg | anything on the right-hand side of a stub |
| this repository | `tests/e2e/` — a real browser with the virtual card, or a USB reader (`TEST_PROVIDER=usb`) | virtual: yes; USB: no | virtual: yes | the pages, the session and CSRF, the client JavaScript | a physical card in the virtual mode |
| this repository | `tools/vpcsc/` + `docs/BOLTY-RS-INTEROP.md` | yes (software reader) | `bolty-cli` interop: no, by hand. The virtual reader's own round trip: a capability-gated nightly job (`.github/workflows/ci-extended.yml:146`) | `bolty-cli` against this Worker's key derivation | a physical reader |
| this repository | `tests/regtest/` | yes (Docker) | no, opt-in | the `clnrest` adapter against a real Core Lightning | mainnet |
| this repository | `tests/hil/` — phone-as-reader harness; fake suite and, by hand, hardware | fake suite: yes (`tests/hil/README.md:44`); hardware: no | no: local only, nothing in `.github/` invokes it (`tests/hil/README.md:8`) | the bench procedure itself, under fakes; with hardware, a real card and a real reader | the harness refuses nucula as a card source by design (`tests/hil/card_source.py:22`) |
| bolt-card-programmer | `bolt-card-programmer:tests/ntag424Vectors.test.ts`, `bolt-card-programmer:tests/conformance/` | yes | not verified | the app's crypto against the vectors | the NFC write path (needs a phone) |
| bolt-nfc-android-app | its vectors test over the vendored oracle suite (`bolt-nfc-android-app:AGENTS.md:42`) | yes | no (`bolt-nfc-android-app:AGENTS.md:37`) | the app's crypto against the vectors | the NFC write path, which needs a phone and a card |
| VirtualBoltcardApp | its crypto parity harness over the vectors (`virtualboltcard:parity/PARITY.md:3`) | not verified | not verified | the app's card cryptography against the vectors, at the commit read | a point-of-sale reader accepting its emulated card; anything about this Worker |
| boltcard-rig | the October rig's scripts (`boltcard-rig:sun.py`, `boltcard-rig:virtual-boltcard.py`, `boltcard-rig:roundtrip.py`) and the bench rig's two proof scripts | yes | no, by hand | the vertical on stand-ins: a card emulator and a virtual NTAG 424 behind a virtual PC/SC reader, read by `bolty-rs` (`boltcard-rig:RUNBOOK.md:3`); on the bench host, the emulator and the virtual reader (`docs/research/VIRTUALIZED-RIG.md:690`, `docs/research/VIRTUALIZED-RIG.md:748`) | a physical card in a physical reader; the deployed Worker |
| bolty-rs, ccid-firmware-rs, nucula, boltcard-hce, cashu-nfc-matrix | their own tests and rigs | partly | not verified | their own behaviour | their interoperation with this Worker, except through the assets above |

## 4. What is proven on hardware today

Every run below was made elsewhere in the campaign, by its lanes or its orchestrator, against a
**local** Worker (the rig's Worker on the bench host, on a loopback address), never against a
deployment. This unit ran no hardware and wrote to no card: all of it is **reported, not
re-run**, read in the campaign's handoff records on 2026-12-14.

- **Night of 2026-12-13** (`handoff:NIGHT3-REPORT.md`). A real NTAG 424 card lying under the
  bench phone logged in four times: the phone's browser read the card (the phone as the reader),
  and the local Worker, holding a test issuer key, accepted each tap as valid. The taps were
  signed in software and written onto the card from the phone; the card did not sign by itself.
  A tampered tap was refused with 403 on both routes. A second card on the ACR1252 reader was
  identified and read in full (an NTAG 424 DNA in Type 4 Tag mode); no tap went from that reader
  to any Worker that night. The programmer app was built and installed, but its own NFC reader
  does not start.
- **2026-12-14, by hand, by run** (`handoff:RUNBOOK-WINDOW4.md`, progress log). In the morning
  a tap signed in software was written to the card through the reader and read back by the
  reader; the Worker accepted it (200). The same message, presented by the board under the
  phone, logged the page in, and the Worker's log shows that login as CMAC-valid (counter 1;
  `handoff:W4/relay-run1-worker-log-line-20261214T0919Z.json`). At 11:33Z `bolty-cli` burned
  the card on the reader with the local issuer key and a signing template: two reads through the
  reader differ, and the Worker answers a read with a full withdraw request (200), so the card
  signs by itself now. Two minutes later a fresh tap read from the card through the reader (its
  own signature, counter 3) was presented by the board under the phone: the page read it and
  logged in, and the Worker's log shows that login as CMAC-valid
  (`handoff:W4/relay-run2-worker-log-line-20261214T1135Z.json`).
- **2026-12-14, by the harness, unattended** (`handoff:W4/hardware-run7`). The harness ran the
  whole circuit on real hardware on its own branch (pull request 163, not merged): it read the
  card on the ACR1252, the board presented the card's message under the phone, the page held the
  reader for the whole window (11 of 11 samples over 60 seconds), read the tag and sent the
  login to its own Worker, which answered 200 and logged the tap as CMAC-valid; the browser
  stayed in the foreground in every sample. The run's third verdict, that no tag dispatch
  reached another app, rests on an **empty witness**: the log the harness took from the phone is
  a 0-byte file, and that verdict passes whenever a tap was seen and no dispatch event is in the
  log. It is a known finding against the harness (the review of pull request 163). The run
  therefore proves that the page received the tap and the Worker verified it, and nothing about
  what else the phone did with the tag.
- **Not verified**: that the programmer app writes a card on a phone (ECO-09); that a tap
  presented by a boltcard-hce phone is verified by this Worker (ECO-11); that an Android Cashu
  wallet pays a nucula-presented request (ECO-12); the USB provider of this repository (ECO-13);
  a tap of the board's own making, with the board's keys, verified by this Worker (ECO-10, beyond
  the relay of a real card's message above); and anything against a deployed Worker.
