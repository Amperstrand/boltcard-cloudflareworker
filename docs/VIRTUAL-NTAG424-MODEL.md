# Virtual NTAG 424 DNA Card Model (`tools/ntag424/`)

A pure-APDU TypeScript software model of the NXP NTAG 424 DNA contactless IC, callable in-process from Vitest unit/lifecycle tests and attachable to a lane-private `pcscd` through `vsmartcard` `vpcd`.

## Architecture Decision

**One TypeScript model, no Java Card applet.**

- The single card model lives in `tools/ntag424/` and shares the Worker's own cryptographic primitives (`@ntag424/crypto`, `aes-js`), so the card and the verifier cannot silently drift apart.
- `tools/vpcsc/virtual_ntag424.py` is kept only as a thin Python `vpcd` transport adapter that spawns `node tools/ntag424/vpcd-bridge.mjs`, relays APDUs over JSON-lines, and layers the `vpcd` fault-injection error models on top.
- **No Java Card applet (`.cap`)**: no public NTAG 424 DNA Java Card applet was found. Writing a custom `.cap` applet would be this project's own reimplementation behind a heavier Java Card / GlobalPlatform toolchain with no fidelity gain over the TypeScript model.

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
- **Key file**: 5 AES-128 keys (`K0`–`K4`) with per-key version bytes. Factory-fresh cards start with all-zero keys (version `0`), free NDEF read/write, and SDM disabled.
- **Secure Dynamic Messaging (SDM / SUN)**: on each NDEF read after reset/tap, computes encrypted `PICCData` (`0xC7 || UID(7) || SDMReadCtr(3) || 5×0x00` under `K1`) and truncated 8-byte `SDMMAC` (under `K2` via `SV2`), mirrors them into the NDEF URI, and increments `SDMReadCtr`. When `SDMReadCtrLimit` is enabled and reached, reads are refused.
- **Durable JSON state**: `card.toJSON()` and `Ntag424Card.fromJSON(json)` serialize/restore the full card state (UID, keys, versions, files, SDM settings, `SDMReadCtr`, configuration). `vpcd-bridge.mjs --state-file <path>` persists state across restarts.

## What Is Not Modelled

- RF physical layer, ISO 14443-3/4 framing, and anti-collision protocol (the model operates at the APDU layer; `vpcd` supplies ATR and T=1 transport).
- LRP (`AuthenticateLRP` / `0x71` with LRP mode) — only AES-128 EV2 is modelled.
- TagTamper (`TTStatus` / physical tamper loop) and `SDMENCFileData` beyond the standard boltcard PICCData + SDMMAC layout.
- Real NXP ECC originality signature (`Read_Sig` returns deterministic synthetic bytes, not an NXP-signed certificate).
- EEPROM write endurance, power-loss tearing, RF timing, or side-channel behaviour.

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

## Fidelity Limits (Plain Words)

This model proves that our APDU sequences, EV2 session crypto, key rotation, access-right checks, SDM mirroring, and Worker verification agree with the NXP data sheet and AN12196 vectors. It does **not** prove RF field behaviour, reader firmware quirks, Android/iOS NFC stack differences, or physical card durability — those still require a real NTAG 424 DNA card on a physical reader.
