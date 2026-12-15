# Virtual NTAG 424 DNA Card Model (`tools/ntag424/`)

A pure-APDU TypeScript software model of the NXP NTAG 424 DNA contactless IC, callable in-process from Vitest unit/lifecycle tests and attachable to a lane-private `pcscd` through `vsmartcard` `vpcd`.

## Architecture Decision

**One TypeScript model, no Java Card applet.**

- The single card model lives in `tools/ntag424/`. It uses `@ntag424/crypto` v1.4.0 (shared with the Worker for AES-CMAC and deterministic key derivation) and `@noble/ciphers` (`@noble/ciphers/aes.js`, an existing devDependency, for AES-ECB/CBC). It does **not** import `aes-js` and adds no new dependencies.
- EV2 session-key derivation (`SV1`/`SV2`), command/response IV and truncated MAC calculation, and SDM mirroring/rendering are implemented in `tools/ntag424/crypto.ts` and `tools/ntag424/sdm.ts` because `@ntag424/crypto` v1.4.0 exports only card-key derivation and SUN read-path verification primitives (no EV2 session, secure-messaging, or SDM-rendering primitives).
- `tools/vpcsc/virtual_ntag424.py` is kept only as a thin Python `vpcd` transport adapter that spawns `node tools/ntag424/vpcd-bridge.mjs`, relays APDUs over JSON-lines, and layers the `vpcd` fault-injection error models on top.
- **No Java Card applet (`.cap`)**: no public NTAG 424 DNA Java Card applet was found. Writing a custom `.cap` applet would be this project's own reimplementation behind a heavier Java Card / GlobalPlatform toolchain with no fidelity gain over the TypeScript model.

## Runtime Requirement

- `tools/ntag424/vpcd-bridge.mjs` and `tools/ntag424/render-taps.mjs` import TypeScript modules directly using `node:module` `registerHooks` (`tools/ntag424/ts-resolve.mjs`), which requires **Node.js 22.18 or later**: `registerHooks` arrived in 22.15.0, and loading the model as these tools do also needs type stripping on by default, which arrived in 22.18.0 (on a release before it both tools end in one line that names 22.18). Because `tests/ntag424/vpcdBridge.test.ts` and `tests/ntag424/renderTaps.test.ts` spawn `vpcd-bridge.mjs` and `render-taps.mjs` unconditionally during `npm test`, running the unit tier also requires Node 22.18+.

## Sources of Truth

- **NTAG 424 DNA Data Sheet** (NXP `NT4H2421Gx`, Rev. 3.0) — command set, file system, access rights, key versions, configuration options, and status words.
- **NXP AN12196** (*NTAG 424 DNA and NTAG 424 DNA TagTamper features and hints*) — EV2 mutual authentication, secure messaging (`CommMode.MAC` / `CommMode.Full`), session key derivation (`SV1`/`SV2`), and Secure Dynamic Messaging (SDM / SUN).
- **Repository conformance vectors** (`tests/conformance/ntag424-vectors/vectors.json`) — SUN `p=`/`c=` known-answer vectors.

## Implemented Commands

