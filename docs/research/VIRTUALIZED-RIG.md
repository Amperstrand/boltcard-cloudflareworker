# VIRTUALIZED-RIG — a phone in the loop without a phone in the hand

Written from verified state at `w2/F1-virtualized-rig`, based on `main@34c0331` (2026-12-12). Unit F1w of window 2 is a
spike: this document records what exists, what was run on this host, and a design. It changes no code.

How to read the labels:

- **Verified by run**: a command was executed in this unit and its output read. The log is named in section 5.
- **Verified by reading**: the cited file was read, not executed.
- **Snippet**: only a search-result summary was seen; the page itself was not fetched.
- **Inference**: a conclusion drawn here from cited facts. It is not itself a fact.
- **Not verified**: exactly that.

Status of this document: sections 1–5 record unit F1w on the primary host (complete for F1w; section 2.1 names one thing asked for
and not shown there). Unit F2w (`w2/F2-rig-on-small`, branched from `main@77aaa14`, 2026-12-12) moved the rig to `ai-legion-small`,
added section 6 with measured proofs and costs there, and replaced the staged plan (section 3.6, superseded) with a plan of full
virtualization only (section 6.6).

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
  (https://stackoverflow.com/questions/71074064). Snippet only: the page returned HTTP 403 to this host. The form was run in this
  unit; what happened is in section 2.1.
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

Every proof ran at commit `296aaa0` (the inventory; this unit changes no code) against a local Worker on `127.0.0.1:8906`.
Logs are in the campaign's evidence directory for this unit (section 5), outside the repository. Captures left by a first
attempt at `2c62646` are kept and marked. Each subsection ends with what the proof does not show.

Three questions were put to it: does a headless emulator start on this host; does the local Worker's cardholder page open
in its browser; is an NDEF-dispatch intent for a tap URL, started from the shell, received and opened.

Command. The device is created fresh for each run in a scratch directory (`ANDROID_AVD_HOME`), so nothing under the shared
AVD directory is read or written: `pixel_4` hardware, the one image installed (`android-34`, Google APIs with the Play Store),
720x1600. The emulator is started with:

```
/usr/lib/android-sdk/emulator/emulator -avd f1w-rig -port 5554 \
  -memory 1024 -no-window -no-boot-anim -no-audio -gpu swiftshader_indirect -cores 2 -no-snapshot \
  -qemu -m 1024
adb -s emulator-5554 reverse tcp:8906 tcp:8906
adb -s emulator-5554 shell screenrecord --time-limit 150 --bit-rate 2000000 /sdcard/f1w-proof1.mp4
adb -s emulator-5554 shell am start -a android.intent.action.VIEW -d "http://127.0.0.1:8906/card"
adb -s emulator-5554 shell "am start -a android.nfc.action.NDEF_DISCOVERED -c android.intent.category.DEFAULT \
  -d 'http://127.0.0.1:8906/?p=<p>&c=<c>'"
```

Results, from the run that got furthest (12:48 UTC, `proof1-emulator.run5.log`):

| Question | Answer |
|---|---|
| Does it start on this host | Yes: "Emulator booted after 41s" |
| Guest memory | Configured and requested as 1024 MB. The emulator still prints "Increasing RAM size to 2560MB"; QEMU itself was started with `-m 1024` |
| What it costs | The lane's anonymous memory peaked at 3.3 GB (the lane is limited to 6 GB); the emulator's peak resident size was 2.5 GB; the host never had less than 9.0 GB free |
| NFC | None: no feature matches `nfc` or `hce`; "Can't find service: nfc" |
| System | Android 14, SDK 34, build `UE1A.230829.036.A4`; Chrome 113.0.5672.136 |
| Who answers a tap URL | One activity, Chrome, for `NDEF_DISCOVERED` and for `ACTION_VIEW`; `lnurlw://`: nobody |
| The cardholder page, in its browser, from the local Worker | **Shown.** `http://127.0.0.1:8906/card` reached the Worker through `adb reverse`; the top activity is Chrome's tabbed activity; the screen reads "My Bolt Card", "Tap Your Card", "Hold your card to the back of your phone", "Start NFC Scan" (`proof1-run5-cardholder.png`) |
| The same page carrying `p` and `c` | **Not shown.** My command lost the second parameter (below) |
| An injected NDEF-dispatch intent for a tap URL | **Received and opened, with the tap URL cut.** Chrome opened it, and what it rendered was this Worker's answer to a URL without `c`: `{"status":"ERROR","reason":"Missing card parameters — both p and c are required"}`, a 400 (`routes/public.ts:105`; `proof1-run5-ndef-tap.png`) |
| A recording | One uncut take per run: `proof1-emulator-recording.run5.mp4`, h264, 720x1600, 73 seconds, 1.7 MB; the 12:40 run: 61 seconds |

What it took to get there, in order:

| Run (UTC) | Commit | What stopped it, or what it showed |
|---|---|---|
| 12:06 | `34c0331` | Never booted: the emulator raised the guest to 2560 MB, then "detected a hanging thread 'QEMU2 CPU1 thread'. No response for 15148 ms"; the host's memory guard stopped the lane |
| 12:33 | `296aaa0` | Stopped by my own guard at 32 seconds, on a wrong measure: the lane's total memory (5199 MB), most of it file cache that the kernel reclaims |
| 12:36 | `296aaa0` | Stopped by my own guard at 48 seconds: anonymous memory 4282 MB, above my line of 4200 MB |
| 12:40 | `296aaa0` | First boot to the end (`-qemu -m 1024` added). Chrome stayed on its first-run screen, because my helper for that screen read nothing; no page shown |
| 12:48 | `296aaa0` | First-run screens cleared with three taps; the cardholder page shown; the URLs with two parameters arrived cut |
| 12:55 | `296aaa0` | The URL quoted for the device shell; the screen dump failed on every retry, the first-run screen stayed, nothing behind it was shown |
| 13:06 | `296aaa0` | Did not boot: "emulator did not boot within 300s", the device "offline" to `adb` throughout, with 11 GB free on the host. Cause not diagnosed |

Of the five launches that were left to boot, three booted in 41 to 44 seconds and two never did (the first and the last).

The cut URL is my error, not the device's. `adb shell` hands its arguments to a shell on the device, and that shell ends the
URL at `&`. The command above passes the whole line as one string, with the URL in single quotes. That is the form of the
12:55 run, which did not get past the first-run screen, so **the fix is applied and has not yet been seen to work**: a tap URL
with both parameters, delivered through an injected intent, is not shown by any run.

One observation, verified by run: on a device that has no NFC, the page still offers "Start NFC Scan". Whether it explains
itself when pressed was not examined.

What it does not show: the radio; tag discovery; the NFC service turning a real tag into an intent, with the `EXTRA_TAG` and
`EXTRA_NDEF_MESSAGES` extras a real one carries (section 1.3), for the injected intent has a data URI and nothing else; HCE;
a wallet, because Chrome is not one.

### 2.2 The virtual reader

Command, from the worktree root, after `bash tools/vpcsc/setup-venv.sh`:

```
python3 tools/vpcsc/sun.py
.wrangler/vpcsc-venv/bin/python3 tools/vpcsc/roundtrip.py --worker-port 8906 --vpcd-port 35990 \
  --csock /run/pcscd-lane-bcw-f1w.comm --unit pcscd-lane-bcw-f1w --transcript <evidence>/proof2-vpcsc-transcript.run2.json
```

Verified by run (`proof2-vpcsc-roundtrip.run2.log`, 27 seconds):

- "sun.py selftest: ALL PASS (DETERMINISTIC.md K1 vector, AN12196 Table 5, round-trip, NDEF)".
- 15 phases, each `[PASS]`; "ROUND-TRIP RESULT: PASS"; exit code 0. The transcript agrees: `result PASS`, 15 phases, all `ok`.
- The lane-private rig came up and went away: the two `pcscd` processes of other lanes had the same process ids before and
  after, and no lane unit, socket or port was left behind.
- The healthy path: `worker-up: http://127.0.0.1:8906 kv=working`; `worker-lnurlw-step1: HTTP 200 tag=withdrawRequest
  k1==c:True`; `worker-rejects-tamper: HTTP 403 ... 'reason': 'CMAC validation failed'`; `bridge-tap-2-rotation: rc=0
  p_changed=True c_changed=True`.

The nine failures, and what the read returned:

| Model | Lives in | The bridge reported |
|---|---|---|
| `card_removed_mid_read` | the card | `CardConnectionException: Card returned no valid response: Command successful. (0x00000000)` |
| `reader_disconnected` | the launcher | `NoCardException: Unable to connect: No smart card inserted. (0x8010000C)` |
| `malformed_cc` | the card | `RuntimeError: NDEF File Control TLV not found in CC` |
| `truncated_ndef` | the card | `RuntimeError: Read binary at offset 10 failed: SW=6B00` |
| `unexpected_sw` | the card | `RuntimeError: Select NDEF file E104 failed: SW=6F00` |
| `multiple_readers` | the launcher | `readers=2 secondary_err=NoCardException: Unable to connect: No smart card inserted. (0x8010000C)` |
| `stale_handle` | the card | `RuntimeError: Read binary at offset 0 failed: SW=6985` |
| `timeout` | the card | `TimeoutExpired: bridge read exceeded 4.0s` |
| `pcscd_restart` | the launcher | `CardConnectionException: Failed to transmit with protocol T1. Service not available. (0x8010001D)` |

**An observation that was not planned** (verified by run, `proof2-worker-log.run2.txt`). The taps of this run were identical
to the taps of the first attempt's run: the first was `p=791B03F3E564..`, `c=46719241C897CEAB` both times. The card's counter
is a variable of the card process that starts at 1 on every start (`tools/vpcsc/virtual_ntag424.py:68`, `:170`, `:192`),
while the Worker's local state persists between runs. So the second run was, for the Worker, a counter rewind. It logged, for
both taps, "Counter replay detected — continuing (replay enforcement disabled by design, see AGENTS.md)" and then "LNURLW
request accepted". The rig had produced the case of section 3.3 B 3 without being asked.

**Noise inside a PASS.** The `pcscd_restart` phase prints a systemd warning ("The unit file ... changed on disk. Run 'systemctl
daemon-reload' to reload units") and a Python traceback ("Exception ignored in: <function PCSCCardConnection.__del__ ...>"),
because the daemon is stopped under an open connection. The phase passes; a reader of the log could take it for a failure.

What it does not show: authentication, key change or personalisation (the card answers SELECT and READ BINARY and nothing
else, `virtual_ntag424.py:98-112`); the radio side of a reader; the second step of a withdrawal, the callback (the round-trip
stops at step 1); Android. One card, one reader.

An earlier capture of the same command at `2c62646` also passed all 15 phases (`proof2-vpcsc-roundtrip.log`). One file is not a
result: `proof2-vpcsc-roundtrip.run2-WRAPPER-ERROR-exit127.log` records that my first invocation of this run called the
heavy-command slot by a name that is not on `PATH`; nothing ran.

### 2.3 The phone, read-only

Method: a script that allows only read commands (properties, package lists and paths, resolver queries, app-link owners, role
holders, `dumpsys nfc`, `package` and `power`, the list of binder services) and refuses the rest. The device serial is not
recorded. Verified by run: `proof3-phone-readonly.run2.txt` and `proof3-phone-nfc-permission-holders.txt`, 0 refused commands.

| Question | Answer |
|---|---|
| Device and system | moto g(7) power; Android 15, SDK 35; LineageOS 22.2 (a 2026-05-25 nightly) |
| NFC service | none: no feature matching `nfc`, `hce` or `ese`; "Can't find service: nfc"; no binder service. The system ships `com.android.nfc`, enabled, inside `com.android.nfcservices` |
| Who answers a tap URL over http or https | one activity: Chrome (`com.android.chrome`, `com.google.android.apps.chrome.IntentDispatcher`), for `NDEF_DISCOVERED` and for `ACTION_VIEW` alike |
| Who answers `lnurlw://…` | nobody |
| Who answers `TECH_DISCOVERED` / `TAG_DISCOVERED` | the system tag viewer (`com.android.apps.tag/.TagViewer`) / nobody |
| Default browser / default wallet | Chrome / none |
| App-link owners of the tap hosts | none; "0 packages have domain verification entries" |
| Card-emulation services | 9 host services: 7 of Google Play services, 1 of `com.electricdreams.numo`, 1 of `com.amperstrand.boltcard.hce`; and 4 secure-element services of Google Play services |
| Packages holding `android.permission.NFC` | 18; 5 of them third-party: the two card applications and three consumer applications (named in the evidence file only) |
| Screen | awake, powered, kept on |

Two details of the card applications:

- `com.electricdreams.numo` has one activity (a launcher) and one card-emulation service under
  `android.nfc.cardemulation.action.HOST_APDU_SERVICE`, which is how the seven Google services spell it.
- `com.amperstrand.boltcard.hce` has no activity and one card-emulation service under a different spelling,
  `android.nfc.cardemulation.action.HostApduService`. Inference, not tested (the phone has no NFC service to bind anything): the
  platform would not bind it.

**The dispatch table of this phone, and whether "a different wallet opens" can reproduce on it.** It cannot, today, for two
independent reasons:

1. Nothing is dispatched, because there is no NFC service.
2. If there were, the tap URL has exactly one handler. No installed wallet registers an activity for a URL. A second
   application that does would have to be installed for the case to exist.

What it does not show: anything about the radio, a real dispatch, or card-emulation routing. Which AIDs the two services
register is not readable without the NFC service. And one phone is one phone: its table says nothing about a wallet installed
later, or on another device.

An earlier capture at `2c62646` (`proof3-phone-readonly.txt`, `proof3-phone-readonly-addendum.txt`) found the same device and
the same answers. Its list of card-emulation services printed three of nine; this section supersedes it.

## 3. Design

Everything in this section is a proposal. Where it rests on something measured in this unit, the section is cited.
Where it rests on an estimate, the word estimate is used; no cost below was measured unless a section is cited.

Read sections 3.1–3.5 as analysis, not as the plan. Their rows for a real phone as reader, a phone presenting a card over HCE and
the programmer app on a real phone (3.1, rows 6–8), and every "real phone" line in 3.3–3.5, left the plan on 2026-12-12 when the
owner took the physical phone out of this project. They stay because they say what no stage of the plan proves. The plan is 6.6.

### 3.1 Executors, and what each can and cannot prove

| # | Executor | On this host today | Can prove | Cannot prove |
|---|---|---|---|---|
| 1 | The Worker's API (`tests/integration/helpers.ts`) | yes, `npm run test:integration` | the Worker under a real router and a real single-threaded Durable Object | anything a client, a browser, a reader or a phone does |
| 2 | Browser with the mock reader (`tests/e2e/support/nfc-test-fixtures.ts:66-101`) | yes, `npm run test:e2e:local` | the real pages and their scripts against the Worker | Web NFC itself, a failed read, tag dispatch |
| 3 | Browser with the virtual card page (`tests/e2e/providers/virtual-provider.ts`) | yes, same tier | as 2, plus a second SUN implementation running in the page | as 2 |
| 4 | The host's virtual reader (`tools/vpcsc/`) | yes (section 2.2) | a Type 4 Tag read through a real PC/SC stack, and the bridge's behaviour under nine failures | authentication and key change, radio timing, Android |
| 5 | A headless Android virtual device (section 2.1) | yes, with its guest memory held down | which activities answer a tap URL; a page in Chrome against the local Worker | the radio, tag discovery, the NFC service, the tag extras, HCE |
| 6 | A real phone as reader | no: the attached phone has no NFC service (section 2.3) | tag dispatch from a real read, the chooser, a wallet's behaviour | nothing above it |
| 7 | A phone presenting a card over HCE, directly or as a relay to a host card | no | a real reader stack reading an HCE bolt card; with the relay, a card whose state is on the host | the timing of a physical card |
| 8 | The Bolt Card programmer app | no | the write path: provisioning, wiping, key versions | without a real phone: anything |
| 9 | Physical cards | no, by rule | everything | nothing below it |

- **2** — the browser cannot fail a read: nothing fires `onreadingerror` (`static/js/virtual-card-sim.js:41`). The test matrix says
  the same: "Real Web NFC (the browser has no NFC; the virtual card injects the reading event)" (`TEST-MATRIX.md:18`).
- **5** — it reports no NFC feature and "Can't find service: nfc" (section 2.1). An intent started from the shell therefore
  proves resolution and handling, never discovery.
- **7** — two arrangements exist in the sibling repositories (section 1.2): the phone answers APDUs itself (`boltcard-hce`),
  or forwards every APDU to a host process (`com.amperstrand.benchrelay` with `host-tools/hce_relay.py`). Whether the relay's
  `pcsc` backend can be pointed at this repository's lane-private `pcscd`, so that a phone presents the host's virtual card,
  was not tried (unknown 5).
- **8** — both apps use React Native NFC (`bolt-nfc-android-app`: `react-native-nfc-manager`). Nothing was found that mocks
  the NFC plugin for an emulator, and the emulator has no NFC to give. Where the apps can run: on a real NFC phone only.

**Verdict when an executor cannot run.** Each executor declares its capabilities. Each journey step names the one it needs.
A step whose capability is absent is reported `skipped: capability absent (<name>)`. It is never counted as a pass, and a
journey that executed no step is not green.

### 3.2 One journey, declared once

**What exists.** Each journey is already run somewhere, but each suite carries its own steps: "A shared scenario definition
that runs unchanged against several providers was planned (unit A5) and **not built**" (`TEST-MATRIX.md:48-49`). The matrix at
`TEST-MATRIX.md:40-46` reads, for the three first journeys:

| Journey | API | Browser with virtual card | Virtual reader |
|---|---|---|---|
| Provision, top up, charge (and the rest of the lifecycle) | yes | yes | "read a tap (NDEF)" only |
| Withdraw and refuse a replay | yes (`claimOrder`, `claimVersions`, the fault suite) | no | no |
| Terminate and re-provision | inside the first row | inside the first row | no |

**The declaration.** A journey is data, in `tests/scenarios/*.json`, the path the acceptance test names
(`docs/research/TESTING-AUTOMATION.md:210`). It is validated with valibot, already a dependency (`package.json:32`).

```json
{
  "id": "withdraw-and-refuse-a-replay",
  "posture": "default-off",
  "steps": [
    { "tap": {}, "needs": "card.tap", "yields": "t1" },
    { "http": { "method": "GET", "path": "/?p={t1.p}&c={t1.c}" }, "needs": "http",
      "expect": { "status": 200, "json": { "tag": "withdrawRequest", "k1": "{t1.c}" } } },
    { "replay": "t1", "needs": "card.replay" },
    { "http": { "method": "GET", "path": "/?p={t1.p}&c={t1.c}" }, "needs": "http", "expect": { "status": 200 } }
  ]
}
```

This is the shape, not a finished file. Three things in it are deliberate:

- **The posture is part of the journey.** The expected answer to a replay depends on `REPLAY_ENFORCE`, which is off by default
  (`AGENTS.md`, "Replay enforcement is intentionally DISABLED (default)"). A journey that expects 200 for a repeated step 1 is
  true only under the posture it names.
- **A step says what it needs.** The API executor has `http` and not `card.tap`; it computes a tap with the same arithmetic
  (`deriveKeys`, `virtualTap`, `tests/integration/helpers.ts:35-41`). The reader executor has `card.tap` and not `card.replay`:
  the virtual card's counter advances on every read (`tools/vpcsc/virtual_ntag424.py:170`), so a replay is a second read of an
  earlier tap's values, which the executor must keep. The browser executor has both (`simulateNFCTap` takes `p` and `c` from a
  provider, `tests/e2e/support/nfc-test-fixtures.ts:75`).
- **"Refuse a replay" means the callback.** The Worker refuses at one place and not at another, so the journey must say which.
  Step 1 is idempotent by default: "default: same-counter replay stays idempotent (200 both times)"
  (`tests/replayEnforce.test.ts:93`), and this unit watched it happen (section 2.2). The callback is refused: "replayed
  callback returns 409" (`tests/integration/adversarial.test.ts:64`), "exact duplicate callback is rejected"
  (`tests/integration/claimOrder.test.ts:67`). Under `REPLAY_ENFORCE` step 1 answers 409 (`tests/replayEnforce.test.ts:102`).

**The executors.** One interface: `capabilities`, `tap`, `replay`, `request`, `ui`. The card side reuses `CardProvider`
(`tests/e2e/providers/provider.ts:29-39`); the HTTP side reuses `tests/integration/helpers.ts` (`apiFetch` `:71`,
`operatorLogin` `:108`, `provisionCard` `:127`, `topUp` `:145`, `posCharge` `:161`, `lnurlCallback` `:217`, `fakeInvoice`
`:229`); the reader executor calls the bridge's `/tap` (`scripts/pcscd-bridge.py:1459`). No new dependency.

**Where it plugs in.** Two places already expect it:

- CI: ".github/workflows/ci.yml:84: # TODO(A5): tests/e2e/scenarios.spec.ts runs here automatically once added to
  playwright.config.ts testMatch." `testMatch` is an allow-list (`AGENTS.md`, "E2E coverage is not optional").
- Ownership: `docs/engineering-campaign/CAMPAIGN-PLAN.md:46` already assigns `tests/scenarios/**`, `tests/e2e/providers/**`,
  `tools/**` and `scripts/pcscd-bridge.py` to one family (F, hardware readiness).

**Cost.** The row that proposes it says "High (2–3d, 0 deps)" (`TESTING-AUTOMATION.md:210`). That is an estimate written before
this unit; nothing in this unit measured it.

### 3.3 The double-tap case

Two different things are called a double tap. One belongs to Android. One belongs to this Worker.

**A. Android: the second presentation opens another application.**

What has to be true:

1. More than one installed activity must match the intent the tag produces. That is `ACTION_NDEF_DISCOVERED` with the URI as
   data up to Android 15, and `ACTION_VIEW` for an http or https URI from Android 16 (section 1.3).
2. The system must have no reason to pick one without asking. Where several can handle the intent, "the Activity Chooser is
   presented" (section 1.3). Inference, not verified on a device: a default handler, or the browser role, is used without a
   chooser; and on the Android 16 path a second application opens only if it owns the tap host as an app link.

Measured on the two devices of this host (sections 2.1 and 2.3): condition 1 is false on both. One activity answers the tap
URL, and it is Chrome. On the phone no installed wallet registers for a URL at all; the two card applications are HCE services,
which present a card and do not read one. And the phone has no NFC service, so nothing is dispatched. **The case cannot
reproduce on this phone today, for two independent reasons, and cannot reproduce on the virtual device until a second handler
is installed on it.**

Which executor can reproduce it:

| Half | Executor | Device |
|---|---|---|
| Resolution: which activities match, and what happens when two do | the headless virtual device, with a throwaway handler installed for the tap URL | the virtual device of section 2.1 (Android 14) |
| Resolution, read-only, as a check | `cmd package query-activities` | any device; run on both in section 2 |
| The radio: a real read becomes an intent | a real phone as reader | none on this host; the attached phone has no NFC service |
| A card over HCE against a wallet that also wants the NDEF AID | a phone presenting a card, read by a phone | none on this host; recorded on the `cashu-nfc-matrix` bench (section 1.2) |

The last row is a different mechanism and worth naming: there the choice is between card emulation services on the presenting
phone, and the bench record is "AppChooser popup + SELECT hang".

How timing is controlled — by the executor, never by hand:

- Virtual reader: a presentation is one bridge read. Two presentations are two reads with a scripted gap. The card has one
  slot, so a reader arriving during a read finds no card; the `multiple_readers` model shows the shape: the secondary slot
  fails with "No smart card inserted" (section 2.2).
- Browser: two `simulateNFCTap` calls with a scripted gap. "Rapid sequential presentations" are on record as not verified
  (`SIMULATOR-FIDELITY.md:31`).
- Virtual device: two `am start` calls with a scripted gap.
- A real phone: the presentation is physical; only the application side can be scripted.

The smallest test that would catch it: a **dispatch-table assertion**, which needs no radio and runs read-only:

```
cmd package query-activities -a android.nfc.action.NDEF_DISCOVERED -c android.intent.category.DEFAULT -d "<tap URL>"
```

It must name exactly one activity, and the expected one. It fails the day a second handler is installed. The same query with
`-a android.intent.action.VIEW` covers the Android 16 path. Sections 2.1 and 2.3 show the command working on both devices.

**B. This Worker: two taps within a short time.**

1. **Two different taps** (counters n and n+1) are two taps. Each gets its own `withdrawRequest`, `k1` equal to its own `c`.
   The virtual reader does exactly this (`bridge-tap-2-rotation`, section 2.2). If both are paid, that is two charges, which is
   right. The integration tier covers the cumulative case: "handles multiple taps with incrementing counters and cumulative
   balance deduction" (`tests/integration/nfc-flow.test.ts:169`).
2. **The same tap twice** — one presentation read by two applications, or a wallet that asks again. Step 1 answers 200 again by
   default. This unit watched it: the Worker logged "Counter replay detected — continuing (replay enforcement disabled by
   design, see AGENTS.md)" and then "LNURLW request accepted" for a counter it had already seen (section 2.2). The callback is
   refused the second time with "Tap already claimed" (`AGENTS.md`, "Witnessed semantics").
