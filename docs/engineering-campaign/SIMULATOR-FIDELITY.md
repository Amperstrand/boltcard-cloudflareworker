# SIMULATOR-FIDELITY — what each simulator level implements, what it does not, and how that is known

Written from verified state at `campaign/integration@a038470` (2026-12-11). "Verified by run" means a command was
executed and its output read; "verified by reading" means the code was read, not executed; "not verified" is exactly that.
Nothing here rests on an estimate.

## Level 1 — protocol-level card simulation (deterministic NTAG 424 tap data)

| Aspect | State | How it is known |
|---|---|---|
| SUN generation (`p` = AES-encrypted UID and counter, `c` = CMAC) from a UID, a counter and K1/K2 | implemented; shared production code (`@ntag424/crypto`) | verified by reading (`tests/testHelpers.ts`, `virtualTap`) |
| Independence of the oracle from the implementation under test | known-answer vectors (NXP AN12196 AES-CMAC, NTAG 424 SDM, the deterministic key derivation specification) and three outside BOLT 11 decoders | verified by run: `npm run vectors:check` 49 pass; conformance suite 328 pass + 1 skip (lane B2b) |
| Malformed and boundary input (odd or non-hex `c`, long input, wrong key version, issuer-key candidates) | implemented | verified by run (unit tier: `tests/crypto-fuzz.test.ts`, `tests/adversarial.test.ts`, `tests/keyLookup.test.ts`) |
| Multiple cards and issuers, key versions, counter progression | implemented in tests | verified by reading; exercised by the integration and ledger suites |
| Card provisioning, reprovisioning and lifecycle transitions | implemented against the real Durable Object | verified by run (`tests/integration/withdrawal-lifecycle.test.ts`, `activationForm.test.ts`, `claimOrder.test.ts`) |
| Physical timing, polling and field-loss behaviour of a real card | **not modelled** | — |

Synthetic cards are distinguishable from real ones only by their UIDs and keys being test constants; no label is written
into a tap. Every key the tests use is a constant committed in the repository; none is a production credential.

## Level 2 — browser NFC simulation

| Aspect | State | How it is known |
|---|---|---|
| A mock `NDEFReader` that fires `onreading` with a computed SUN | implemented in `static/js/virtual-card-sim.js` (`MockNDEFReader`, with abort-signal handling) | verified by reading |
| The tap is computed in the page by a second, independent AES-CMAC implementation (aes-js) | implemented | verified by reading; the page's arithmetic agrees with the Worker or the tap would be refused |
| The virtual card survives page reloads and browser restarts (stored in the browser) | implemented (`saveVC` / `loadVC`) | verified by reading |
| One provider interface for virtual and physical cards (`tests/e2e/providers/provider.ts`); the virtual provider drives the real `/virtual` page, the USB provider the physical reader | implemented | verified by reading |
| Playwright fixtures install the mock before each test and fire the reading event | implemented (`tests/e2e/support/nfc-test-fixtures.ts`) | verified by run: browser tier 129 pass / 0 fail / 15 skip / 0 flaky |
| Presentation of a tap separated from verification of its contents | yes: the page computes and navigates; the Worker verifies | verified by reading |
| Simulated NFC unavailability, cancelled scanning, duplicate read events, rapid sequential presentations, card switching, keyboard-wedge input | **not verified in this campaign** | unit D1 owns them; at this commit no test is known to assert them |
| Real Web NFC | **not exercised** (Chromium on this host has no NFC hardware; no other browser engine was run) | — |

## Level 3 — virtual PC/SC reader (`tools/vpcsc`)

| Aspect | State | How it is known |
|---|---|---|
| A Type 4 Tag NDEF application served to a real `pcscd` through vsmartcard's `vpcd` driver; a fresh SUN with an incrementing counter on every SELECT of the NDEF file | implemented in `tools/vpcsc/virtual_ntag424.py` | verified by run (unit F1, re-verified by the orchestrator: `sun.py` pass, `roundtrip.py` 15 of 15 phases) |
| Card insertion and removal, reader loss, a malformed capability container, truncated NDEF, an unexpected status word, a stale handle, a timeout, several readers at once, a `pcscd` restart | implemented as nine error models in `roundtrip.py` | verified by run (the same 15 phases) |
| A lane-private `pcscd` and a pinned Python environment; the system `pcscd` and its USB readers are never touched | implemented (`up.sh`, `down.sh`, `setup-venv.sh`) | verified by run (the system `pcscd` process ids were unchanged afterwards) |
| Authentication to the card (AUTH0/AUTH1), key change, personalization, secure messaging, the real PICC configuration | **not implemented** | verified by reading the emulator: it answers SELECT and READ BINARY only |
| Part of an automated tier | **no**: it needs the venv, `vpcd` and the lane `pcscd`; `tests/vpcsc` skips with a reason when they are absent | verified by reading |

**Therefore:** this simulator validates NDEF reading through the real reader stack. It does **not** validate secure key
changing or physical card programming, and no result from it may be reported as a hardware result.

## Level 4 — physical hardware provider

| Aspect | State | How it is known |
|---|---|---|
| The provider and the hardware specs exist from earlier work (`tests/e2e/providers/usb-provider.ts`, `hardware-*.spec.ts`, `scripts/pcscd-bridge.py`, `docs/HARDWARE-TESTING.md`) | present | verified by reading |
| Executed in this campaign | **no** — no reader was opened and no card was read, written or wiped | the campaign rule; see `HARDWARE-READINESS.md` |
| Capability-dependent skips reported explicitly | designed that way (`tests/vpcsc` and the hardware specs skip with a reason) | verified by reading; not observed on hardware |

## What the simulators together can and cannot confirm

- They confirm the Worker's logic against published cryptographic vectors, independent decoders, an independent
  reference ledger and the real Durable Object and reader stacks, on four layers.
- They cannot confirm anything about a physical card batch, a real Cashu mint, real Web NFC, or the deployed
  Cloudflare configuration. Each of those is listed as not exercised in `TEST-MATRIX.md`.
- A real Lightning node was used, opt-in and locally: `tests/regtest/` runs Core Lightning v26.06 in Docker on regtest
  (9 scenarios: rune refusals, an invalid, an expired and an over-capacity invoice, a repeated `pay` of a settled
  invoice, a paused node and the Worker's timeout). It measured how one node version answers; it is not part of the
  gate, and it says nothing about mainnet, about other node versions, or about `xpay`, which replaces `pay` after
  v27.03.
- A simulator that shares a helper with the code under it can agree while both are wrong. The conformance layer is
  built so that this cannot pass unnoticed for the cryptography (outside vectors and decoders); for the ledger, the
  reference model may mirror a rule a lane decided — it then detects a mismatch, not a wrong decision, and says so.