| Command | CLA / INS | Data Sheet / AN12196 Ref | Notes |
|---|---|---|---|
| `ISOSelectFile` | `00 A4` | NT4H2421Gx §10.4.1 / ISO 7816-4 | Select by DF Name/AID (`D2760000850101`), MF (`3F00`), or EF FID (`E103`, `E104`, `E105`) |
| `ISOReadBinary` | `00 B0` | NT4H2421Gx §10.4.2 | Reads selected file; applies dynamic SDM mirroring on File 2 when enabled |
| `ISOUpdateBinary` | `00 D6` | NT4H2421Gx §10.4.3 | Writes selected file subject to `Write`/`ReadWrite` access rights |
| `GetVersion` | `90 60` + `90 AF` | NT4H2421Gx §10.8.2 | 3-frame hardware/software/production version response |
| `AuthenticateEV2First` | `90 71` + `90 AF` | NT4H2421Gx §10.3.1, AN12196 §3 | 2-part AES-128 mutual auth; derives `SesAuthENCKey`, `SesAuthMACKey`, `TI`, resets `CmdCtr=0` |
| `AuthenticateEV2NonFirst` | `90 77` + `90 AF` | NT4H2421Gx §10.3.2 | Subsequent EV2 auth preserving `TI` and `CmdCtr` |
| `GetKeyVersion` | `90 64` | NT4H2421Gx §10.6.2 | Returns 1-byte version for key `0`–`4` |
| `ChangeKey` | `90 C4` | NT4H2421Gx §10.6.1 | `CommMode.Full`; updates key `0` (own key) or `1`–`4` (XOR with old key + CRC32) and key version |
| `GetFileSettings` | `90 F5` | NT4H2421Gx §10.7.2 | Returns file type, options, access rights, size, and SDM configuration |
| `ChangeFileSettings` | `90 5F` | NT4H2421Gx §10.7.1 | `CommMode.Full`; updates access rights, comm mode, and SDM options/offsets/counter limit |
| `GetFileCounters` | `90 F6` | NT4H2421Gx §10.7.3 | Returns 24-bit `SDMReadCtr` (subject to `SDMCtrRet` access right) |
| `ReadData` | `90 AD` | NT4H2421Gx §10.8.1 | Native file read with `Plain`/`MAC`/`Full` comm mode and SDM mirroring |
| `WriteData` | `90 8D` | NT4H2421Gx §10.8.2 | Native file write with `Plain`/`MAC`/`Full` comm mode and access-right enforcement |
| `SetConfiguration` | `90 5C` | NT4H2421Gx §10.5.1 | `CommMode.Full`; options `0x00` (PICC config / Random ID), `0x04` (ATS), `0x05` (PDCap), `0x0A` (failed auth counter), `0x0B` (HW/SW config) |
| `GetCardUID` | `90 51` | NT4H2421Gx §10.5.2 | `CommMode.Full`; returns the 7-byte real UID (including when Random ID is enabled) |
| `Read_Sig` | `90 3C` | NT4H2421Gx §10.8.3 | Returns 56-byte synthetic originality signature |

### File System, Keys, SDM, and Durable State

- **Three standard files**: File 1 (`0xE103`, Capability Container, 32 bytes), File 2 (`0xE104`, NDEF, 256 bytes), File 3 (`0xE105`, Proprietary, 128 bytes), each with independent `Read`, `Write`, `ReadWrite`, and `Change` access nibbles (`0x0`–`0x4`, `0xE` Free, `0xF` Never).
- **Key file & per-key failed-auth tracking**: 5 AES-128 keys (`K0`–`K4`) with per-key version bytes, `TotFailCtr`, `SeqFailCtr`, and per-key `authDelayActive` flags (AN12196 §7.4). Factory-fresh cards start with all-zero keys (version `0`), free NDEF read/write, and SDM disabled.
- **Secure Dynamic Messaging (SDM / SUN)**: on each NDEF read after reset/tap, computes encrypted `PICCData` (`0xC7 || UID(7) || SDMReadCtr(3) || 5 random padding bytes` under `K1`, per AN12196 §4.4.2; `sdm.ts:420-422`), optional `SDMENCFileData` (AES-CBC under `KSesSDMFileReadENC`, `sdm.ts:440-448`, verified against AN12196 Tables 4 and 6 in `tests/ntag424/knownAnswer.test.ts`), and truncated 8-byte `SDMMAC` (under `K2` via `SV2`), mirrors them into the NDEF URI, and increments `SDMReadCtr`. When `SDMReadCtrLimit` is enabled and reached, reads are refused.
- **Durable JSON state**: `card.toJSON()` and `Ntag424Card.fromJSON(json)` serialize/restore the full card state (UID, keys, versions, files, SDM settings, `SDMReadCtr`, configuration including per-key `totFailCtr`, `seqFailCtr`, and `authDelayActive`). `vpcd-bridge.mjs --state-file <path>` persists state across restarts.

## SDM MAC Input Window Conventions & Worker Callback Behaviour

### Standard Bolt Cards vs. Windowed-MAC Cards

Both `Ntag424Card.boltcard()` and `vpcd-bridge.mjs` default to an **empty MAC input window** (`SDMMACInputOffset === SDMMACOffset`, NXP AN12196 §4.4.4.2.1 Table 5: `SDMMAC = MACt(KSesSDMFileReadMAC; empty)`). `bolty-rs` records the same rule for the card verifiers: "Standard Bolt Card services (LNbits, sdm-backend, boltcard.org) configure cards with `SDM_MAC_Input_Offset == SDM_MAC_Offset`, producing an empty MAC input range" (`crates/bolty-ntag/src/lib.rs:53-63`), hardware-audited 2026-06-15 on an ACS ACR1252 + NTAG 424 DNA (full burn → read cycle, `mac=true`). The empty window is what every programmer in this line writes:

