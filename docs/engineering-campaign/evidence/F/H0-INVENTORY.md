# H0 Read-Only Hardware & Lab Inventory

Recorded by `tools/hw/discover.sh` (read-only enumeration; no card connections or APDUs sent, no daemons restarted).
Raw log: `/root/handoffs/boltcard-campaign-2026-12/evidence/F/h0-discovery.txt`.

## 1. USB Devices (`lsusb`)

| Bus/Device | VID:PID | Description |
|---|---|---|
| 001/002 | `0403:6001` | FTDI FT232 Serial (UART) IC |
| 001/006 | `1a86:55d4` | QinHeng Electronics USB Single Serial |
| 001/011 | `18d1:4ee7` | Android phone (charging + debug; serial redacted) |
| 001/012 | `08e6:3437` | Gemalto GemPC Twin SmartCard Reader (contact) |

Note: Reference contactless readers (ACS ACR1252, OmniKey CardMan 3121) are not currently enumerated on the local USB bus.

## 2. PC/SC Daemons & Lane Instances

- **System `pcscd`**: `active (running)`, PID `198539`, `/usr/sbin/pcscd --foreground`. Owns real USB readers. Untouched.
- **Active lane instance**: `pcscd-lane@vjavacard.service` + `pcscd-lane@vjavacard.socket`, PID `1093954`, `/usr/sbin/pcscd --foreground -c /etc/reader.conf.d.lanes/vjavacard`. Untouched.
- **Config dirs under `/etc/reader.conf.d.lanes/`**: `boltcard`, `m5stick`, `nr7101-modem`, `nucula`, `vjavacard`.

## 3. System `pcscd` Reader List (list-only, no `SCardConnect`)

- `[0]` `NR7101_9eSIM 00 00`
- `[1]` `NR7101_9eSIM 00 01`
- `[2]` `Gemalto PC Twin Reader (BCF852F0) 00 00`

## 4. Virtual Smart Card (`vpcd`) Drivers

- `/usr/lib/pcsc/drivers/serial/libifdvpcd.so` -> `libifdvpcd.so.0.8` (standard Debian vsmartcard vpcd driver)
- `/usr/local/lib/pcsc/drivers/serial/libifdvpcd-amperstrand.so` (and variants)

## 5. ADB Devices

- 1 Android device attached (`model:moto_g_7__power`, `product:lineage_ocean`, serial redacted).

## 6. Labgrid Exporter Summary (`/etc/labgrid/exporter-nfc.yaml`)

Configured resource groups: `m5stick-usb` (SerialPort), `stm32f469-stlink` (SerialPort), `stm32f469-ccid` (USBDevice), `stm32f746-stlink` (SerialPort), `stm32f746-ccid` (USBDevice), `ref-cardman` (USBDevice), `phone-s20` (USBDevice).

## 7. `bolty` Binaries

- No pre-built `bolty-cli` or `bolty-verify` binaries found on `PATH`, `/root/.cargo-target`, or `/root/src/bolty-rs/target` at discovery time.
