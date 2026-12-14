# Ecosystem map: what each Amperstrand boltcard project is, and where it is verified

Written 2026-12-14 (campaign window 4, unit W4-U2). Every statement below carries where it
comes from. Status words mean exactly this:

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

`AGENTS.md` calls this a six-repo line whose canon is `ntag424-vectors:AGENTS.md`. The table
lists those six and four further first-party projects that meet the line only on the bench;
the last row is third-party.

| Project | Role in a card's journey | Read at | Licence (by reading the checkout) | Verified where |
|---|---|---|---|---|
| **boltcard-cloudflareworker** (this repository) | The read path and the settlement hub: verifies a tap's CMAC, answers the LNURL-withdraw request, settles against its own ledger (`fakewallet`), a Lightning node (`clnrest`), or a backend (`proxy`, `cashu`) | this branch | No licence file at the repository root | unit, Durable Object, integration and browser tiers (`AGENTS.md`, "Test Baseline") |
| **bolt-card-programmer** | The Android/React Native app that writes the keys the Worker's keys endpoint delivers into an NTAG 424 DNA over IsoDep | `561e3e9` (2026-10-19, `master`) | No licence file at the repository root | its own `tests/ntag424Vectors.test.ts`; in this repository only as a model (section 3) |
| **bolty-rs** | Rust workspace: ESP32 firmware and the desktop `bolty-cli` over PC/SC; a native programming and diagnostic peer of the Worker, never a runtime dependency (`docs/engineering-campaign/DECISIONS.md:61`, D-037) | `476ac34` (2026-11-27, `main`) | GNU GPL version 3 (`bolty-rs:LICENSE:1`) | software interop over a virtual card: `docs/BOLTY-RS-INTEROP.md` |
| **ntag424** (fork of jannschu/ntag424) | The Rust crate both `bolty-rs` and `ccid-firmware-rs` use for EV2, SDM and file operations; a staging area whose changes are meant for upstream (`ntag424:AGENTS.md:16`) | `02f23f5` (2026-10-19, `ai-experiments`) | `LICENSES` directory present; terms not read | through its two consumers |
| **ntag424-vectors** | The oracle: one canonical `ntag424-vectors:vectors.json` consumed by independent implementations (`ntag424-vectors:AGENTS.md:14`) | `78410f8` (2026-10-19, `main`) | Not read | the Worker's vendored copy: `tests/ntag424Vectors.test.ts:41` |
| **ntag424-crypto** | Source repository of the AES/CMAC/SUN library the Worker imports as `@ntag424/crypto` (`AGENTS.md`, "Crypto") | `aee2493` (2026-10-19, `main`) | Not read | through the Worker: `npm run vectors:check` |
| **ccid-firmware-rs** | CCID reader firmware (ESP32, PN7160, MFRC522) and host tools; `ccid-firmware-rs:host-tools/boltwipe.py` verifies and wipes cards over PC/SC (`ccid-firmware-rs:host-tools/boltwipe.py:2`) | `65f6fc0d7` (2026-12-05, `main`) | GPL-2.0-or-later (`ccid-firmware-rs:LICENSE:1`, `ccid-firmware-rs:crates/ccid-core/Cargo.toml:1`); one crate GPL-3.0-or-later (`ccid-firmware-rs:crates/mfrc522-pcd/Cargo.toml:1`) | hardware, by its own bench; nothing in this repository |
| **nucula** | ESP32 Cashu wallet firmware with NFC card emulation on a PN7160 (`nucula:AGENTS.md:3`); on the bench it is the card stand-in and the target of the wallet interop matrix | `36c5f98` (2026-10-30, `research/mcu-money-safety`; 11 ahead of and 7 behind `origin/main`, by `git rev-list`) | No licence file at the repository root | bench, by its own rig |
| **boltcard-hce** | Android host-card-emulation app: a phone that presents a boltcard | not a git repository on this host | No licence file | bench, 2026-10-25 (`boltcard-hce:AGENTS.md:58`), reported there, not re-run |
| **cashu-nfc-matrix** (checkout directory `wallet-matrix`) | The NFC interop matrix: Android Cashu wallets with NFC against nucula firmware (`wallet-matrix:README.md:3`) | `ff89d93` (2026-11-17, `main`) | Not read | by hand, with phones |
| ntag424-applet, ntag424-upstream | Third-party mirrors (not Amperstrand projects) | n/a | third-party terms | reference only; cite, do not import |

Two findings a reader should not trip over:

- **ccid-firmware-rs and bolty-rs are copyleft.** They are design references and bench peers for
  this Worker. No source from either may be copied into this repository; interoperation is over
  documented APDUs and HTTP only.
- **Four projects have no licence file at their root** (this repository, bolt-card-programmer,
  nucula, boltcard-hce), by reading on 2026-12-14. Whether code, vectors or prose may cross
  between them is therefore not written down anywhere. This unit changed nothing about it; it is
  the owner's decision (see the final report, "Changes needed outside my ownership").

## 2. Hardware and bench assets

