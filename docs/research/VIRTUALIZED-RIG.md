# VIRTUALIZED-RIG — a phone in the loop without a phone in the hand

Written from verified state at `w2/F1-virtualized-rig`, based on `main@34c0331` (2026-12-12). Unit F1w of window 2 is a
spike: this document records what exists, what was run on this host, and a design. It changes no code.

How to read the labels:

- **Verified by run**: a command was executed in this unit and its output read. The log is named in section 5.
- **Verified by reading**: the cited file was read, not executed.
- **Snippet**: only a search-result summary was seen; the page itself was not fetched.
- **Inference**: a conclusion drawn here from cited facts. It is not itself a fact.
- **Not verified**: exactly that.

Status of this document: **checkpoint**. Section 1 is complete. Sections 2, 3 and 4 are added by the commits that follow.

## 1. Inventory — what exists today

### 1.1 This repository

There are already four ways to present a card to this Worker. They are ordered below by how much of the real world sits
between the tap and the Worker.

| # | Executor | Where | What sits between a tap and the Worker |
|---|---|---|---|
| A | Deterministic tap data | `@ntag424/crypto` via the test helpers | nothing: `p` and `c` are computed and passed to a handler |
| B | Standalone SUN generator | `tools/vpcsc/sun.py` | nothing: a Python process computes `p`, `c` and the NDEF record |
| C | Browser virtual card | `static/js/virtual-card-sim.js`, `tests/e2e/providers/`, `tests/e2e/support/` | a real browser, a mock `NDEFReader`, the real page scripts, HTTP |
| D | Virtual PC/SC reader | `tools/vpcsc/` | a virtual card process, `vpcd`, a lane-private `pcscd`, PC/SC, HTTP |
| E | Physical reader bridge | `scripts/pcscd-bridge.py`, `tests/e2e/providers/usb-provider.ts` | a real card, a real reader, the system `pcscd` |

What each one proves, and where that is written down:

- **A** — State and limits are recorded in `docs/engineering-campaign/SIMULATOR-FIDELITY.md:9-19`. The oracle is
  independent of the implementation (NXP AN12196 vectors, the deterministic key derivation specification, three outside
  BOLT 11 decoders), "verified by run: `npm run vectors:check` 49 pass" (`SIMULATOR-FIDELITY.md:12`). Not re-run in this
  unit. "Physical timing, polling and field-loss behaviour of a real card" is **not modelled** (`SIMULATOR-FIDELITY.md:16`).
- **B** — `EmulatedCard` (`tools/vpcsc/sun.py:135`) builds a full tap: `derive_keys` (`:51`), `make_p` (`:73`), `make_c`
  (`:81`), `build_ndef_uri` (`:108`). Its self-test (`:175`) passed in this unit: "sun.py selftest: ALL PASS
  (DETERMINISTIC.md K1 vector, AN12196 Table 5, round-trip, NDEF)". Verified by run (section 2.2).
- **C** — `MockNDEFReader` (`static/js/virtual-card-sim.js:39-70`) resolves `scan()` at once and is fired by hand. The page
  overrides `navigator.permissions.query` so that `nfc` reports `granted` (`:72-80`). The SUN arithmetic in the page is a
  second implementation, on aes-js (`:130-216`). `performVirtualTap` (`:237-267`) fires `onreading` on every active mock
  reader, or else navigates to `/?p=&c=` (`:269-276`). The card persists in browser storage under `virtual_boltcard`
  (`:2`, `:14-16`). Hooks for tests: `_vcTap` and `_vcGetKeys` (`:365-377`).
  - Verified by reading: nothing in `virtual-card-sim.js` fires `onreadingerror`. The property is declared (`:41`) and
    never called. The browser executor therefore has no failure injection of its own.
  - `tests/e2e/support/nfc-test-fixtures.ts:66-101` (`simulateNFCTap`) takes `p` and `c` from a provider (`:75`), rebuilds
    the URL on `https://<hostname>[:port]` (`:80-84`) and fires `window.__mockNFC.simulateTap` (`:87-94`). That is a second
    mock, `MOCK_NDEF_READER_SCRIPT` (`:22`).
  - One interface, `CardProvider`, for all card sources (`tests/e2e/providers/provider.ts:29-39`), chosen by
    `TEST_PROVIDER` (`tests/e2e/providers/index.ts:11-21`). `VirtualProvider` drives the real `/virtual` page
    (`virtual-provider.ts:15-20`); its `burn` and `wipe` return the cached UID and do nothing (`:42-54`).
  - Limits already on record: NFC unavailability, cancelled scanning, duplicate read events, rapid sequential presentations,
    card switching and keyboard-wedge input are "not verified in this campaign"; real Web NFC is "not exercised"
    (`SIMULATOR-FIDELITY.md:31-32`).
