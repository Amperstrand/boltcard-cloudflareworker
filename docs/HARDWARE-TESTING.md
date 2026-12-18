# Hardware E2E Testing

End-to-end testing with physical NTAG424 cards via USB reader.

## Architecture

```
Playwright (Chromium)           pcscd bridge              Worker
      |                              |                       |
  test.spec.ts                   :4321                    :443/:8787
      |                              |                       |
      |--- provider.tap() --------->|                       |
      |                              |--- PC/SC read ------->|
      |                              |<-- NDEF (p,c) --------|
      |<-- {p, c} ------------------|                       |
      |                              |                       |
      |--- fetch(/topup, {p,c}) --------------------------->|
      |<-- {balance, ok} ------------------------------------|
```

Playwright drives the browser. The USB provider reads the physical card through the pcscd bridge for each `tap()` call. The browser sends `fetch()` requests to the worker with the fresh card params. All cookies (session, CSRF) are handled by the browser context.

## Prerequisites

### Hardware

| Item | Example | Notes |
|------|---------|-------|
| USB NFC Reader | ACS ACR1252 Dual Reader | PC/SC compatible, ISO 14443-4 |
| NTAG424 DNA card | Any boltcard programmed for the worker | Must have SDM enabled |
| USB connection | — | Reader appears as two PC/SC devices (SAM + PICC) |

### Software

```bash
# Python bridge dependencies
pip3 install pyscard ndeflib pycryptodome requests

# Node.js test dependencies (already in package.json)
npm install  # installs @playwright/test
```

### Card State

The card must be:
- Programmed with the worker URL (e.g., `https://boltcardpoc.psbt.me/?p=***&c=***`)
- SDM enabled (encrypted PICC data + CMAC mirroring)
- Keys matching the worker's ISSUER_KEY
- State: `active` or `discovered` on the worker

## Running Tests

### 1. Start the pcscd bridge

```bash
python3 scripts/pcscd-bridge.py --port 4321
```

Verify: `curl http://localhost:4321/status` should return `{"bridge": "ok", ...}`.

### 2. Place card on reader

The card stays on the reader for the entire test run. Each `tap()` reads fresh SDM params (counter auto-increments). No need to remove and re-place the card between taps.

### 3. Run Playwright tests

```bash
# All hardware tests
TEST_PROVIDER=usb npx playwright test tests/e2e/hardware-financial.spec.ts

# Headed mode (see browser)
TEST_PROVIDER=usb HEADED=1 npx playwright test tests/e2e/hardware-financial.spec.ts

# Single test
TEST_PROVIDER=usb npx playwright test -g "top-up increases balance"

# Against local dev server
TEST_PROVIDER=usb PLAYWRIGHT_BASE_URL=http://127.0.0.1:8787 npx playwright test
```

### Quick smoke test (no Playwright)

```bash
# Ensure bridge is running, then:
python3 scripts/financial-flow-test.py --topup 1000 --charge 500 --refund 250
```

## Test Inventory

### `tests/e2e/hardware-financial.spec.ts`

| Test | Operations | Balance Taps | Verifies |
|------|-----------|--------------|----------|
| top-up increases balance | topUp(1000) | 3 | Balance += 1000 |
| POS charge decreases balance | topUp(2000) + charge(500) | 4 | Balance += 1500 |
| overdraft returns 402 | charge(999999999) | 2 | HTTP 402, balance unchanged |
| refund credits after charge | topUp + charge + refund | 5 | Balance delta correct |
| void restores after charge | topUp + charge + void | 5 | Balance = post-topup |
| multiple sequential charges | topUp + 3x charge | 6 | Running balance tracks |
| card info returns valid state | tap + GET /card/info | 1 | State, balance, history |

**Total**: 7 tests, ~25 card taps, ~90 seconds

### Key Design Decisions

**Balance-delta assertions**: Hardware tests check `balance === initialBalance + expectedDelta`, not absolute values. The card accumulates state across test runs — initial balance varies.