| Asset | What it is in the line | Source |
|---|---|---|
| ACS ACR1252 USB reader | The PC/SC reader the bench and the USB test provider use | `docs/HARDWARE-TESTING.md:29`; `tests/e2e/providers/usb-provider.ts:24` (through the `pcscd` bridge) |
| NTAG 424 DNA cards | The real card; the ACR1252 presents one in Type 4 Tag mode | reported, not re-run: campaign handoff `handoff:NIGHT3-REPORT.md` (2026-12-13) |
| Nucula board (ESP32 XIAO-C3 + PN7160) | A card emulator that presents NDEF; `nfc url` and `nfc ndef` commands and the sleep re-select fix are on `origin/main` only (`nucula` commits `346fd91`, `95ca3cf`), not in the local branch | by reading the nucula checkout, 2026-12-14 |
| Android phone | Host-card emulation (boltcard-hce) and the phone-as-reader bench harness | `tests/hil/README.md:1` |
| labgrid places | Hardware is reached only through labgrid places, acquired and released per run (`nucula:AGENTS.md:123`); the place `nucula-c3` is named in the boltcard-hce provenance note (`boltcard-hce:AGENTS.md:58`); this harness takes a bench lock before any place (`tests/hil/README.md:31`) | by reading |
| A virtual NTAG 424 DNA | `tools/vpcsc/` (a virtual card behind a lane-private `pcscd`) for software-only PC/SC work | `docs/BOLTY-RS-INTEROP.md:3` |
| A local Lightning node | Docker regtest, opt-in and local only | `tests/regtest/run-clnrest-contract.sh` |

A rule that crosses projects: the ACR1252 automatic-polling register is EEPROM, and writing it
from a bench session is forbidden in boltcard-hce (`boltcard-hce:AGENTS.md:14`), while the nucula
rig's NDEF presentation writes that register first (`nucula:AGENTS.md:46`). Two projects, one
reader, opposite rules. Whoever shares a bench between them resolves this first.

## 3. Test assets by project, and what each can and cannot prove

| Where | Asset | Runs without hardware | In CI | Proves | Cannot prove |
|---|---|---|---|---|---|
| this repository | `tools/ntag424/` — the pure-APDU NTAG 424 DNA model | yes | yes | the Worker's side of EV2, SDM mirroring and SUN against the model | a real chip's timing, its random fill, a reader's quirks |
| this repository | `tests/journeys/` — the journey runner, the arithmetic card and the model card programmed as the reference programmer programs (`tests/journeys/cards.ts:5`, following `bolt-card-programmer:app/components/SetupBoltcard.tsx:166`) | yes | yes (node tier) | one journey data file reads the same on every executor | that the programmer app itself runs |
| this repository | `tests/adapters/fakes/` — stub Cashu backend, stub Lightning node, stub proxy | yes | yes | the Worker's side of each settlement contract, including failure shapes | the real backend's behaviour |
| this repository | `tests/journeys/ecosystem.json`, run by `tests/journeys/ecosystemJourney.test.ts` (node) and `tests/integration/ecosystemJourney.test.ts` (pipeline) | yes | yes | the cross-project journey of `docs/engineering-campaign/ecosystem/USER-STORIES-ECOSYSTEM.md`, one verdict per leg | anything on the right-hand side of a stub |
| this repository | `tests/e2e/` — a real browser with the virtual card, or a USB reader (`TEST_PROVIDER=usb`) | virtual: yes; USB: no | virtual: yes | the pages, the session and CSRF, the client JavaScript | a physical card in the virtual mode |
| this repository | `tools/vpcsc/` + `docs/BOLTY-RS-INTEROP.md` | yes (software reader) | no, by hand | `bolty-cli` against this Worker's key derivation | a physical reader |
| this repository | `tests/regtest/` | yes (Docker) | no, opt-in | the `clnrest` adapter against a real Core Lightning | mainnet |
| this repository | `tests/hil/` — phone-as-reader harness; fake suite and, by hand, hardware | fake suite: yes | fake suite only | the bench procedure itself, under fakes; with hardware, a real card and a real reader | the harness refuses nucula as a card source by design (`tests/hil/card_source.py:22`) |
| bolt-card-programmer | `tests/ntag424Vectors.test.ts`, `tests/conformance/` | yes | not verified | the app's crypto against the vectors | the NFC write path (needs a phone) |
| bolty-rs, ccid-firmware-rs, nucula, boltcard-hce, cashu-nfc-matrix | their own tests and rigs | partly | not verified | their own behaviour | their interoperation with this Worker, except through the assets above |

## 4. What is proven on hardware today

- **Reported, not re-run** (campaign handoff `handoff:NIGHT3-REPORT.md`, 2026-12-13): a real NTAG 424 card
  on the ACR1252 logs in against a local Worker with an issuer key; a tampered tap is refused 403;
  the card is an NTAG 424 DNA in Type 4 Tag mode; the programmer app builds but its NFC reader does
  not start on the bench phone; the card signing with its own key and the relay to the deployed
  service are not proven.
- **Not verified**: every hardware story in `docs/engineering-campaign/ecosystem/USER-STORIES-ECOSYSTEM.md`
  that this unit lists as hardware-only. This unit ran no hardware and wrote to no card.