- `bolt-card-programmer` (`app/class/NTag424.tsx:354-357` sets `SDMMACInputOffset = SDMMACOffset`; `app/utils/sunVerify.ts:51` verifies a zero-length MAC input)
- `bolt-nfc-android-app` (`src/class/Ntag424.js:413-416` and `BoltCardWrapper.java:180,183,206,209`)
- `bolty-rs` (`crates/bolty-ntag/src/lib.rs:77-82` `standardize_url_template` inserts `[[` before `{mac}`)
- `tools/vpcsc/sun.py` (`docs/engineering-campaign/evidence/F/SIMULATOR-FIDELITY-notes.md:31`)

A **non-empty URI-body MAC window** (`SDMMACInputOffset = 7`, covering the URI body up to the `c=` value) is what the `ntag424` Rust crate writes for a URL template without `[[` (`crates/bolty-ntag/src/lib.rs:55-56`) and what this repository's `scripts/pcscd-bridge.py` computes (`_compute_sdm_offsets`, lines 792–827, applied by its `POST /burn`). The model supports it explicitly via `macInputOffset: BOLT_CARD_URI_BODY_MAC_INPUT_OFFSET` (`7`) or `vpcd-bridge.mjs --mac-input-offset 7`.

### Observed Worker Behaviour: Windowed-MAC Card (`SDMMACInputOffset = 7`) under Default `k1 = c`

The model exposes an asymmetry in the Worker's MAC-window fallback (commit `abd8e1e`) that is pinned as a characterization test in `tests/ntag424/lifecycle.test.ts:318-377` (Worker source was not modified in this unit):

1. **Minimal reproducing sequence**:
   - Create a windowed-MAC card: `Ntag424Card.boltcard({ uid: "04c0ffee445566", issuerKey: "00000000000000000000000000000001", urlBase: "https://boltcard.test", macInputOffset: 7 })` (or burn a real NTAG 424 DNA card with `SDMMACInputOffset = 7`).
   - Tap the card and send Step 1 `GET https://boltcard.test/?p=<P>&c=<C>` to the Worker in default posture (`K1_FRESH` unset, `k1 = c`) → **`200`** `withdrawRequest` (`callback = .../boltcards/api/v1/lnurl/cb/<P>`, `k1 = <C>`).
   - Fetch an invoice and send Step 2 `GET https://boltcard.test/boltcards/api/v1/lnurl/cb/<P>?k1=<C>&pr=<bolt11>` → **`403`** `{ status: "ERROR", reason: "CMAC validation failed" }`.
   - Repeat with `K1_FRESH=1` → Step 1 **`200`**, Step 2 **`200`** `{ status: "OK" }`.
2. **Probable cause**: At Step 1 (`handlers/lnurlwHandler.ts:162`), `buildMacWindowData(request.url, c)` (`boltCardHelper.ts:7-14`) extracts the URI body up to `c=`, so `validateCmac()` (`boltCardHelper.ts:106-116`) succeeds via its window fallback. At Step 2 under default `k1 = c` (`handlers/lnurlHandler.ts:70,84-89`), the callback URL carries `k1=<C>` (not `c=<C>`) so `buildMacWindowData()`'s `[?&]c=` regex returns `null`, and the callback URL path/query no longer matches the original tap URL the card MAC'd anyway. Only the empty-window check runs, rejecting the callback with `403`. Under `K1_FRESH=1`, Step 2 sets `skipCmac: true` (`handlers/lnurlHandler.ts:62-68,88`) and authorizes via the server-stored random `k1` challenge instead.
3. **Real-card reachability**: Standard Bolt Cards (empty MAC window, `SDMMACInputOffset === SDMMACOffset`) are **not affected** — both Step 1 and Step 2 return `200` under default `k1 = c`. A real NTAG 424 DNA card programmed with a non-empty window **can** reach this Step-1 `200` → Step-2 `403` failure under the default `k1 = c` posture: the window is a standard card feature (AN12196 Table 6), and both the `ntag424` crate default and this repository's `scripts/pcscd-bridge.py` settings produce it. Not verified here: a physical windowed card on a reader (this unit is hardware-free), and whether the bridge's `POST /burn` still completes on hardware — commit `9144f1b` records the Playwright USB provider burning through `bolty-cli` (empty window) instead. The one physical card in this repository's records (`041065FA967380`, `docs/PHYSICAL-CARD-TESTING.md`) was burned with `bolty-cli` and is therefore not affected. Reported as a Worker finding; the Worker source is unchanged in this unit.