**Auto-skip for virtual provider**: All hardware tests use `test.skip(provider.name !== "usb")`. They are silently skipped when running with the virtual provider (default).

**Self-contained beforeEach**: Each test records its own `initialBalance` via a fresh tap. No shared state between tests.

## Card Management

### Checking card state

```bash
# Via bridge
curl http://localhost:4321/inspect

# Via worker
curl http://localhost:4321/tap  # Get fresh params
# Then use those params with the worker
```

### Wiping a card

```bash
# Via bridge (requires current keys)
curl -X POST http://localhost:4321/wipe \
  -H "Content-Type: application/json" \
  -d '{"keys": ["K0_HEX", "K1_HEX", "K2_HEX", "K3_HEX", "K4_HEX"]}'
```

### Programming a card

```bash
# Via bridge (factory key required for new cards)
curl -X POST http://localhost:4321/burn \
  -H "Content-Type: application/json" \
  -d '{
    "urlTemplate": "https://boltcardpoc.psbt.me/?p=********************************&c=****************",
    "keys": ["K0", "K1", "K2", "K3", "K4"],
    "keyVersion": 1,
    "currentKey": "00000000000000000000000000000000"
  }'
```

## Troubleshooting

| Problem | Cause | Fix |
|---------|-------|-----|
| "No smart card inserted" | Card not on PICC slot | Place card on reader, check `/status` shows 2 readers |
| "CMAC validation failed" | Counter desync or wrong keys | Wait 2s, tap again (counter auto-increments) |
| "CSRF validation failed" | Session expired | Tests auto-login in `beforeEach`; for manual scripts, re-login |
| Bridge returns 500 | pyscard can't connect | Restart bridge, check reader USB connection |
| `op_csrf: NOT SET` | Didn't visit operator page after login | GET `/operator/pos` before making API calls |
| Test timeout at `provider.tap()` | Card removed or bridge down | Verify bridge running + card on reader |
| Balance doesn't match | Previous test left partial state | Tests use delta checks; verify `initialBalance` was recorded |

## CI Strategy

Physical hardware tests (`TEST_PROVIDER=usb`) **never run in `.github/workflows/ci.yml`** — they require a physical reader and card (hardware specs are skipped in CI and run only on a local machine with `TEST_PROVIDER=usb`; the manual `ci-hardware.yml` workflow runs the H0 discovery script only, its H1 to H3 tiers are fail-closed placeholders, and its runner label is not provisioned yet). On pull requests and pushes to `main`, `.github/workflows/ci.yml` runs:

1. **Vitest verification (`test` job)**: `typecheck`, `lint`, conformance vectors (`tests/ntag424Vectors.test.ts`), unit tests (mocked DO), DO integration tests (`npm run test:do`, real SQLite), Worker integration tests (`npm run test:integration`, full pipeline via Miniflare), and result checks (`scripts/ci/check-test-results.mjs`)
2. **Local browser E2E (`e2e-local` job)**: Playwright Chromium suite (`npm run test:e2e:local`, `virtual` provider) against an isolated local Worker, verified by `scripts/ci/check-test-results.mjs`
3. **Staging deploy (`deploy-staging`, `push` to `main` only, `needs: [test, e2e-local]`)**: deploys staging and checks `/status` revision read-back (`scripts/ci/check-deploy-version.sh`)
4. **Production deploy (`deploy-production`, `push` to `main` only, `needs: deploy-staging`)**: re-runs `typecheck:src`, `lint`, unit/DO/integration tests, deploys production, checks `/status` revision read-back, and runs the post-deploy smoke test (`scripts/live-smoke-test.mjs`)

Virtual Playwright tests run automatically in CI (`e2e-local`) and gate deploys on `main`; **hardware (`usb`) Playwright tests, bridge scripts, and the `tests/hil` phone-as-reader harness remain manual/local**:

| When | What | Provider |
|------|------|----------|
| Every PR and `main` push (CI `e2e-local`) | Full local Playwright suite (`npm run test:e2e:local`) | `virtual` (default) |
| Local UI verification | `npm run test:e2e:local` (isolated local Worker) | `virtual` (default) |
| Card/firmware changes | Hardware test spec (`tests/e2e/hardware-financial.spec.ts`) | `usb` (manual/local) |
| New payment flow | `financial-flow-test.py` | `usb` via bridge (manual/local) |
| Periodic hardware validation | Hardware + virtual Playwright suite | `usb` (manual/local) |

## Phone-as-Reader Harness (`tests/hil/`)

`tests/hil/` is a Python 3.12 and pytest harness for the Web NFC test in which a phone is the
reader: Chrome on the bench phone holds the NFC reader, a card is presented, and one session
records three verdicts (`reader_hold`, `tap_to_origin`, `tag_leak`), each `pass`, `fail` or
`inconclusive`. It takes a bench lock and the labgrid places before it touches the phone,
confirms the device serial against the places, and releases everything in reverse order. It
starts a local Worker through `scripts/dev/worker.mjs` and never deploys.

Its fake suite needs no hardware and no network, and is the default:

```bash
PYTHONDONTWRITEBYTECODE=1 python3 -m pytest tests/hil/ -v
PYTHONDONTWRITEBYTECODE=1 python3 tests/hil/defect_injection.py
```

Hardware tests are skipped unless `--hil` is passed and run by hand only, from the coordinator
host (where `labgrid-client places` works; the defaults invoke `labgrid-client` locally, hold
the coordinator host's bench lock, and reach `adb` and the Worker on `--bench-host` over
`ssh`):

```bash
PYTHONDONTWRITEBYTECODE=1 python3 -m pytest tests/hil/test_phone_reader_hold.py -v -rs \
  --hil --card-source=operator --evidence-dir=/tmp/boltcard-hil-runs
```

Running a hardware session directly on the phone/small host with `--local-adb --local-site` is
not supported today: those switches exist for the fake suite (`labgrid-client` and the
cross-project bench lock live on the coordinator host, `--local-adb` zeroes the Chrome settle
and permission waits in `test_phone_reader_hold.py`, and `--card-source=relay` and
`--card-source=nucula` always connect over `ssh`).

With `--card-source=nucula` nobody presents a card by hand: the Nucula board presents the tag
over its serial console, which the harness opens once over `ssh` on `--bench-host` and keeps
for the whole run. `--card-message=bench` presents a bench address with a synthetic signature;
`--card-message=card` presents the stored message of the real card, which a read-only reader
(`tests/hil/card_source_acr.py`) reads from the card lying on the ACR1252 contactless field
over ISO-DEP, after an allow-list has checked every APDU. The reader never writes and never
authenticates.

```bash
PYTHONDONTWRITEBYTECODE=1 python3 -m pytest tests/hil/test_phone_reader_hold.py -v -rs \
  --hil --card-source=nucula --card-message=bench --evidence-dir=/tmp/boltcard-hil-runs
PYTHONDONTWRITEBYTECODE=1 python3 -m pytest tests/hil/test_phone_reader_hold.py -v -rs \
  --hil --card-source=nucula --card-message=card --evidence-dir=/tmp/boltcard-hil-runs
```

The fake suite runs the module's real remote programs against a fake pyserial board and a fake
pyscard stack, so the command sequences, the allow-list, the lifecycle and the redaction are
covered without hardware. The real console's behaviour and the real card's answer to the
stored-message read can only be proved on the bench; neither has been run there yet.

The harness has not yet run against real hardware. Verdict rules, options, what the fakes
prove, and what only a hardware run can prove are in [`tests/hil/README.md`](../tests/hil/README.md).

## pcscd Bridge API

| Method | Path | Purpose |
|--------|------|---------|
| GET | `/status` | Reader health check |
| GET | `/tap` | Read card, return `{p, c}` |
| GET | `/card-info` | Cached card info (UID, keys) |
| GET | `/inspect` | Full card inspection (UID, NDEF, SDM, keys) |
| POST | `/burn` | Program card (URL, SDM, keys) |
| POST | `/wipe` | Reset card to factory defaults |

