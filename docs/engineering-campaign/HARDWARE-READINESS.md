# HARDWARE-READINESS — what the repository contains, what was verified, how to run a laboratory session

Status at the end of the campaign: **simulator-verified, hardware-test-ready in the sense that the same scenarios run
first against a virtual reader**. No physical card was read, written, provisioned or wiped in this campaign, no reader
was opened, and no card is authorized for the write tiers. Nothing in this document is a hardware result.

## What a clean checkout contains

| Piece | Where | How it is known to work |
|---|---|---|
| Hardware discovery (H0) | `tools/hw/discover.sh`: read-only enumeration of readers, drivers, `pcscd` instances and labgrid places; no card command | verified by run on the bench host: `evidence/F/H0-INVENTORY.md` |
| Virtual reader rig | `tools/vpcsc/`: a virtual NTAG 424 served to a real `pcscd` through vsmartcard's `vpcd` driver, with `setup-venv.sh`, `up.sh`, `down.sh`, `roundtrip.py` | verified by run: 15 phases including nine error models against a local Worker; the system `pcscd` and its USB readers are never touched |
| Reader bridge | `scripts/pcscd-bridge.py`: the HTTP API the browser's USB provider calls | verified by run against the virtual card only; not against a physical reader in this campaign |
| Browser providers | `tests/e2e/providers/`: `virtual` (default) drives the `/virtual` page, `usb` the physical reader | virtual verified by run (the browser tier of every gate); `usb` not exercised |
| Hardware specs | `tests/e2e/hardware-financial.spec.ts`, `hardware-lifecycle.spec.ts`: skipped with a stated reason unless `TEST_PROVIDER=usb` | verified by reading; the skips are counted in every gate |
| Manual CI lane | `.github/workflows/ci-hardware.yml`: dispatch only; write tiers refuse without the exact string `YES` | verified by reading and by executing the guardrail step locally; never run on GitHub |
| Procedure for a physical reader | `docs/HARDWARE-TESTING.md` (prerequisites, bridge API, card management, the virtual rig's quick start) | verified by reading |

## What the virtual rig proves, and what it does not

It proves that NDEF reading works through the real reader stack: the bridge, a real `pcscd`, the `vpcd` driver and the
Worker, for a fresh SUN on every read and for nine failure modes (card removed mid-read, reader disconnected, malformed
capability container, truncated NDEF, unexpected status word, several readers, stale handle, timeout, `pcscd` restart).

It does not prove anything about card authentication, key change, personalization, secure messaging or a physical
card's counter behaviour. The emulator answers SELECT and READ BINARY only. Details: `SIMULATOR-FIDELITY.md`, level 3.

**Not verified anywhere in this campaign:** what a physical card's counter does after reprovisioning. The claims
design gives a card written with new keys a fresh counter mark for its key version (see
`evidence/C/CLAIMS-LIFECYCLE.md`). A card reprovisioned with the SAME keys and a restarted counter is, by the rule,
refused as a replay until its counter passes the old mark. Neither behaviour has been observed on hardware; the first
H3 session should measure it before anyone relies on it.

## Tiers and the authorization each needs

| Tier | Name | What it does | Authorization | Status |
|---|---|---|---|---|
| H0 | Hardware discovery | enumerate readers, drivers, `pcscd` instances, labgrid places | none (read-only) | available |
| H0 to H3 lane in CI | — | the same steps on a self-hosted runner labelled `nfc-hardware-lab` | a `hardware-lab` environment with a required reviewer | **the approval is not in force until an administrator creates it** (GitHub creates a referenced environment with no protection rules) |
| H1 | Read-only acceptance | read NDEF of a designated test card; verify reader communication and card identification | the owner names the card | prepared, not executed |
| H2 | Controlled transaction acceptance | synthetic balances and test-only payment scenarios on authorized lab cards | the owner authorizes that card | prepared, not executed |
| H3 | Destructive lifecycle acceptance | provision, rotate keys, wipe, reprovision designated expendable cards | the owner authorizes that card as expendable | prepared, not executed |

## Laboratory procedure

1. **Check out a known-good commit** (`docs/engineering-campaign/tasks.json`, field `known_good`), then
   `pnpm install --frozen-lockfile`, then run the whole integration gate once and keep its logs (commands in
   `FINAL-REPORT.md`, section 17).
2. **Run the virtual reader first**, so the scenarios are known to pass before any hardware is touched:
   `bash tools/vpcsc/setup-venv.sh && bash tools/vpcsc/up.sh`, then
   `.wrangler/vpcsc-venv/bin/python3 tools/vpcsc/roundtrip.py --worker-port 8896 --vpcd-port 35990` against a local
   Worker, then `bash tools/vpcsc/down.sh`.
3. **Enumerate the hardware**: `bash tools/hw/discover.sh`. Compare the result with `evidence/F/H0-INVENTORY.md`;
   readers move between bench hosts.
4. **Acquire the reader through labgrid** and select it by identity (USB serial or physical port), never by
   enumeration order. Never share a reader between two sessions.
5. **Run H1** (`TEST_PROVIDER=usb`) on a card the owner named. A test that needs a manual card presentation prints
   instructions and has an explicit timeout; it never waits forever and never assumes a card is present.
6. **Record every run**: commit, provider, reader identity (no phone serials), scenario, seed, pass, fail and skip
   with reasons, logs. A simulated result is never reported as a physical result.
7. **Clean up**: release labgrid resources, stop lane-private `pcscd` instances, remove virtual cards.

## What is still missing before a laboratory session

- **Owner:** designate the test cards for H1, H2 and H3, and authorize each one in writing (H3 cards as expendable).
- **Administrator:** create the `hardware-lab` GitHub environment with a required reviewer before any runner gets the
  label `nfc-hardware-lab`.
- **Owner:** an up-to-date list of which reference reader is on which bench host (the ACS ACR1252 moved to a second
  host on 2026-10-25; the HID CardMan is contact-only and can never read a contactless card).
- **Not built:** the Rust reference tool's leg (`bolty-rs`) is not part of the in-repository rig; the source clone was
  present on the host, its binaries were not verified in this campaign.
- **Known debt:** the bridge and the USB provider were exercised against the virtual card only.