4. **Prepared configuration (`REFUSE_WINDOWED_MAC`, default OFF; issue #132)**: with the binding truthy, step 1 refuses a windowed-MAC tap with `403` and records nothing, instead of answering a `withdrawRequest` that the callback must refuse. The refusal asks the callback's own check with the callback's inputs (`needsMacWindow()` in `handlers/lnurlwHandler.ts`); `tests/refuseWindowedMac.test.ts` pins that step 1 refuses under the flag exactly when the callback refuses without it, for a windowed card, a standard card and a windowed per-card card (the window and the per-card retry at once); a standard per-card card is pinned as not refused. The same refusal is pinned for `clnrest` cards, under `REPLAY_ENFORCE`, and for a card with no Durable Object row. In a state where step 1 already refuses a windowed card (`keys_delivered`, `pending`, `wipe_requested`, `terminated`) the flag changes nothing. Under `K1_FRESH` the flag has no effect: a windowed card withdraws there when it is `active`, `discovered` or `legacy`, and `keys_delivered` and `pending` still refuse it, because they need a version scan or a discovery that reads an empty window. Not covered by the flag: the LNURL-pay path, where a windowed-MAC card gets `200 payRequest` and a `403` callback for the same reason (its callback builds the window from `/lnurlp/cb?…`, not from the tap URL).
5. **p decode keeps the first K1 candidate whose plaintext starts with `C7` (issue #149)**: `extractUIDAndCounter` returns the first candidate's UID. As the model pads the block with random bytes, an unrelated candidate tried ahead of the card's own K1 is accepted on 1 in 256 reads, and the tap is then refused with `403 CMAC validation failed` and records nothing. Measured through the decoder with 0, 1 and 2 candidates ahead: 0, 12 and 27 wrong of 4000. Exposed: a card whose key is not first in a `BOLT_CARD_K1` list or pair, and every per-card card under `ENABLE_PERCARD_FALLBACK`. So a test that puts an unrelated K1 ahead of a model card's own key is flaky by construction: keep the card's key first.

## What Is Not Modelled

- RF physical layer, ISO 14443-3/4 framing, and anti-collision protocol (the model operates at the APDU layer; `vpcd` supplies ATR and T=1 transport).
- LRP (`AuthenticateLRP` / `0x71` with LRP mode) — only AES-128 EV2 is modelled.
- TagTamper (`TTStatus` / physical tamper loop).
- Real NXP ECC originality signature (`Read_Sig` returns deterministic synthetic bytes, not an NXP-signed certificate).
- EEPROM write endurance, power-loss tearing, RF timing / FWT clock (`SpentTimeCtr`), or side-channel behaviour.

## Using the Model In Process (Tests)

```ts
import {
  Ntag424Card,
  authenticateEv2First,
  buildBoltcardUrlTemplate,
  computeBoltcardSdmOffsets,
  writeData,
  changeFileSettings,
  changeKey,
  tapNdefUrl,
} from "../tools/ntag424/index.js";

// 1. Factory-fresh card, personalise via APDUs, or start pre-personalised:
const card = Ntag424Card.boltcard({
  uid: "04b10000000001",
  issuerKey: "00000000000000000000000000000001",
  urlBase: "https://boltcard.example",
  version: 1,
});

// 2. Simulate a tap and feed the resulting URL to the Worker:
const url = tapNdefUrl(card);

// 3. Save and restore durable state:
const saved = JSON.stringify(card.toJSON());
const restored = Ntag424Card.fromJSON(saved);
```

See `tests/ntag424/commands.test.ts`, `tests/ntag424/knownAnswer.test.ts`, `tests/ntag424/lifecycle.test.ts`, and `tests/ntag424/vpcdBridge.test.ts`.

## Rendering Static Taps (`tools/ntag424/render-taps.mjs`)

`render-taps.mjs` renders the taps a bolt-card-personalised NTAG 424 presents over a range of SDM read
counters, with no card, no reader and no network: the model answers the read sequence a phone performs,
and every rendered tap is checked with the Worker's own primitives (`decryptP` and `verifyCmac` from
`@ntag424/crypto`) before anything is written. A rendered URL written onto a blank NTAG 424 with any NDEF
writer (Web NFC on a phone, for one) makes a static card: real silicon for storage and radio, the signature
computed here. The Worker judges its tap exactly as the tap of a card that signs by itself.

```bash
# once: a directory of its own for key material, outside any git working tree.
# 00000000000000000000000000000001 is the public development key.
install -d -m 0700 "$HOME/boltcard-bench"
(umask 077; printf '%s\n' 00000000000000000000000000000001 > "$HOME/boltcard-bench/issuer-key.txt")

node tools/ntag424/render-taps.mjs \
  --uid 04b10000000001 \
  --url-base http://127.0.0.1:8908 \
  --issuer-key-file "$HOME/boltcard-bench/issuer-key.txt" \
  --from 1 --count 10 \
  --out "$HOME/boltcard-bench/taps-04b10000000001.json"
```

`--uid` is the 14 hex characters of the card identifier and `--url-base` the scheme and host of the Worker,
without a path or a trailing slash; `--version`, `--from` and `--count` select the key version and the
counter range (at most 1000 taps). `--help` prints the full usage.

The issuer key is read only from the file named by `--issuer-key-file`: a regular file that holds the key
and nothing else (32 hex characters), or `-` for standard input. No option and no environment variable
takes it, an argument that carries something shaped like a key is refused without being echoed, wherever it
stands and before anything else is looked at (`--help` and `-h` included), and the path of the key file is
never printed.

The tool refuses, each with one line on standard error, exit status 2 and nothing on standard output:

- a key file that is missing, empty, not a regular file (a directory, a pipe or a device; nothing is waited
  on), larger than 4 KiB, or that holds anything but one key of 32 hex characters;
- an output path that exists already (a file, a directory or a symbolic link, one pointing nowhere
  included), that lies inside a git working tree, or that is standard output (`--out` is required);
- a missing or malformed `--uid` or `--url-base`, and a counter or a version outside its range;
- a tap that the Worker's own primitives do not open and verify: nothing is then written.

The output file is created with mode `0600` whatever the umask is, is never overwritten, and a write that
fails leaves no partial file behind. **It holds key material**: the `p` and `c` of each tap let whoever
holds them present these taps, and beside them come SHA-256 fingerprints (not the keys) of the five keys
the Worker derives from the issuer key. It may live only in a new file outside any git working tree; a key
file that holds a key which is not public belongs there too. Standard output carries one summary line
(`out`, `uid`, `version`, `taps`). The report's schema is `static-taps/1`.

Two renders of one counter give the same `c` and a different `p`: the model pads the PICC data with five
random bytes (AN12196 §4.4.2) and the Worker ignores the padding, so either is a valid tap for that
counter.

`tests/ntag424/renderTaps.test.ts` holds the rules above. It runs the script as a child process and checks
the report against `decryptP` and `verifyCmac` and against the independent Python model in
`tools/vpcsc/sun.py`. That last check needs a Python with `pycryptodome` (`tools/vpcsc/requirements.txt`;
`PYTHON` names the interpreter) and is skipped where there is none, which includes the pull request
runner.

## Attaching the Model to `pcscd` via `vpcd`

`tools/vpcsc/up.sh` starts a lane-private `pcscd` (using `libifdvpcd.so`) and launches `tools/vpcsc/virtual_ntag424.py`, which delegates all APDU execution to `node tools/ntag424/vpcd-bridge.mjs`:

```bash
# Start lane-private pcscd + virtual NTAG 424 card (delegated to tools/ntag424/)
VPCSC_URL_BASE=http://127.0.0.1:8908 bash tools/vpcsc/up.sh

# Run full round-trip + all 9 vpcd error models against a local Worker
.wrangler/vpcsc-venv/bin/python3 tools/vpcsc/roundtrip.py --worker-port 8908 --vpcd-port 35990

# Tear down
bash tools/vpcsc/down.sh
```

To attach a factory-fresh card with persistent state, pass `--fresh --state-file /tmp/card.json` to `virtual_ntag424.py` (forwarded to `vpcd-bridge.mjs`).

### The issuer key comes only from a file

`vpcd-bridge.mjs` reads the issuer key from the regular file named by `--issuer-key-file <path>`, and from
nowhere else: no option takes the key, no environment variable is looked at, there is no built-in key, and
standard input is the command channel (`{"op":"apdu",...}`), so the key cannot be given there. The file holds
the key and nothing else (32 hex characters), is open to its owner alone (mode `0600`) and is not a symbolic
link. It is required for a card personalised as a bolt card; `--fresh` and a `--state-file` that exists need
no key. `--help` prints the full usage.

`tools/vpcsc/virtual_ntag424.py` hands the bridge that file name and never a value: `--issuer-key-file <path>`,
or `VPCSC_ISSUER_KEY_FILE`. A bench that names no file gets the public development key
(`00000000000000000000000000000001`) from `.wrangler/vpcsc/issuer-key.txt`, which the script writes once with
mode `0600`, so `tools/vpcsc/up.sh` is started as before. Its former `--issuer-key` option and
`VPCSC_ISSUER_KEY` are gone: the option is refused like any key-shaped argument, and the variable draws one
warning and is not read. The script takes no abbreviated options, so `--issuer-key` with any other value is
an unknown argument and is never taken for `--issuer-key-file`.

```bash
# once, for a key that is not public: a directory of its own, outside any git working tree.
install -d -m 0700 "$HOME/boltcard-bench"
(umask 077; printf '%s\n' <32 hex characters> > "$HOME/boltcard-bench/issuer-key.txt")

VPCSC_ISSUER_KEY_FILE="$HOME/boltcard-bench/issuer-key.txt" VPCSC_URL_BASE=http://127.0.0.1:8908 bash tools/vpcsc/up.sh
```

A key-shaped argument, a run of 32 hex characters with or without a `0x` prefix wherever it stands, is
refused before anything else is looked at, a request for `--help` or `-h` included, and before the bridge
loads anything: one line on standard error, exit status 2, nothing on standard output, no state file
written, and the value is not repeated. Every other refusal ends the same way, never with a stack trace: a
key file that is missing, a symbolic link, not a regular file, open to others, or holds anything but one
key; an unknown option, an option without its value, a version or a counter outside its range; a state file
that is not a regular file, or cannot be read or written, at the start or at the end; a state file that is
not JSON, or that is JSON but not a card state the model can load (one fixed line each, quoting nothing
from the file, so a key file named as the state file by mistake ends there without a character of the key);
a standard output that nobody reads any more.

The key file and the state file are opened without waiting, and checked through what was opened rather than
through the path: a directory, a pipe or a device at either path is refused in the line above, and a pipe is
never waited on for a writer.

Nothing the bridge writes to standard output or standard error carries the issuer key or a card key: the
answer to `{"op":"state"}` names the card's five keys by SHA-256 fingerprint (`keyFingerprints`, beside
`keyVersions`) and carries no `keysHex`. The state file does hold them, since it is what restores the card:
the bridge creates it with mode `0600` whatever the umask is, and closes an existing one to that mode.