- **D** — `BoltNdefCard` (`tools/vpcsc/virtual_ntag424.py:59`), "Minimal ISO 7816-4 / NFC Forum Type-4-Tag NDEF card served
  over vpcd". Six error models live in the card (`:50-54`); three more are launcher-level: `multiple_readers`
  (`tools/vpcsc/up.sh:37-45`), `reader_disconnected` (`:86-89`), `pcscd_restart` (`:94`). `roundtrip.py` runs all nine
  (`tools/vpcsc/roundtrip.py:40-48`) and states the expectation at `:16`: "All 9 error models -> each produces a
  characterized failure". Defaults: card port 35990 (`virtual_ntag424.py:194`), Worker port 8896 (`roundtrip.py:257`).
  - Not implemented: authentication, key change, personalisation, secure messaging; and it is not part of an automated
    tier — `tests/vpcsc` skips when the venv, `vpcd` and the lane `pcscd` are absent
    (`tests/vpcsc/roundtrip.vpcsc.mjs:38-46`, `SIMULATOR-FIDELITY.md:41-42`).
- **E** — an HTTP bridge over PC/SC: `/status`, `/tap`, `/card-info`, `/inspect` (`scripts/pcscd-bridge.py:1452-1471`) and
  the two destructive endpoints `/burn`, `/wipe` (`:1485-1487`). `UsbProvider` talks to it at `PCSCD_BRIDGE_URL`, default
  `http://localhost:4321` (`tests/e2e/providers/usb-provider.ts:12`), and shells out to `bolty-cli` to burn and wipe
  (`:70-97`). Not executed in this unit (the campaign rule; `SIMULATOR-FIDELITY.md:51-52`). `bolty-cli` is not present on
  this host at the default path, which is a macOS path (`usb-provider.ts:15`). Not verified beyond that reading.

The pages a phone would show are ordinary scripts, and they already accept a tap without NFC:

- `static/js/card-dashboard.js` takes `p` and `c` from the page URL (`:461-469`, `:676-683`) or from a reading event
  (`:491-508`), then calls `GET /card/info?p=&c=` (`:301`).
- `static/js/nfc-gate.js` is a passive gate: on a reading it navigates to a same-origin `/?p=&c=` (`:56-70`).
- `static/js/nfc.js` decides NFC support by one test, `'NDEFReader' in window` (`:3-5`), and `createNfcScanner` builds on it
  (`:92-162`).

Two documents already frame the work:

- `docs/engineering-campaign/SIMULATOR-FIDELITY.md` defines the four levels and what each cannot confirm.
- `docs/research/TESTING-AUTOMATION.md:210` ranks a "Capability-gated stories-as-data scenario runner" eighth. It names
  `specte-rs` (`spec/stories/*.json`) and `cashu-nfc-matrix` (`matrixctl plan`) as prior art and gives an acceptance test:
  "At least 3 core card journeys are declared once in `tests/scenarios/*.json`, execute unchanged against both integration
  and browser (`tests/e2e/scenarios.spec.ts`) providers, and explicitly report capability skips when run without reader
  hardware." No such file exists at this commit (verified by reading the tree: `tests/scenarios/` is absent).

### 1.2 Sibling repositories

Read only; nothing was changed or executed.