3. **A tap whose counter went backwards** — a re-programmed card, restored state, or, in the virtual rig, a restarted card
   process. "An equal or lower counter is a replay" and "the counter does not wrap" (`tests/conformance/counterBoundaries.test.ts:32`,
   `:48`). Step 1 still answers by default; the claim decides at the callback: "a re-programmed card whose counter restarts at
   1 can spend; the previous version's claims stay claimed" (`tests/integration/claimVersions.test.ts:147`), "the global mark
   never decreases" (`:192`).
4. **Two browser tabs.** Each tab carries its own `p` and `c` in its URL. The only state they share is one browser-storage key,
   `boltcard_params` (`static/js/card-dashboard.js:11`), written on a read (`:60`) and read on load (`:66`). Last write wins,
   and the Worker is not told which tab asked. No test for two tabs was found in `tests/e2e` (searched for "two tabs", "second
   tab", "two pages", "new tab(").

A test for this part today: the API executor can run it now, and the pieces exist. Tap, settle the callback, send the same
step 1 again (200), send the same callback again (409, balance unchanged) is `tests/integration/claimOrder.test.ts:67` next to
`tests/replayEnforce.test.ts:93`. Two concurrent callbacks for one tap are "two concurrent callbacks with same counter: only one
payment succeeds" (`tests/adversarial.test.ts:397`). What does not exist is the sequence as one declared journey, and the
two-tab case.

### 3.4 Fuzzing across the rig

| What is randomised | How, and by which executor | Today |
|---|---|---|
| Time between two presentations | reader: the gap between bridge reads; browser: the gap between `simulateNFCTap` calls; virtual device: the gap between `am start` calls | fixed gaps only |
| A partial read | reader: `card_removed_mid_read`, `truncated_ndef` (`tools/vpcsc/virtual_ntag424.py:11`, `:13`) | yes, as fixed models |
| Counter desynchronisation | any executor that computes taps: a counter at or below the Worker's mark; reader: `--start-counter` (`:192`) or a restarted card process | Worker side yes; the rig produced one by accident (section 2.2) |
| Field loss | reader: `card_removed_mid_read`, `timeout`; HCE relay: `--delay-ms` (`host-tools/hce_relay.py:20-28`) | fixed models; the relay not run here |
| A card switched mid-flow | reader: a second card process with another UID (`--uid`, `virtual_ntag424.py:188`); browser: the stored card replaced under `virtual_boltcard` | not built |
| Reader or daemon loss | reader: `reader_disconnected`, `pcscd_restart` (`tools/vpcsc/up.sh:86-94`) | yes, as fixed models |
| What the wallet does | browser pages; virtual device intents | only what the pages do |

The models that exist are fixed, one process per model (`tools/vpcsc/roundtrip.py:39-49`). They are a vocabulary, not a fuzz.

**How a failure is made reproducible.**

- **One seed per run, in the title.** The fault suite already works this way: "Every scenario is seeded (`seed` in the title),
  synthesises its own card" (`docs/engineering-campaign/evidence/C/FAULT-MATRIX.md:39`), and one case is re-run by its id
  (`:49`). Property tests have fast-check (`package.json:17`).
- **One transcript per run.** Header: commit, journey, seed, executor and its versions (emulator build and image, Chrome,
  `vpcd` driver, `pcscd`). Then one line per step: the action, the synthetic UID and counter, the HTTP status, a hash of the
  response body, and the time offset. The reader harness already writes one (`--transcript`, `tools/vpcsc/roundtrip.py:265-268`)
  and CI reads it: "passed phase count ... below committed floor 15" (`evidence/E/CI-TIERS.md:80`).
- **The transcript is an oracle.** A tap is fixed by UID, issuer key and counter: "TestCard.tap() is deterministic: same
  counter produces same p and c" (`tests/property-based.test.ts:297`). The same seed must produce the same taps.
- **A failing run is replayed from** `(commit, journey, executor, seed)`, never from a description.

### 3.5 An honest video

The film is a by-product of a journey run, never a performance: `journey run --journey withdraw-and-refuse-a-replay
--executor browser --seed 7 --record <dir>`.

- **Each executor records itself.** The browser tier already records every test (`video: "on"`, `playwright.config.ts:52`).
  The virtual device and a phone record with `adb shell screenrecord`; section 2.1 has one (h264, 720x1600, about a minute).
  The API and reader executors take a terminal capture.
- **Captions come from the transcript**, one per clip: commit, journey, seed, executor, and one fixed sentence per executor
  saying what is simulated. "Virtual device: the tap was started from the shell as an intent; there is no radio and no NFC
  service." "Browser: the reading event is scripted; the browser has no NFC." "Virtual reader: a real `pcscd` read a card
  process over `vpcd`; there is no physical card."
- **One continuous take per clip.** Recording starts before the first step and stops after the last. No cuts between takes.
  A clip whose journey failed is kept and captioned as failed.
- **What must be true first:** the journey is green from one command on that executor; the executor has said which components
  are real; the recorder is started and stopped by the runner, not by a person; the transcript is published next to the film.
- **Publishing.** A pipeline exists for screenshots and a Nostr kind-30078 event (`scripts/publish/publish_evidence.py`;
  `AGENTS.md`, "Evidence Publishing Pipeline"). It was not run in this unit and whether it can carry video is not verified.

What cannot be filmed under the plan of this document is a real tap, because the plan is full virtualization only (section 6.6).

### 3.6 A staged plan (superseded)

The plan drafted here for the primary host had six stages and two side tracks. Stages 3–6 each needed a physical device; they were
withdrawn on 2026-12-12 when the owner took the physical phone out of this project, with the ask that went with them. Its table is
not reproduced here. Section 6.6 holds the plan that replaces it and lists each withdrawn stage with the reason.

## 4. Unknowns

1. Why the emulator raises the guest memory to 2560 MB for this image. The boot-log line is measured (section 2.1); the reason
   is not known.
2. What the NFC service does when a second tag is presented while a chooser is on screen. No source was found.
3. Whether Cuttlefish with Casimir serves a Type 4 Tag read and HCE end to end. Not installed, not tried.
4. Whether the Java Card applet of section 1.3 builds and passes this repository's vectors. Not built.
5. Whether the HCE relay's `pcsc` backend can be pointed at the lane-private `pcscd`, so that a phone presents the host's
   virtual card. Not tried.
6. Which AIDs `com.electricdreams.numo` registers on the phone. Not readable without an NFC service.
7. Why `com.amperstrand.boltcard.hce` declares a mixed-case action on the phone (section 2.3), and whether the platform binds
   such a service. The first could not be read; the second is an inference.
8. Why the attached phone has no NFC service although it ships `com.android.nfc`. Not investigated; the phone is read-only
   for this unit.
9. Whether the SDK on this host can build a throwaway handler app for the virtual device. Not checked.
10. Whether the publishing pipeline can carry video. Not checked.
11. Two browser tabs with one card: no test found; the behaviour in section 3.3 is read from the one storage key.
12. App links on the Android 16 `ACTION_VIEW` path: the app-link documentation was not fetched in this unit. Section 3.3 marks
    the claim as an inference.
13. Why the emulator sometimes does not boot on this host (section 2.1, the 13:06 run). Not diagnosed.

## 5. Evidence

Every file is in the campaign's evidence directory for this unit, `evidence/F1w/` under `/root/handoffs/boltcard-campaign-2026-12/`,
outside the repository. Each begins with the commit it ran at. Nothing in it is committed; the document quotes lines.

| Section | File | Commit | What it is |
|---|---|---|---|
| 2.1 | `proof1-emulator.run5.log` | `296aaa0` | The run that showed the cardholder page: commands, answers, memory |
| 2.1 | `proof1-run5-cardholder.png`, `proof1-run5-cardholder-tap.png`, `proof1-run5-ndef-tap.png` and their `.ui.xml` | `296aaa0` | Screen and UI dump at the three steps |
| 2.1 | `proof1-emulator-recording.run5.mp4` | `296aaa0` | The recording, one uncut take |
| 2.1 | `proof1-emulator.run4.log`, `proof1-emulator-boot.run4.log`, `proof1-worker.run4.log`, `proof1-run4-*`, `proof1-emulator-recording.run4.mp4` | `296aaa0` | The 12:40 run: booted, first-run screen not cleared |
| 2.1 | `proof1-emulator.run6.log`, `proof1-emulator-boot.run6.log`, `proof1-worker.run6.log`, `proof1-run6-*`, `proof1-emulator-recording.run6.mp4` | `296aaa0` | The 12:55 run: URL quoted, first-run screen not cleared |
| 2.1 | `proof1-emulator.run7.log`, `proof1-emulator-boot.run7.log`, `proof1-worker.run7.log` | `296aaa0` | The 13:06 run: did not boot within 300 seconds |
| 2.1 | `proof1-emulator.run2-attemptA-watchdog-stop.log`, `proof1-emulator-boot.run2-attemptA-watchdog-stop.log`, `proof1-worker.run2-attemptA.log` | `296aaa0` | The 12:33 run, stopped by my guard on a wrong measure |
| 2.1 | `proof1-emulator.run3-attemptB-watchdog-stop.log`, `proof1-emulator-boot.run3-attemptB-watchdog-stop.log`, `proof1-worker.run3-attemptB.log` | `296aaa0` | The 12:36 run, stopped by my guard |
| 2.1 | `proof1-emulator.log`, `proof1-emulator-boot.log`, `proof1-worker.log` | `34c0331` | First attempt: never booted |
| 2.2 | `proof2-vpcsc-roundtrip.run2.log`, `proof2-vpcsc-transcript.run2.json` | `296aaa0` | The round-trip and its transcript |
| 2.2 | `proof2-worker-log.run2.txt` | `296aaa0` | The Worker's own log of that run, with the two replay warnings |
| 2.2 | `proof2-vpcsc-roundtrip.run2-WRAPPER-ERROR-exit127.log` | `296aaa0` | A launcher error of mine; the round-trip did not run |
| 2.2 | `proof2-vpcsc-roundtrip.log`, `proof2-vpcsc-transcript.json` | `2c62646` | First attempt: the same 15 passes |
| 2.3 | `proof3-phone-readonly.run2.txt` | `296aaa0` | Properties, NFC state, resolver queries, roles, card-emulation services |
| 2.3 | `proof3-phone-nfc-permission-holders.txt` | `296aaa0` | The packages that hold `android.permission.NFC` |
| 2.3 | `proof3-phone-readonly.txt`, `proof3-phone-readonly-addendum.txt` | `2c62646`, `34c0331` | First attempt; its list of card-emulation services is incomplete |
| — | `script-proof1-emulator.sh`, `script-proof3-phone-readonly.sh`, `script-nfc-permission-holders.py` | — | The three drivers, copied as they last ran |

What a reader of that directory should know:

- The two files from the first attempt that cover the phone (`proof3-phone-readonly.txt`, its addendum) and the 12:29 run
  (`proof3-phone-readonly.run2.txt`) list the device's third-party packages. Those are the owner's own applications, not
  only the card ones. They stay outside the repository; this document names only the packages that hold an NFC permission or
  a card-emulation service, and not the consumer applications among them.
- The drivers were changed between runs. `script-proof1-emulator.sh` is the last version, which is the one that quotes the URL
  for the device shell; the 12:33 and 12:36 runs used earlier versions, as their logs say.

Not evidence, because not run for this document: no tier of the repository's test suites, `npm run vectors:check`, the browser
suite, the virtual-reader tier (`tests/vpcsc`), or any Playwright command. The pre-commit hook ran lint and typecheck at each
commit. The unit gate's own record, when it has run, is in `evidence/w2-F1w-<commit>/` beside this directory.

## 6. The rig on ai-legion-small

Written from verified state in unit F2w (`w2/F2-rig-on-small`, branched from `main@77aaa14`, 2026-12-12). The owner moved the
emulation track off this host onto `ai-legion-small` and took the physical phone (the S20) out of this project: the plan below is
full virtualization only.

Everything the rig needs on `ai-legion-small` lives inside one directory, `/root/boltcard-rig/`, and one `rm -rf /root/boltcard-rig`
removes it (6.5). Nothing was installed system-wide and no existing file or persistent service of that host was changed; the
lane-private `pcscd` ran as a transient unit that `tools/vpcsc/up.sh` starts and stops. Two temporary files that the emulator and
adb wrote outside the directory were found at the end and removed by hand (6.5).

### 6.1 Preparation (verified by run)

Host state before setup: 16 CPUs, `/dev/kvm` present, 31 GiB RAM (~27–28 GiB available), 168 GiB free on `/`, Node `v22.23.5`,
pnpm `11.6.0` (invoking `11.29.0` per lockfile/tooling), Python `3.12.3`, `adb` `1.0.41` (`Version 34.0.4-debian`, matching this
host's `/usr/lib/android-sdk/platform-tools/adb`), `pcscd` `2.0.3-1build1`, `libifdvpcd.so` present at
`/usr/lib/pcsc/drivers/serial/libifdvpcd.so`.

What was missing on `ai-legion-small` and how it was provided (inside `/root/boltcard-rig/` only):

- **Android Emulator (`37.1.11`) and Android 34 x86_64 Google Play system image**: absent under `/usr/lib/android-sdk/`; copied
  with `rsync` over SSH from this host into `/root/boltcard-rig/android-sdk/`.
  - `emulator/`: `859,370,912` bytes (`821 MiB`), `232.39 s` uncompressed (`step1-prepare.log`).
  - `system-images/android-34/`: `3,257,678,170` bytes (`3.1 GiB`), `482.18 s` with `zstd` level 3 (`1,474,833,489` bytes on the
    wire, 2.21× speedup, `step1-rsync-sysimg.log`, after an earlier uncompressed rsync timed out at 600 s with 55 MiB transferred).
  - `platform-tools/`: not copied; `/root/boltcard-rig/android-sdk/platform-tools` symlinks to the host's
    `/usr/lib/android-sdk/platform-tools` (`adb` `34.0.4-debian`, byte-identical to this host).
- **Repository clone and dependencies**: shallow clone (`--depth 1`, default branch `main@09b0838`) into
  `/root/boltcard-rig/boltcard-cloudflareworker/` (`2.27 s`, `827 MiB` after install) and `pnpm install --frozen-lockfile`
  (`76.52 s`, peak RSS `1,775,020 kB` ≈ `1.69 GiB`; store and caches redirected under `/root/boltcard-rig/{data,cache}`,
  `step1-clone-install.log`).
- Total footprint after Step 1: `4.9 GiB` under `/root/boltcard-rig/`.

### 6.2 Proof A: the emulator (verified by run)

Driver: `/root/boltcard-rig/scripts/proof-a-emulator.sh` (copy: `script-proof-a-emulator.sh`). It ran three times. The third run is
the one cited (`proof-a-emulator.run3.log`), and it ended with `PROOF_A_RESULT=PASS`. What it did, in order; each line is in the log:

1. **A throwaway device** `f2-rig` was created under `/root/boltcard-rig/avd/` (Android 34, Google Play image, x86_64).
2. **A private adb server** was started on `tcp:5537` with `--one-device NO_USB_DEVICE_ALLOWED`, so that no USB device is served
   (by adb's `--one-device` option; no device listing was captured). The driver and the emulator were given
   `ANDROID_ADB_SERVER_PORT=5537`. The host's own adb server (`tcp:5037`, started by someone else) is listed with the same process
   id before and after the run. It was not used and not stopped.
3. **The local Worker** started from the clone on `127.0.0.1:8907` and answered `/status` after `2.19 s`.
4. **The emulator** started headless (`-memory 1024 -no-window -no-boot-anim -no-audio -gpu swiftshader_indirect -cores 2
   -no-snapshot`, plus `-qemu -m 1024` because the image asks for more) and booted after `36.21 s`.
5. **What the guest is**: Android 14 (SDK 34, build `UE1A.230829.036.A4`), 2 cores, Chrome `113.0.5672.136`, and no NFC service
   (`dumpsys nfc`: "Can't find service: nfc"). As on the primary host (section 2.1) there is no radio. The tap below is an intent
   sent from the shell.
6. **Who answers a tap URL**: for `NDEF_DISCOVERED http://127.0.0.1:8907/?p=…&c=…`, one handler, Chrome's `IntentDispatcher`. For
   `lnurlw://example.com/…`, none.
7. **`adb reverse tcp:8907 tcp:8907`**, then `screenrecord` started before the first page and stopped after the last.
8. **`/card` in the device's Chrome**: three first-run dialogs were dismissed by tapping. The page shows "My Bolt Card", "Tap Your
   Card", "Start NFC Scan" (`proof-a-run3-cardholder.png`).
9. **`/card?p=<tap 1>&c=<tap 1>`**, with the tap computed on the host from the synthetic UID `04B10000000001` and the public
   development key. The first load shows "Failed to load card info. Please try again.". After "Try again" is tapped, Android asks
   for the browser's NFC permission ("… wants to see and change information on NFC devices …", Block / Allow). That is where the
   still ends (`proof-a-run3-cardholder-tap-retry.png`): the device did not show the card's data. Asked from the host, the same
   `/card/info` answered `200` with the card (state `new`, balance `0`).
10. **The tap**: `am start -a android.nfc.action.NDEF_DISCOVERED -d 'http://127.0.0.1:8907/?p=<tap 2>&c=<tap 2>'`. Chrome opened it
    as the identity page: "ACCESS GRANTED", profile "Backstage Guest" (`proof-a-run3-ndef-tap.png`). The Worker's log has
    `GET /api/verify-identity` → `200` in the same second, with the warning "Identity demo fallback granted", reason "Card not
    enrolled for identity". Asked as a wallet (`Accept: application/json`), the same URL answered `200` with
    `{"tag":"withdrawRequest", …, "k1":"0A2954D472324319"}`, `k1` equal to `c`, and the Worker logged "LNURLW decrypted" for
    counter 2. Tap 1 and tap 2 carry different `p` and `c`.

How far those pages go as evidence:

- That the reason was "Card not enrolled" matters. By reading `handlers/identityHandler.ts` (lines 103–115), it is produced only
  after the card's `p` and `c` were decrypted and authenticated. So the tap URL arrived whole and its CMAC was accepted.
- "ACCESS GRANTED" is not an access-control verdict. By reading the same file (lines 137–148), when authentication fails the handler
  answers the same demo profile with `verified: true`. A journey of a later stage must take its verdict from the JSON of `GET /?p&c`
  (`200` or `403`, as `roundtrip.py` does), never from this page.
- Why the cardholder page's first fetch fails on the device is not known (6.7).

Memory, time and CPU count. Run 3, with runs 1 and 2 in brackets:

| Measure | Value |
|---|---|
| Boot to `sys.boot_completed` | `36.21 s` (`38.18 s`, `38.28 s`) |
| Emulator process, peak resident (`VmHWM`) | `2,617,572 kB`, 2.50 GiB (`2,578,052`, `2,495,720`), from a start with `-memory 1024`; the boot log says "Increasing RAM size to 2560MB" (section 4, item 1) |
| Worker process group (wrangler, node, esbuild, workerd), sum of peaks | `718,768 kB`, 702 MiB |
| Host memory available | `28,128 MB` at the start, never below `25,209 MB` |
| CPU count | 16 on the host; the emulator is started with `-cores 2` and the guest reports 2 |
| Whole driver | `156.90 s` (`209.60 s`, `170.65 s`) |
| Recording | one uncut take, `83.31 s`, h264, 720x1600, `1,547,640` bytes |

Runs 1 and 2 are kept as the record of the driver's development, not for a verdict. Run 1 booted but never left Chrome's first-run
screens. Run 2 showed the same pages as run 3, and its check looked for `withdrawRequest` in the page, which the identity page does
not contain. Run 3 added the "Try again" step and the check on "ACCESS GRANTED".

### 6.3 Proof B: the virtual reader (verified by run)

Driver: `/root/boltcard-rig/scripts/proof-b-vpcsc.sh` (copy: `script-proof-b-vpcsc.sh`), from the clone at `main@09b0838`. It ran
four times. The fourth is cited (`proof-b-vpcsc.run4.log`, transcript `proof-b-vpcsc-transcript.run4.json`). The third passed the
same 15 phases; the two transcripts differ in one memory address.

**What was missing, and how it was provided.** `tools/vpcsc/setup-venv.sh` said "vpcsc venv ready" and `up.sh` failed all the same,
twice:

- Run 1: `ModuleNotFoundError: No module named 'virtualsmartcard'`. `virtual_ntag424.py` imports it. On the primary host it comes with
  the system package `python3-virtualsmartcard` (`3.3+dfsg-2ubuntu1`), which `ai-legion-small` does not have. Its directory (16 files,
  `267,877` bytes) was copied with `rsync` from the primary host into the venv's `site-packages/`.
- Run 2: `ModuleNotFoundError: No module named 'Cryptodome'`, then `'sha'`. `virtualsmartcard/CryptoUtils.py` imports `Cryptodome`. On
  the primary host that name comes with `python3-pycryptodome` (`3.20.0+dfsg-1`); `requirements.txt` installs `pycryptodome==4.0.1`,
  which provides `Crypto` and not `Cryptodome`. `pip install pycryptodomex` (`3.24.2`) went into the venv.

Both additions are inside `/root/boltcard-rig/`. The check in `setup-venv.sh` is `import smartcard, ndef, Crypto`, so it cannot see
either gap. The change belongs to files this unit does not own (6.7).

The run:

| Step | Result |
|---|---|
| `tools/vpcsc/setup-venv.sh` | ready. `0.04 s` with the venv already built; `9.22 s` and `78,964 kB` peak when it was built (run 1) |
| `tools/vpcsc/sun.py` | selftest "ALL PASS (DETERMINISTIC.md K1 vector, AN12196 Table 5, round-trip, NDEF)", `0.06 s` |
| `tools/vpcsc/roundtrip.py` | 15 of 15 phases pass, `24.78 s` |

The 15 phases, as the log prints them:

| Phase | Outcome |
|---|---|
| `worker-up` | the local Worker on `127.0.0.1:8907`, kv working |
| `bridge-tap-1` | `scripts/pcscd-bridge.py` reads the virtual card through `pcscd`; `p` and `c` come back |
| `worker-lnurlw-step1` | `HTTP 200`, `tag=withdrawRequest`, `k1==c` |
| `worker-rejects-tamper` | `HTTP 403`, "CMAC validation failed" |
| `bridge-tap-2-rotation` | a second read changes `p` and `c` |
| `worker-lnurlw-step1-tap2` | `HTTP 200`, `withdrawRequest`, `k1==c` |
| `error-model:card_removed_mid_read` | exit 2, `CardConnectionException: Card returned no valid response: Command successful. (0x00000000)` |
| `error-model:reader_disconnected` | exit 2, `NoCardException: Unable to connect: No smart card inserted. (0x8010000C)` |
| `error-model:malformed_cc` | exit 2, `NDEF File Control TLV not found in CC` |
| `error-model:truncated_ndef` | exit 2, `Read binary at offset 10 failed: SW=6B00` |
| `error-model:unexpected_sw` | exit 2, `Select NDEF file E104 failed: SW=6F00` |
| `error-model:multiple_readers` | exit 2, `readers=2`, secondary reader `NoCardException … (0x8010000C)` |
| `error-model:stale_handle` | exit 2, `Read binary at offset 0 failed: SW=6985` |
| `error-model:timeout` | exit 124, `TimeoutExpired: bridge read exceeded 4.0s` |
| `error-model:pcscd_restart` | exit 2, `CardConnectionException: Failed to transmit with protocol T1. Service not available. (0x8010001D)` |

**How it was kept off the host's own reader stack.** `roundtrip.py` was called with `--csock /root/boltcard-rig/run/pcscd-lane-bcw-f2.comm`
and `--unit pcscd-lane-bcw-f2`, because its defaults put the socket under `/run`. Its other arguments were `--vpcd-port 35990` and
`--worker-port 8907`. The lane-private `pcscd` ran as a transient unit started by `up.sh`. The host's `pcscd` (ports 35963 and
35964) is the same process in the "before" and "after" lines of every run. After the last run: unit inactive, socket gone, ports
35990 and 8907 free, no process of the rig left.

**Memory.** `roundtrip.py` peaked at `84,940 kB` resident. The host's used memory rose by at most `541 MB` over the run (sampled once
a second; it includes the Worker, the bridge, `pcscd` and the card process). The `memwatch` line of runs 1–3 is run 1's file printed
again, because the sampler of the driver's first version exited at once. Run 4 is the first real sample.

**One line of noise.** After `pcscd_restart`, Python prints "Exception ignored in: PCSCCardConnection.__del__ … Failed to disconnect"
when a connection object is dropped after `pcscd` went away. The verdict is not affected: exit code 0, 15 of 15.

### 6.4 Cost table

Wall time and peak memory on `ai-legion-small`, per step. Each row names its log.

| Step | Wall time | Peak memory | Log |
|---|---|---|---|
| Copy `emulator/` with rsync (`859,370,912` bytes) | `232.39 s` | not measured | `step1-prepare.log` |
| Copy `system-images/android-34/` with rsync and `zstd -3` (`3,257,678,170` bytes, `1,474,833,489` on the wire) | `482.18 s`, after an earlier attempt stopped at 600 s | not measured | `step1-rsync-sysimg.log` |
| Shallow clone of `main@09b0838` | `2.27 s` | not measured | `step1-clone-install.log` |
| `pnpm install --frozen-lockfile` | `76.52 s` | `1,775,020 kB` resident, 1.69 GiB | `step1-clone-install.log` |
| Start the local Worker | `2.19 s` | Worker process group, sum of peaks `718,768 kB` | `proof-a-emulator.run3.log` |
| Boot the emulator | `36.21 s` (`38.18 s`, `38.28 s`) | emulator `2,617,572 kB` at peak; host available never below `25,209 MB` | same |
| Whole Proof A driver | `156.90 s` | host used memory at most `6,706 MB` (`3,788 MB` at the start) | same |
| Build the reader's venv (`setup-venv.sh`) | `9.22 s` (`0.04 s` when built) | `78,964 kB` resident | `proof-b-vpcsc.run1.log` |
| `roundtrip.py`, 15 phases | `24.78 s` | script `84,940 kB` resident; host used memory up by at most `541 MB` | `proof-b-vpcsc.run4.log` |
| Whole Proof B driver | `25.51 s` | same | same |

For a later tier (inference from the table):

- A fresh host costs about 13 minutes of copying and installing (`793 s`) and `5.77 GiB` of disk, once.
- One emulator journey costs about 40 s of boot and 3.2 GiB while it runs (emulator 2.50 GiB, Worker 0.69 GiB).
- One reader journey costs about 25 s and under 1 GiB.
- The host never had less than `25,209 MB` available. The unit's emulator rule (start only above 6 GB available) was never close to
  binding.

### 6.5 The one directory to remove

`rm -rf /root/boltcard-rig` on `ai-legion-small` removes the rig. Contents at the end of the unit, `6,201,429,699` bytes on disk:

| Path under `/root/boltcard-rig/` | Size | What it is |
|---|---|---|
| `android-sdk/` | 3.83 GiB | `emulator/` and `system-images/android-34/`, copied from the primary host; `platform-tools` is a symlink to the host's `/usr/lib/android-sdk/platform-tools` |
| `avd/` | 976 MiB | the throwaway device `f2-rig` (`f2-rig.ini`, `f2-rig.avd/`) |
| `boltcard-cloudflareworker/` | 806 MiB | the shallow clone with its dependencies; `.wrangler/vpcsc-venv/` (the reader's venv, with the two additions of 6.3) and `.wrangler/vpcsc/` (the rig's run state) are inside it |
| `cache/` | 154 MiB | pnpm store, npm and pip caches |
| `data/` | 41 MiB | pnpm home and state |
| `tmp/` | 8.9 MiB | temporary files of the runs: adb and netsim logs, the emulator's `android-root/` |
| `recordings/` | 1.9 MiB | logs, stills, UI dumps, the recording and the transcript of the proofs |
| `scripts/` | 27 kB | `proof-a-emulator.sh`, `proof-b-vpcsc.sh` |
| `android-home/` | 8 kB | the emulator's and adb's user directory: adb key, emulator flags |
| `home/`, `config/` | 2.5 kB, 164 B | `HOME` and XDG config of the runs |
| `run/` | empty | socket of the lane-private `pcscd` while a reader run is active |

Two things were found outside the directory at the end of the unit and removed by hand: `/tmp/android-root/`, the emulator's
crash-report database (`emu-crash-37.1.11.db`), and `/tmp/adb.0.log` (887 bytes, written by the adb server of the first attempt,
before every process was given a `TMPDIR` inside the directory). Both were born at 14:14–14:15Z, before the first logged run
(14:18Z): the adb log names the directory's own adb key, and no other emulator is installed on that host. The crash database is
written by every emulator start, with or without `TMPDIR`: the third run touched its `settings.dat`. **A later tier must remove
`/tmp/android-root` after each emulator run, or find where to redirect it.**

### 6.6 The staged plan, restated: full virtualization only

Home of the rig: `ai-legion-small`, one directory, `/root/boltcard-rig/`.

The owner's word (2026-12-12, 13:50Z, verbatim): "the s20 is not for this project for now. you should prioritize full virtualization
including virtualized nfc communication with a virtual card (either the virtual boltcard app or a cap file that emulatest
ntat424)".

**What was withdrawn, and why.** Stages 3–6 of the plan drafted in section 3.6 each needed a physical device. They left the plan
when the owner took the physical phone out of this project.

| What was withdrawn | What it needed | What is not proved as a result |
|---|---|---|
| The dispatch-table assertion on a real phone (old stage 3) | one NFC-capable phone | tag dispatch from a real read, the chooser, a wallet's behaviour (3.1, row 6) |
| A phone presenting a card over HCE, read by a real reader or through the relay to a host card (old stage 4) | a phone for the card role; a USB reader or a second phone | a reader stack reading an HCE card; the relay against the virtual card (section 4, item 5) |
| The writer app on a physical NTAG 424 (old stage 5) | a phone; a card that may be written | the write path on silicon. The standing rule against physical card writes said the same |
| Physical cards at scale (old stage 6) | a batch of cards; the bench with its field arbiter, on another host | many physical cards under a real field |
| The Java Card applet (side track) | a Java Card runtime | superseded: the model is written in TypeScript in this repository (window runbook, 2026-12-12) |

The other side track of that draft, Cuttlefish with Casimir, is not scheduled and not needed by the four stages below. It would still
be full virtualization, and it stays an option for an evaluation if the owner allows a multi-gigabyte download.

**The plan.**

| Stage | What it adds | State at the end of this unit | Not built | Where it is queued |
|---|---|---|---|---|
| 1 | Emulator, Worker and intents: the headless device on `ai-legion-small`, the local Worker reached over `adb reverse`, a tap sent as an intent | proven by a hand-written driver (6.2): boot `36 s`, 2.50 GiB; `/card` and a tap URL open in the device's browser | the executor in the journey runner; a verdict that does not use the identity page | after F4w |
| 2 | The virtual card: the virtual NTAG 424 gets authentication, provisioning, key change and durable state, as a TypeScript model in this repository | the card process behind a real `pcscd`, read correctly, nine failure models (6.3); `virtual_ntag424.py` has no handler for an authentication command | the model itself | F3w |
| 3 | A reader program and a virtual card that talk APDUs to each other, with no hardware: this repository's own card programming page with its NFC layer replaced by a transport to the virtual card; the third-party Bolt Card programmer app the same way, where it can be built as a debug variant | the read side only: the bridge reads the card (6.3) | the write side: the page's Web NFC calls behind a transport; the third-party app as a debug variant | F4w; the third-party app after it |
| 4 | Scripted journeys and the film: journeys declared once, run on the executors of stages 1–3, each run recorded | the pieces: a transcript (`roundtrip.py --transcript`), one uncut take, stills (6.2, 6.3) | the runner; the journeys; captions; publishing of video (section 4, item 10) | F4w starts it; the rest after |

**What the owner's "go" must cover.** One thing: for the third-party programmer app of stage 3, a download and a build under
`/root/boltcard-rig/` on `ai-legion-small`. The earlier asks went with their stages: naming an NFC phone, a reader that may be
opened, a card that may be written, the bench. No stage of this plan needs a physical device.

**What a green run under this plan does not show.** The radio: tag discovery, field timing, a phone's NFC service and dispatch
table, a wallet on a real phone, the limits of physical silicon. If those are wanted again, it takes a physical device and the
owner's word to bring one back.

### 6.7 What this unit left unknown

1. Why the cardholder page's first fetch fails in the device's Chrome, and why the page then asks for the NFC permission (6.2, step 9).
   Not diagnosed. The Worker's log shows a client error "Failed to fetch" at that moment.
2. Where the emulator's crash database can be redirected. It went to `/tmp/android-root/` with `TMPDIR` set. Not searched.
3. Whether anything can open a `lnurlw://` tap URL on the device. Nothing does on this image. Not tried.
4. What changed in `/run/pcscd` during the last reader run. The directory's modification time changed in the second the last
   lane-private unit stopped; the directory holds only the host's own `pcscd.comm`. Not investigated further.
5. A fresh host needs two packages that `tools/vpcsc/setup-venv.sh` does not name (6.3). Whether they should be vendored under
   `tools/vpcsc/` or named as a host prerequisite is for the owner of that directory to decide.

### 6.8 Evidence

Every file is in `evidence/F2/` under `/root/handoffs/boltcard-campaign-2026-12/`, outside the repository. The proof logs carry two
commits: `HEAD`, this worktree, and `CLONE_HEAD`, the clone on the other host whose code ran. The proof logs were recorded with the
worktree clean at `12d37fb`. The three preparation logs carry `HEAD=77aaa14` and were written while this document was being drafted,
before its first commit, so their strict label is `77aaa14+dirty`: the one uncommitted file was this document, and the steps they
record ran on the other host, not from this worktree. Nothing in the directory is committed; this document quotes lines.

| Section | File | `HEAD` | What it is |
|---|---|---|---|
| 6.1 | `step1-prepare.log` | `77aaa14` | copying `emulator/` |
| 6.1 | `step1-rsync-sysimg.log` | `77aaa14` | copying `system-images/android-34/` |
| 6.1 | `step1-clone-install.log` | `77aaa14` | the clone, `pnpm install`, versions, memory |
| 6.2 | `proof-a-emulator.run3.log`, `proof-a-emulator-boot.run3.log`, `proof-a-worker.run3.log` | `12d37fb` | the cited run: driver, emulator, Worker |
| 6.2 | `proof-a-run3-cardholder.png`, `proof-a-run3-cardholder-tap.png`, `proof-a-run3-cardholder-tap-retry.png`, `proof-a-run3-ndef-tap.png` and their `.ui.xml` | `12d37fb` | the four stills and the text on screen |
| 6.2 | `proof-a-emulator-recording.run3.mp4` | `12d37fb` | the uncut recording, `83.31 s` |
| 6.2 | `proof-a-emulator.run1.log`, `proof-a-emulator-boot.run1.log`, `proof-a-worker.run1.log` | none | run 1: no `HEAD` line, first-run screens not cleared |
| 6.2 | `proof-a-emulator.run2.log`, `proof-a-emulator-boot.run2.log`, `proof-a-worker.run2.log`, `proof-a-run2-*`, `proof-a-emulator-recording.run2.mp4` | `12d37fb` | run 2: the same pages, a check on the wrong text |
| 6.2 | `script-proof-a-emulator.sh` | — | the driver as it last ran |
| 6.3 | `proof-b-vpcsc.run4.log`, `proof-b-vpcsc-transcript.run4.json`, `proof-b-worker.run4.log` | `12d37fb` | the cited run and its transcript |
| 6.3 | `proof-b-vpcsc.run3.log`, `proof-b-vpcsc-transcript.run3.json`, `proof-b-worker.run3.log` | `12d37fb` | run 3: the same 15 phases, a stale memory line |
| 6.3 | `proof-b-vpcsc.run1.log`, `proof-b-vpcsc.run2.log` | `12d37fb` | the two setup failures |
| 6.3 | `script-proof-b-vpcsc.sh` | — | the driver as it last ran |

The unit gate's own record, when it has run, is in `evidence/w2-F2-<commit>/` beside this directory.

