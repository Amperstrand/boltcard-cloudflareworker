# Real Bench Card Keys & ACR1252 Capture Runbook (K1)

Additive hand-off companion to `tests/hil/README.md` (kept in a separate file to avoid
overlapping the H2/H2b harness files).

## Premise Check: ISO-DEP (NTAG 424 DNA), Not Type 2

The earlier hand probes sent NFC Forum Type-2 commands (`FF 00 00 00 ... D4 42 30/3A`
and `FF B0 00 <page> <count>`) against a card answering ATR `3B 81 80 01 80 80`.

- **Known from code & repo history**:
  - ATR `3B 81 80 01 80 80` (T=1, one historical byte `0x80`) is the ISO 14443-4 Type A
    signature recorded for the bench NTAG 424 DNA card (`04C4..80`) in
    `docs/troublesome-cards.md`, `bolty-rs` (`golden_acr1252.json`), and
    `ccid-firmware-rs` (`fixture_selfcheck.py`).
  - That card answers ISO-DEP `SELECT NDEF AID` (`D2760000850101`), `SELECT E104`,
    `READ BINARY` (`00 B0 ...`), and NTAG 424 `GetVersion` (`90 60 00 00 00`).
  - The boltcard.org "default burn" key derivation uses the public development issuer key
    `00000000000000000000000000000001` (version 1) with AES-CMAC domain-separation tags
    `2d003f75..2d003f7b` (`keygenerator.ts`, `@ntag424/crypto`, `bolty-rs`
    `crates/bolty-core/src/derivation.rs:117-144`, `DECISIONS.md` D-035).
    `K1 = CMAC(issuer, 2d003f77)` is issuer-wide (`55da174c9608993dc27bb3f30a4a7314`
    for the public default issuer) and independent of UID or version.
  - A factory-blank NTAG 424 DNA uses all-zero `K0..K4` (`0000...0000`).
  - `ccid-firmware-rs` (`host-tools/boltwipe.py`) does not derive keys; it expects keys
    passed explicitly via `--keys`.
- **Likely (not settled without one hardware capture)**:
  - The card currently on `ref-acr1252-small` is expected to be the documented NTAG 424
    DNA card (`04C4..80`), in either default-burn state (public issuer `...01`, v1) or
    factory-blank all-zero state depending on the last HIL burn/wipe cycle.
  - Secondary ACS ACR1252 documentation suggests `FF 00 48 00 00` (firmware),
    `FF 00 50 00 00` (PICC parameter), and `FF B0 00 <page> <4|16>` (Type-2 page read);
    because the vendor PDF was unavailable offline, `acr_capture.py` marks those forms
    `secondary_docs_likely` and records the reader's raw answer for every form in one run.

## Safety Rules

- **Read-only only**: `tests/hil/acr_capture.py` passes every APDU through
  `guard_read_only()` before `transmit()`. Authentication (`90 71`/`90 AE`/`90 AD`),
  key/config/memory writes (`90 C4`/`90 5F`/`90 5C`/`90 8D`/`00 D6`/`FF D6`), reader
  config writes (`FF 00 51`/`E0 00`), and transparent sessions (`FF C2`) are refused.
  Never guess authentication keys against real silicon — failed NTAG 424 auth feeds the
  chip lockout counter.
- **Zero key / bearer leaks**: Derived keys, full real UIDs, and live `p`/`c` bearer
  credentials must never enter git, PR text, stdout, or shared logs. Both tools enforce
  atomic `O_CREAT | O_EXCL` creation with mode `0600` and refuse paths inside any git
  working tree.
- **Loopback only**: Verify taps only against an isolated local Worker (`127.0.0.1`,
  pool ports `8890-8898`). Never hit public boltcard hosts from bench tests.

## Exact Hardware Steps (One Run)

Run by hand from the coordinator host (never from CI or a scheduled job).

### 1. Capture raw ACR1252 answers (read-only, coordinated)

Ship the standalone script over SSH to the bench host (or run it directly on the host
that owns `ref-acr1252-small`):

```bash
# Acquire bench flock + labgrid place, capture ISO-DEP + Type-2 + ACS direct answers,
# write masked summary to /tmp/k1-capture-public.json and full UID/p/c to 0600 file.
ssh root@ai-legion-small python3 - \
  --acquire-place \
  --place ref-acr1252-small \
  --out /tmp/k1-capture-public.json \
  --identifiers-out /tmp/k1-capture-ids-PROTECTED.json \
  < tests/hil/acr_capture.py
```