| Repository | Commit read | What it offers to a virtualized rig |
|---|---|---|
| `boltcard-hce` (`/root/src/boltcard-hce`) | no commit id: the directory has no `.git` | an Android HCE app that emulates a bolt card |
| `ccid-firmware-rs` `host-tools` | `65f6fc0d7` (`main`) | a phone-as-modem HCE relay with the card brain on the host |
| `bolt-nfc-android-app` | `3bd58b5` (`master`) | the legacy provisioning app (write path) |
| `bolt-card-programmer` (`/root/src/bolt-card-programmer`) | `561e3e9` | the successor provisioning app (write path) |
| `Amperstrand/cashu-nfc-matrix` | `25ced2a2` (`main`, via `gh api`) | wallet drivers, soaks, a field arbiter, a stateful card model |

- **`boltcard-hce`** — `HceBoltcardService.processCommandApdu` forwards each APDU either to a relay target or to a local
  emulator (`app/src/main/kotlin/dev/boltcard/hce/HceBoltcardService.kt:26-36`). The emulator answers SELECT and READ BINARY
  and nothing else (`core/src/main/kotlin/dev/boltcard/hce/core/T4tNdefEmulator.kt:44-65`); it regenerates the NDEF on every
  select of the NDEF file (`:92-96`, `:106-111`); its capability container denies writes (`:26-36`). The counter is
  persisted before the URL is served, so a crash cannot rewind it (`HceBoltcardService.kt:58-63`). AIDs registered:
  `D2760000850101`, `A000000151`, `D27600012401`, category `other`, `requireDeviceUnlock="false"`
  (`app/src/main/res/xml/apduservice.xml:4-15`). Unit tests exist for the crypto and the emulator
  (`core/src/test/kotlin/dev/boltcard/hce/core/`). Not run in this unit.
  - Relay mode ("bench-proven", `AGENTS.md:36-65`): the phone forwards every APDU over TCP to a bridge that drives a real
    NTAG 424 in an ACR1252. "Strict semantics: any relay error returns 6D00 (never local emulation), so a test run can
    never silently mix sources." Two caveats are recorded there: the RF-level UID is the phone's random ID, and the
    bridge host and phone are on another machine (`ai-legion-small`) than this one.
  - `tools/acr1252_taploop.py` is an overnight loop: reader, Type-4 read, `GET` the URI against a local Worker, one JSONL
    line per tap (`:1-14`). It needs the physical reader.
- **`ccid-firmware-rs` `host-tools`** — the reverse arrangement: "The phone ... is an RF modem: it forwards every C-APDU the
  reader sends to this process and returns whatever we answer" (`host-tools/hce_relay.py:4-6`). Backends: `static`,
  `script`, `pcsc` (`:12-18`); instruments `--delay-ms`, `--once`, `--journal`, `--meta` (`:20-28`). Failure is explicit:
  "the session dies, the phone socket closes, nothing is retried" (`:33-36`). A default-deny policy gates any command that
  would reach a physical card (`:190-198`, `Ntag424ReadOnlyPolicy` at `:220`). The app (`host-tools/hce-relay-app/`,
  `com.amperstrand.benchrelay`) declares a `HOST_APDU_SERVICE` (`AndroidManifest.xml:32-42`), a foreground service that owns
  the socket (`:24-31`) and a reader-mode activity for a second phone (`:45-47`). Its runbook states the pass condition:
  the C-APDU appears in the relay log "NOT merely a SW from the phone" (`RUNBOOK.md:51-58`). It also records that on that
  Samsung phone the system answers some AIDs itself, so routing had to be moved to the payment group
  (`AndroidManifest.xml:15-19`).
  - The same directory holds `vpcd_card_server.py`, `specter_sim_relay.py`, `nucula-ccid-broker.py` and
    `pcscd_disturbance.py`. Their names only were read.