Bridge source: `scripts/pcscd-bridge.py`

## Virtual PC/SC Reader (`tools/vpcsc/`)

For offline vertical testing (`card -> pcscd -> scripts/pcscd-bridge.py -> local Worker`) without physical NFC hardware, the repository includes a virtual NTAG 424 Type-4-Tag NDEF card served over `vsmartcard` `vpcd` (`libifdvpcd.so`) to a lane-private `pcscd` instance.

### Quick Start

```bash
# 1. Create the local venv under .wrangler/vpcsc-venv (pinned pyscard, ndeflib, pycryptodome)
bash tools/vpcsc/setup-venv.sh

# 2. Start the lane-private pcscd (transient systemd unit, nothing under /etc) + virtual card
bash tools/vpcsc/up.sh

# 3. Point clients at the lane-private socket
PCSCLITE_CSOCK_NAME=/run/pcscd-lane-bcw.comm .wrangler/vpcsc-venv/bin/python3 scripts/pcscd-bridge.py --port 4321

# 4. Stop only what up.sh started (system pcscd and other lanes are untouched)
bash tools/vpcsc/down.sh
```

`up.sh` and `down.sh` run as root, or as a user with passwordless sudo, which is how the nightly runs them on the hosted runner (`ci-extended.yml`, job `vpcsc-roundtrip`): the transient unit, its socket and the unit's state are then reached through `sudo -n`. `up.sh` stops there, before it starts the card process, when nothing listens on the vpcd port.

### Automated Round-Trip & Error Models

```bash
# Full vertical round-trip against a local Worker (port 8896) + all 9 error models
.wrangler/vpcsc-venv/bin/python3 tools/vpcsc/roundtrip.py --worker-port 8896 --vpcd-port 35990

# Via Vitest (explicitly skips with missing-capability reason if venv/pcscd/vpcd is absent)
npx vitest run --config tests/vpcsc/vitest.vpcsc.config.js
```

Selectable error models (`--error-model` or `VPCSC_ERROR_MODEL`):
`card_removed_mid_read`, `reader_disconnected`, `malformed_cc`, `truncated_ndef`, `unexpected_sw`, `multiple_readers`, `stale_handle`, `timeout`, `pcscd_restart`.

### NTAG 424 DNA Card Model (`tools/ntag424/`)

`tools/vpcsc/virtual_ntag424.py` is a thin `vpcd` transport over the TypeScript NTAG 424 DNA card model in `tools/ntag424/` (`vpcd-bridge.mjs`, which uses `node:module` `registerHooks` and requires **Node.js 22.15 or later**). The model implements ISO 7816-4 file selection/read/update, EV2 mutual authentication (`AuthenticateEV2First` / `AuthenticateEV2NonFirst`), secure messaging (`Plain`/`MAC`/`Full`), `ChangeKey`, `GetKeyVersion`, `GetFileSettings`/`ChangeFileSettings`, `ReadData`/`WriteData`, `SetConfiguration`, `GetCardUID`, `GetVersion`, `Read_Sig`, SDM/SUN mirroring (including `SDMENCFileData` and counter limits), per-key failed-authentication delay/lock counters, and JSON state persistence.

We chose one TypeScript model (using `@ntag424/crypto` v1.4.0 for CMAC/key derivation and `@noble/ciphers` for AES-ECB/CBC; EV2/SDM primitives are implemented in `tools/ntag424/` because `@ntag424/crypto` v1.4.0 does not export them) rather than a Java Card `.cap` applet: no public NTAG 424 applet exists, and a custom `.cap` file would add a heavier toolchain with no fidelity gain. See [`docs/VIRTUAL-NTAG424-MODEL.md`](./VIRTUAL-NTAG424-MODEL.md) for the full command table, data-sheet citations, MAC-window conventions, observed Worker behaviour for windowed-MAC cards, in-process test usage, and fidelity limits.
