# HARDWARE-READINESS — inventory, test tiers, laboratory procedure

Status: DRAFT written from a read-only H0 enumeration. Rows marked "not verified" still need the
`tools/hw/discover.sh` output (lane F1) before anyone relies on them. **No physical card was written,
provisioned, wiped or read with commands in this campaign, and no card is authorized for H2/H3.**

## H0 — read-only inventory (enumerated on the campaign host)

| Item | Observed | Source | Note |
|---|---|---|---|
| Host role | bench host; local labgrid coordinator and exporter `ai-legion-nfc` are running | `pgrep labgrid`, `/etc/labgrid/MANAGED_BY` | exporter config is managed by another project (source of truth in that repo); read-only for this campaign |
| Labgrid places declared | `stm32-ccid`, `nucula-c3`, `m5stick`, `ref-cardman`, `ref-acr1252` | `MANAGED_BY` | |
| ACS ACR1252 reference reader | **not on this host's USB bus** | `lsusb`; exporter comment | moved to a second bench host on 2026-10-25, exported there as place `ref-acr1252-small` |
| HID Omnikey CardMan 3121 | **not enumerated** | `lsusb` | match rule exists (`ref-cardman`, physical port); contact-only reader per the rig runbook — it can never read a contactless card |
| Gemalto GemPC Twin | enumerated | `lsusb` | smartcard reader; contactless capability not verified in this campaign |
| Android phone | one device attached and authorized | `adb devices` | identity and model not verified here; the `phone-s20` place is declared in labgrid |
| NTAG424 DNA cards | none known to be on an authorized reader | — | never assume a disposable card is present |
| System pcscd | active (socket-activated) | `systemctl` | owns the real USB readers; must not be restarted by campaign work |
| Lane-private pcscd | template `pcscd-lane@<name>` exists; one instance in use by another lane | `systemctl cat` | the house pattern for isolated virtual readers (serial/vpcd only, USB readers filtered out) |
| vsmartcard vpcd driver | present | `/usr/lib/pcsc/drivers/serial/libifdvpcd.so` | |
| Python bridge dependencies (`pyscard`, `ndeflib`) | **not installed** in any system Python | import test | `scripts/pcscd-bridge.py` needs them; lane F1 adds a pinned virtual environment |
| Rust reference tooling (`bolty-rs`) | source clone present | `/root/src/bolty-rs` | binaries not verified |

## Test tiers

| Tier | Name | What it does | Authorization needed | Status |
|---|---|---|---|---|
| H0 | Hardware discovery | enumerate readers, drivers, pcscd instances, labgrid places; no card commands | none (read-only) | available; script arrives with lane F1 |
| H1 | Read-only acceptance | read NDEF of an explicitly designated test card; verify reader communication and card identification | owner names the card | prepared, not executed |
| H2 | Controlled transaction acceptance | synthetic balances and test-only payment scenarios against authorized lab cards | owner authorizes the specific card | prepared, not executed |
| H3 | Destructive lifecycle acceptance | provision, rotate keys, wipe, reprovision designated expendable cards | owner authorizes the specific card as expendable | prepared, not executed |

## Rules for laboratory sessions

1. Acquire the reader through labgrid; never share a reader between two sessions.
2. Select readers by identity (USB serial or physical port), never by enumeration order.
3. A test that needs a manual card presentation prints clear instructions and has an explicit timeout;
   it never waits forever and never assumes a card is present.
4. Writes to a card (H2/H3) require that the card's UID or label is named in the authorization.
5. Every run records: commit, provider, reader identity (no serials of phones), scenario, seed,
   pass/fail/skip with reasons, logs. Simulated results are never reported as physical results.
6. Clean up: release labgrid resources, stop lane-private pcscd instances, remove virtual cards.

## What is missing before a laboratory session

- The virtual PC/SC stack inside the repository (lane F1) so the same scenarios run before hardware.
- An up-to-date list of which reference readers are physically where (ACR1252 on the second host).
- Designated test cards for H1/H2/H3 and the owner's authorization for each.
- A pinned Python environment for the bridge.