`tests/ntag424/vpcdBridge.test.ts` holds the bridge's rules above; `tests/vpcsc/virtualNtag424.test.ts` holds
the caller's. Neither opens a reader: the first talks to the bridge over a pipe, the second to a stub.

## Fidelity Limits (Plain Words)

This model proves that our APDU sequences, EV2 session crypto, key rotation, access-right checks, SDM mirroring (including `SDMENCFileData`), and Worker verification agree with the NXP data sheet and AN12196 vectors. It does **not** prove RF field behaviour, reader firmware quirks, Android/iOS NFC stack differences, or physical card durability — those still require a real NTAG 424 DNA card on a physical reader.

Specific model simplifications to keep in mind:

- **Clockless authentication delay**: `authDelayActive` is tracked per key (matching AN12196 §7.4's per-key counter sets) and serialized in JSON state, but the model has no RF FWT clock (`SpentTimeCtr`). Calling `resetField()` clears all active authentication delays (and `ChangeKey` clears the changed key's delay and counters).
- **`isFresh()` scope**: `card.isFresh()` (`tools/ntag424/card.ts:562-573`) checks only that all 5 keys are all-zero with version `0`, File 2 SDM is disabled, and File 2 `NLEN === 0`. It does not inspect file access rights (for example, a `Never` change right), communication modes, trailing bytes past `NLEN`, or `SetConfiguration` flags (`useRid`, `lrpEnabled`, failed-auth settings).
- **`vpcd` error models**: the 9 transport/reader fault models in `tools/vpcsc/virtual_ntag424.py` are exercised by `tools/vpcsc/roundtrip.py` and `tests/vpcsc/vitest.vpcsc.config.js`, not by the default `npm test` unit tier.
