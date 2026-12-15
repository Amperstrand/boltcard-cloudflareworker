# `bolty-rs` interoperability (software-only PC/SC)

How [`bolty-rs`](https://github.com/Amperstrand/bolty-rs) (`bolty-cli`, verified at commit `476ac34`)
interoperates with this Worker over a software-only virtual NTAG 424 DNA card (`tools/vpcsc/`),
without touching a physical reader or physical card.

## Role and boundaries

- `bolty-rs` is an external native Rust CLI and card-programming/diagnostic peer. This Worker runs on
  Cloudflare Workers (`workerd`) and does **not** import `bolty-rs` at runtime (see
  [`D-037`](engineering-campaign/DECISIONS.md)).
- The integration boundary is the Bolt Card protocol:
  1. Deterministic key derivation (`K0`–`K4` from `issuer_key`, `uid`, and `version`) — `bolty-cli derive-keys`
     matches this Worker's [`keygenerator.ts`](../keygenerator.ts) (`@ntag424/crypto`) and independent
     OpenSSL AES-CMAC / Node AES-ECB checks bit-for-bit across versions `1..255`.
     - One boundary difference: `bolty-cli` rejects `--version 256`, whereas the Worker's key library
       accepts version numbers above 255.
     - `K1` is identical for every card under one issuer key; `card_id` carries no version.
  2. Standard NTAG 424 DNA EV2 APDU provisioning (`burn`, `wipe`, `inspect`) and SUN/SDM tap URL
     generation (`url` → `GET /?p=<32-hex>&c=<16-hex>`).

## Running software-only interoperability

Start a lane-private virtual PC/SC reader (`tools/vpcsc/up.sh`) and a local Worker
(`DEV_ENV=<name> npm run dev`, see [`LOCAL-DEVELOPMENT.md`](LOCAL-DEVELOPMENT.md)):

```bash
DEV_ENV=interop npm run dev
VPCSC_UNIT=pcscd-lane-interop \
  PCSCLITE_CSOCK_NAME=/run/pcscd-lane-interop.comm \
  VPCSC_PORT=35993 \
  VPCSC_URL_BASE=http://127.0.0.1:<port> \
  bash tools/vpcsc/up.sh
```

Invoke `bolty-cli` with reader pinning, bench-lock bypass, and an isolated `/tmp` so its hardcoded
`/tmp/bolty-audit.log` cannot collide with host or device-bench runs:

```bash
bwrap --bind / / --dev /dev --proc /proc --bind "$PRIVATE_TMP" /tmp --die-with-parent \
  --setenv PCSCLITE_CSOCK_NAME /run/pcscd-lane-interop.comm \
  --setenv BOLTY_SKIP_BENCH_LOCK 1 \
  --setenv BOLTY_READER "Virtual PICC" \
  --setenv BOLTY_APDU_LOG /apdu.log \
  bolty-cli <subcommand> ...
```

Tear both down when finished (`tools/vpcsc/down.sh` with the same `VPCSC_*` env vars, then
`DEV_ENV=interop npm run dev:stop`).

### Operational prerequisites for `bolty-cli`

- **`BOLTY_READER="Virtual PICC"`**: reader auto-selection can pick an empty host smartcard/eSIM slot.
- **`BOLTY_SKIP_BENCH_LOCK=1`**: prevents acquiring the host device-bench lock when targeting a virtual reader.
- **Private `/tmp` via `bwrap`**: `bolty-cli` compiles `/tmp/bolty-audit.log` as its audit log path.
- **Dummy keys only**: use the development issuer key `00000000000000000000000000000001` or bundled
  fixture keys (see [`AGENTS.md`](../AGENTS.md) experimental policy).

## Verified end-to-end lifecycle (`bolty-rs@476ac34` vs Worker `2cbb773`)

Tested with virtual card UID `04A39493CC8680` and dev issuer key `00000000000000000000000000000001`:

| Step | Action | Observed result |
|---|---|---|
| Key derivation | `bolty-cli derive-keys --uid 04A39493CC8680 --issuer-key 0000...0001 --verbose` | Exit 0; `K0`–`K4` match Worker derivation bit-for-bit |
| Card inspection | `bolty-cli readers`, `uid`, `inspect` | Exit 0; reads SDM settings and live NDEF URI |
| Burn v1 + tap | `bolty-cli burn` v1, then `bolty-cli url` → `GET /?p=...&c=...` on local Worker | Exit 0; Worker returns **HTTP 200** `withdrawRequest` with embedded VC-JWT |
| Wipe + tap | `bolty-cli wipe`, then `bolty-cli url` | Exit 0; NDEF length zeroed, SDM disabled, `url` reports no valid URI record (no tap URL emitted) |
| Re-burn v1 + tap | `bolty-cli burn` v1 on wiped card → `GET` on Worker | Exit 0; counter resets to `#1`; Worker returns **HTTP 200** (`REPLAY_ENFORCE` default OFF) |
| Out-of-band v2 bump | `bolty-cli wipe` v1 → `burn --version 2` → `GET` on Worker | Burn exits 0; Worker returns **HTTP 403** (`CMAC validation failed`) — see finding below |
| Same-version re-burn | `bolty-cli burn --version 2` on a card already at v2 | Exit 0 (`Authenticated with provided K0 (re-burn)`) |
| Return to v1 + tap | `bolty-cli wipe --version 2` → `burn` v1 → `GET` on Worker | Exit 0; identical counter-1 CMAC (`46719241C897CEAB`); Worker returns **HTTP 200** |

## Findings and interoperability gaps

1. **Out-of-band key-version bumps are refused once a card is known to the Worker.**
   When a card already has a persisted Durable Object row at key version 1, wiping and re-burning it
   to version 2 with `bolty-cli` alone causes the Worker to validate against the persisted v1 `K2` and
   refuse the tap with `403 CMAC validation failed`. Version rotation on a known card must go through
   the Worker's lifecycle (`deliverKeys` / `/experimental/activate` or pull-payment key fetch) so the DO
   enters `keys_delivered` for the new version.
2. **Changing key versions with `bolty-cli` requires wipe then burn.**
   `bolty-cli burn --version N` only attempts authentication with factory `K0` and the target version's
   `K0`; running `--version 2` directly on a version-1 card fails with
   `authentication failed with both factory and provided K0`. Wipe at the current version first, then
   burn at the target version.
3. **CLI automation quirks (`476ac34`).**
   - Only 7 of 20 subcommands honour `--json` (`readers`, `uid`, `url`, and `inspect` emit plain text).
   - `bolty-cli url` prints a `Connected to reader:` line (and APDU lines when `BOLTY_APDU_LOG` is active)
     before the URL; callers must extract the `^https?://` line.
   - `try-key` exits `0` even on authentication failure.
   - `picc` and `diagnose` assume key version 1.
   - `wipe` has no `--force` flag; top-level `--version` is not supported.
4. **Local Worker callback host.**
   Start the Worker with `npm run dev`, or pass `--host 127.0.0.1:<port>` when starting `wrangler dev`
   by hand. Step 1 then returns a `callback` URL on `127.0.0.1`. A `wrangler dev` started without
   `--host` takes the host of `request.url` from the first route in `wrangler.toml`, the production
   route, and step 1 returns a callback naming `http://boltcardpoc.psbt.me/...` (issue `#157`).

## What software-only testing proves and cannot prove

- **Proves**: AES-CMAC / AES-ECB key derivation parity, EV2 authentication, key-slot updates (`K0`–`K4`),
  SDM/SUN file configuration, NDEF URI encoding, and Worker tap verification (`GET /?p=&c=`) end-to-end
  against real `workerd` + SQLite Durable Objects.
- **Cannot prove**: physical RF field stability and timing, Android Web NFC foreground reader hold
  (see [`nfc-reader-hold.md`](nfc-reader-hold.md)), or real-card key recovery. Those remain on the
  hardware bench (see [`HARDWARE-TESTING.md`](HARDWARE-TESTING.md) and
  [`engineering-campaign/SIMULATOR-FIDELITY.md`](engineering-campaign/SIMULATOR-FIDELITY.md)).