Inspect `/tmp/k1-capture-public.json` (safe to share; UID is masked and bearer bytes
are redacted):

- `atr_hint`: confirms ISO 14443-4 (`iso14443_4_type_a_likely_ntag424`) vs Type 2.
- `ntag424_hw_version_hex`: `040402...` proves NTAG 424 DNA silicon without reading UID
  into the public file (frame 3 is automatically redacted).
- `summary.ndef_source` and `summary.ndef`: confirms whether ISO-DEP or Type-2 returned
  the NDEF URI and whether `p` (32 hex) and `c` (16 hex) are present.

### 2. Derive default keys to a protected `0600` file

Read the full 14-hex UID from `/tmp/k1-capture-ids-PROTECTED.json` locally (never paste
it into logs or git) and derive default keys into a new `0600` file outside the repo:

```bash
UID_HEX="$(python3 -c 'import json; print(json.load(open("/tmp/k1-capture-ids-PROTECTED.json"))["uid"])')"
python3 -m tests.hil.card_keys derive \
  --uid "$UID_HEX" \
  --version 1 \
  --out /tmp/k1-default-keys-PROTECTED.json
```

Only redacted metadata (`masked_uid`, `mode: "0600"`, `issuer_fingerprint`) is printed
to stdout.

### 3. Settle key state offline (zero card authentication)

Verify the captured `(p, c)` offline against the derived keys, the public default issuer
(versions `1,0,2`), and the all-zero factory-blank key set:

```bash
python3 -m tests.hil.card_keys verify \
  --identifiers-file /tmp/k1-capture-ids-PROTECTED.json \
  --keys-file /tmp/k1-default-keys-PROTECTED.json \
  --versions 1,0,2
```

Interpreting `verdict`:

- `"keys_file"` or `"default_burn"` (exit 0): card is programmed with the public default
  issuer (`0000...0001`) at the reported `version` and `counter`. Ready for local Worker
  verification in Step 4.
- `"factory_blank"` (exit 0): card uses all-zero keys (not default-burned).
- `"no_match"` (exit 2): card uses a non-default issuer key or non-empty MAC input window;
  do **not** brute-force authenticate against the chip.

### 4. Verify against the local loopback Worker

Start an isolated ephemeral Worker on loopback (ports `8890-8898`, default dev issuer
`0000...0001` because `ISSUER_KEY` is unset and `WORKER_ENV != "production"`):

```bash
DEV_ENV=k1 DEV_PERSIST=ephemeral DEV_PORTS=8890-8898 node scripts/dev/worker.mjs start
```

- **LNURL-withdraw (`GET http://127.0.0.1:<port>/?p=<P>&c=<C>`)**:
  - **No pre-enrollment required** for a default-burned card. On first tap,
    `handleLnurlw()` sees no DO config row (`new`/`legacy`), calls
    `discoverUnknownCard()` / deterministic fallback (`getDeterministicKeys(uid, env, 1)`
    with issuer `0000...0001`), validates `c`, and returns HTTP `200` `withdrawRequest`
    JSON with `k1 === c` (default `K1_FRESH` off) and `maxWithdrawable: 1000000`
    (`WITHDRAW_MAX_MSAT_FAKWALLET`; DO balance is checked on callback debit or via
    `POST /api/balance-check`).
  - If the card's NDEF URL points at a different host than the local Worker, extract
    `p` and `c` from the tap and send them to `http://127.0.0.1:<port>/?p=<P>&c=<C>`
    with `Accept: application/json`.
- **Optional balance / POS testing**:
  - Authenticate as operator (`POST /operator/login` with dev PIN `1234`, carry cookie +
    `X-CSRF-Token`) and credit via `POST /operator/topup/apply` with `{ p, c, amount }`,
    then confirm the updated DO balance via `POST /api/balance-check` with `{ p, c }`.
- **Identity endpoint (`GET /api/verify-identity?p=<P>&c=<C>`)**:
  - **Requires explicit KV enrollment** (deterministic fallback cards are rejected unless
    the card has an explicit KV entry or `IDENTITY_DEMO_FALLBACK=1` is set in dev).
- Always stop the ephemeral Worker afterwards:
  `DEV_ENV=k1 node scripts/dev/worker.mjs stop`.

### 5. Fake & Vector Self-Tests (No Hardware, No Network)

```bash
PYTHONDONTWRITEBYTECODE=1 python3 -m pytest tests/hil/test_card_keys.py tests/hil/test_acr_capture.py -v
PYTHONDONTWRITEBYTECODE=1 python3 tests/hil/defect_injection_k1.py
```