- **`bolt-nfc-android-app`** — the legacy write path. Its manifest registers `NDEF_DISCOVERED`, `TAG_DISCOVERED` and
  `TECH_DISCOVERED` with no data filter, and the `boltcard` and `boltcardnfc` schemes
  (`android/app/src/main/AndroidManifest.xml:15-29`). "No CI; off-device verification is the conformance suite below — the
  NFC write path itself still needs a physical card. Treat it as read-mostly." (`AGENTS.md:33-38`). Provisioning checks
  that key 1 is at its factory version and refuses otherwise (`src/components/SetupBoltcard.js:97-100`).
- **`bolt-card-programmer`** — "Do not build new provisioning features here [in the fork] — new write-path work belongs in
  bolt-card-programmer" (`bolt-nfc-android-app/AGENTS.md:22-25`). It is an Expo app (`AGENTS.md:5`). Read to line 120 only.
- **`cashu-nfc-matrix`** — the closest thing to the rig this document designs, for Cashu rather than bolt cards.
  - `drivers/base.py` defines one `WalletOps` interface (`wipe`, `ensure_ready`, `add_mint`, `balance_sats`,
    `request_payment`, `await_payment`, `send_payment_token`, `screen_state`, `is_armed`), so that "suites express flows
    against the interface (parametrized over wallets x readers)".
  - `bench/payment_soak.py`: "N x full NFC payment cycles through one reader", with an exact invariant — "balance must
    increase by exactly AMOUNT-1 (input fee) every cycle".
  - `bench/tap_soak.py --virtual` substitutes a card model for the phone: "Zero silicon, zero phone, zero labgrid places;
    JSONL rows are tagged mode=virtual". The README is explicit about the limit: the physical mode proves "the REAL
    exchange — wallet app behavior, HCE serving, RF/timing on actual silicon"; the virtual mode proves "transport +
    protocol only ... It does NOT prove RF/timing/HCE" (`bench/vpicc/README.md`, "What each mode proves").
  - `bench/vpicc/` is a stateful NTAG 424 model vendored from `bolty-rs`, "57/57 byte-exact against the committed golden",
    with a rule worth copying: "Do NOT raise READ_BUDGET without a golden re-pin". Its slot is port 35970; this repository's
    virtual card defaults to 35990 (`tools/vpcsc/virtual_ntag424.py:194`), so the two do not collide. Verified by reading
    both defaults.
  - `bench/field_arbiter.py`: "Exactly one reader owns the RF field per test phase; the others are muted." It is hardware
    specific (USB unbind, a broker service) and belongs to another host.
  - Two dispatch facts recorded on that bench, both relevant to section 3.3: the bench bolt card HCE apps "conflict with
    wallets on D2760000850101 (AppChooser popup + SELECT hang)" (`README.md`, matrix table), and "A SELECT NDEF during
    ambiguous routing HANGS (Android waits for the user's app choice) — always ensure exactly one candidate service first"
    (`bench/PROTOCOL.md`, "Transport").

### 1.3 Outside this organisation

- **The Android Emulator and NFC.** The emulator overview lists what it simulates — "incoming phone calls and text
  messages ... the location of the device ... network speeds ... rotation and other hardware sensors ... the Google Play
  Store" (https://developer.android.com/studio/run/emulator). NFC is not in that list. That is an absence, not a statement,
  and no official page saying "the Emulator has no NFC" was found in this unit. Community sources, seen as snippets only:
  "enabling NFC hardware support in the emulator is not offered" (https://stackoverflow.com/questions/9756167) and a request
  to attach a USB reader to the emulator (https://android.stackexchange.com/questions/221898). What this host's emulator
  actually reports is measured in section 2.1.
- **AOSP has a virtual NFC controller.** Casimir "aims to provide virtual tag discovery and emulation for NFC applications,
  in order to unlock NFC capability in various testing contexts. Casimir includes a virtual NFCC implementation". Supported:
  "technologies: NFC_A. Supported protocols: ISO_DEP, NFC_DEP" (https://android.googlesource.com/platform/system/nfc/+/55476a10953210a21eb7b030b2247fc303f1e408/tools/casimir/README.md).
  It is built into Cuttlefish, the crosvm-based virtual device (https://source.android.com/docs/devices/cuttlefish; the
  Cuttlefish repository installs a `Casimir` component — https://android.googlesource.com/device/google/cuttlefish). It is
  not installed on this host, and whether it serves a Type 4 Tag read and HCE end to end is **not verified** here.
- **How Android dispatches a tag** (https://developer.android.com/develop/connectivity/nfc/nfc, fetched in full):
  - Three intents in priority order: `ACTION_NDEF_DISCOVERED`, `ACTION_TECH_DISCOVERED`, `ACTION_TAG_DISCOVERED`.
  - `EXTRA_NDEF_MESSAGES` "is mandatory on `ACTION_NDEF_DISCOVERED` intents"; `EXTRA_TAG` is "(required)".
  - "If more than one application can handle the intent, the Activity Chooser is presented so the user can select the
    Activity."
  - "Starting in Android 16, scanning NFC tags that store web links (that is, the URI scheme is "http://" or "https://")
    triggers the `ACTION_VIEW` intent instead of the `ACTION_NDEF_DISCOVERED` intent. Beginning with Android 17, scanning
    such a tag surfaces an "open link" notification, requiring explicit user interaction".
  - From Android 17, an app targeting a later SDK must hold `android.permission.DISPATCH_NFC_MESSAGE` to receive NFC
    intents, and Android 16 adds a per-app "Launch via NFC" allow-list.
- **Host-based card emulation** (https://developer.android.com/develop/connectivity/nfc/hce, fetched in full): ISO-DEP over
  Nfc-A only; routing is by AID; "HCE devices should be assumed to have a random UID"; `processCommandApdu` "is called on
  the main thread of your application, which you shouldn't block" — return `null` and answer later with `sendResponseApdu`;
  one logical channel; "Only one AID group in the `CATEGORY_PAYMENT` category can be enabled in the system at any given
  time"; when several services register one AID and none is preferred, "Android asks the user which service to invoke".
- **Injecting a tag intent from `adb`.** The official documents do not describe it. The one source found is a Stack Overflow
  question whose snippet proposes `adb shell am start -W -a android.nfc.action.NDEF_DISCOVERED -d "https://www."`
  (https://stackoverflow.com/questions/71074064). Snippet only: the page returned HTTP 403 to this host.
- **A Java Card applet that emulates NTAG 424 DNA** exists: "Type 4 NDEF, NXP `90` commands, EV2/LRP auth, SDM", GPL-3.0,
  AID `D2760000850101`, installed with GlobalPlatformPro and `--default-contactless`
  (https://github.com/Play2BReal/ntag424-applet). At the time of reading it had 2 commits and 5 stars. Its README was read;
  the code was not, and it was not built. Two NDEF-only applets appeared in the same search and were not read:
  https://github.com/OpenJavaCard/openjavacard-ndef and https://github.com/mohamadeq/javacard-ndef.

### 1.4 What the inventory shows is missing

Stated as facts about the tree at `34c0331`, each checkable by the citations above:

1. No executor drives a real Android NFC dispatch path. The browser executor stops at a mock `NDEFReader`; the reader
   executor stops at `pcscd`. Nothing in this repository runs the tag dispatch system, HCE, or the Android reader.
2. No journey is declared once and run on several executors. The acceptance test at `TESTING-AUTOMATION.md:210` is unmet:
   `tests/scenarios/` does not exist.
3. The browser executor cannot fail. Nothing fires `onreadingerror` (`static/js/virtual-card-sim.js:41`).
4. The reader executor cannot authenticate, change keys or take a personalisation
   (`SIMULATOR-FIDELITY.md:41`), and is not in any automated tier (`:42`).
5. Neither Android app in the sibling repositories is built or tested by anything on this host, and neither is wired to
   this Worker from here.

## 2. Three proofs on this host

To be added: the commands, the results, and what each proof does not show.

## 3. Design

To be added: executors; one declared journey; the double-tap case; fuzzing; an honest video; the staged plan.

## 4. Unknowns

To be added.

## 5. Evidence

To be added.
