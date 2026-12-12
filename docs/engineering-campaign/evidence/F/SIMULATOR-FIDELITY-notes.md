# Virtual NTAG 424 Simulator Fidelity Notes

This document records the exact scope and limits of `tools/vpcsc/virtual_ntag424.py` and `tools/vpcsc/sun.py`.

## 1. Implemented and Verified

- **NFC Forum Type-4-Tag (T4T) NDEF read-path APDU surface**:
  - `SELECT` by AID (`00 A4 04 00 07 D2760000850101 00`) -> `9000` (other AIDs -> `6A82`).
  - `SELECT` by File ID (`00 A4 00 0C 02 <FID>`):
    - Capability Container `E103` -> `9000` (15-byte CC v2.0 with NDEF File Control TLV `04 06 E1 04 00 FF 00 FF`).
    - NDEF file `E104` -> `9000` (regenerates SUN `p=`/`c=` and increments counter).
    - Unknown FID -> `6A82`; selecting file before selecting NDEF AID -> `6985`.
  - `READ BINARY` (`00 B0 <P1> <P2> <Le>`):
    - Returns NLEN-framed NDEF URI record (`NLEN(2 BE) || D1 01 <plen> 55 <prefix> <uri>`).
    - Returns `6985` if no file is selected; `6B00` if offset is beyond EOF.
  - ISO 7816-4 error status words: `6700` (wrong length), `6A82` (not found), `6A86` (bad P1/P2), `6B00` (wrong offset), `6D00` (unsupported INS), `6E00` (unsupported CLA), `6985` (conditions not satisfied), `6F00` (internal error, via error model).
- **SUN cryptography (`tools/vpcsc/sun.py`)**:
  - Deterministic key derivation (`DETERMINISTIC.md`, pinned to `issuer=0000..01`, `UID=04a39493cc8680`, `v1 -> K1=55da174c9608993dc27bb3f30a4a7314`).
  - `p=` AES-ECB/CBC(IV=0) over `C7 || UID(7) || ctr_le3 || 0x00*5`.
  - `c=` truncated CMAC over `SV2 = 3CC300010080 || UID(7) || ctr_le3` (pinned to NXP AN12196 §4.4.4.2.1 Table 5: `UID=04DE5F1EACC040`, `ctr=0x3D`, `K2=0^16 -> 94EED9EE65337086`).
- **Real PC/SC transport**:
  - Served to a real `pcscd` daemon via `libifdvpcd.so` (vsmartcard vpcd protocol) on a lane-private socket (`/run/pcscd-lane-bcw.comm`) and read by the unmodified `scripts/pcscd-bridge.py`.
- **Selectable failure modes (9 error models)**:
  - `card_removed_mid_read`, `reader_disconnected`, `malformed_cc`, `truncated_ndef`, `unexpected_sw`, `multiple_readers`, `stale_handle`, `timeout`, `pcscd_restart`.

## 2. Modelled Approximately

- **SDM counter (`SDMReadCtr`)**: increments in memory on each `SELECT` of `FID_NDEF` (`E104`), resetting to `--start-counter` (default `1`) when `virtual_ntag424.py` restarts. No non-volatile persistence across process restarts.
- **ATR & protocol**: synthesizes a generic T=1 ISO 7816 ATR via `Iso7816OS.makeATR`, not a byte-exact NXP NTAG 424 DNA ATS/historical-bytes sequence.
- **Anti-collision UID (`FF CA 00 00 00` / `00 CA 00 00 00`)**: not implemented on the virtual card; the UID is carried inside the encrypted `p=` parameter (matching `scripts/pcscd-bridge.py` `read_card()`).
- **Empty MAC window**: `make_c()` uses `window=b""` (`SDMMACInputOffset == SDMMACOffset`), matching the boltcard convention. Non-empty ASCII MAC windows are supported in `sun.py` but not exercised by default.

## 3. NOT Implemented (Out of Scope)

The virtual card **does NOT** validate card programming, key-changing, or physical NTAG 424 DNA security state:

- No `AuthenticateEV2First` (`90 71`) / `AuthenticateEV2NonFirst` (`90 77`) / `90 AF` mutual authentication.
- No `CommMode.MAC` or `CommMode.FULL` secure messaging (IV chaining, session key derivation, command counter).
- No `ChangeKey` (`90 C4`), `ChangeFileSettings` (`90 5F`), `GetFileSettings` (`90 F5`), `WriteData` (`90 8D`), or `GetVersion` (`90 60`).
- No authentication delay (`91 AE`) or attack counter throttling.
- No RF field timing, anti-collision, or physical card burn/wipe semantics.
