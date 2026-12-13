# Lane K1 Findings — Real Bench Card Keys & ACR1252 Read Hand-Off

## Premise Conflict Finding (Type 2 vs ISO-DEP NTAG 424 DNA)

The K1 brief noted that the bench card (`04C4..80`) "answers as a Type 2 tag" with ATR
`3B 81 80 01 80 80` and that two hand-tried read commands (direct passthrough with a
reader-to-tag prefix, and a block read by page) were rejected by the ACR1252.

Cross-checking repository history and bench captures shows a premise conflict:

- **Known from repository & bench records**:
  - `docs/troublesome-cards.md` ("Card RESOLVED", dated 2026-08-25) identifies `04C4..80`
    as an **NTAG 424 DNA** (ISO 14443-4 Type 4 tag, NXP vendor `04`, type `04`,
    subtype `02`), wiped back to factory-default all-zero `K0..K4` on 2026-08-25.
  - ATR `3B 81 80 01 80 80` (T=1 protocol with one historical byte `0x80`) is an
    ISO 14443-4 Type A ATR, not a PC/SC storage-card Type-2 ATR
    (`3B 8F 80 01 80 4F 0C A0 00 00 03 06 03 00 03 ...`).
  - `bolty-rs` (`tools/hil/difftest/results/golden_acr1252.json`) and
    `ccid-firmware-rs` (`tests/hardware/nfc/fixture_selfcheck.py`) record ATR
    `3B 81 80 01 80 80` for this exact card family (`04C4..80`), with ISO-DEP
    `SELECT` (`00 A4 00 0C 02 E1 03`, `00 A4 00 0C 02 E1 04`) and `READ BINARY`
    (`00 B0 ...`) returning `90 00`.
  - The two hand-tried scripts (`evidence/device-bench/probe-card-ndef.py` sending
    `FF 00 00 00 <Lc> D4 42 30/3A ...` and `probe-card-ndef2.py` sending
    `FF B0 00 <page> <count>`) used NFC Forum Type-2 commands against an ISO-DEP card.
- **Likely (settled by one run of `tests/hil/acr_capture.py`)**:
  - The card currently sitting on `ref-acr1252-small` is that same NTAG 424 DNA card,
    which will answer `GetVersion` (`90 60 00 00 00` -> `04 04 02 ...`) and ISO-DEP
    NDEF `READ BINARY` (`00 B0 ...`) while rejecting Type-2 page reads.
  - Because `tests/hil/acr_capture.py` executes both ISO-DEP and Type-2 / ACS direct
    candidate forms under a strict read-only APDU allow-list, one hardware run settles
    the card protocol and captures raw reader answers for every form without any
    authentication attempt.

---

## Task 1 — Default Key Derivation Across Repositories & Opencode History

### Known from code (exact file and line)

| Repository | File & Line | Behavior |
|---|---|---|
| `boltcard-cloudflareworker` | `keygenerator.ts:10-29` | `getDeterministicKeys(uidHex, env, version = 1)` defaults `issuerKeyHex` to public dev issuer `00000000000000000000000000000001` when `env.ISSUER_KEY` is unset and `env.WORKER_ENV !== "production"` (throws in production). Delegates to `@ntag424/crypto` `deriveKeysFromHex()` and adds `id = CMAC(issuer, 2d003f7b \|\| uid)`. |
| `boltcard-cloudflareworker` | `getUidConfig.ts` (`getBoltCardK1`), `utils/keyLookup.ts` | Falls back to the deterministic K1 derived from `env.ISSUER_KEY` (or dev default `...01` outside production); `ENABLE_PERCARD_FALLBACK` is off by default. |
| `boltcard-cloudflareworker` | `handlers/fetchBoltCardKeys.ts`, `handlers/activateCardHandler.ts` (`FORM_KEY_VERSION = 1`), `handlers/lnurlwHandler.ts` (`discoverUnknownCard`) | Pull-payment key fetch, activation form, and unknown-card auto-discovery all derive keys through `getDeterministicKeys(uid, env, version)`. |
| `boltcard-cloudflareworker` | `scripts/build_keys.js` -> `utils/generatedKeyData.js`, `docs/engineering-campaign/DECISIONS.md:59` (D-035) | Public dummy/test keys are intentionally tracked in `keys/` and compiled into `utils/generatedKeyData.js`; `docs/PHYSICAL-CARD-TESTING.md:11,48` documents `00000000000000000000000000000001` as the development issuer key. |
| `boltcard-cloudflareworker` | `tools/vpcsc/sun.py:24-65` | Independent Python implementation of the same deterministic scheme using `struct.pack("<I", version)` (uint32 little-endian). |
| `bolty-rs` | `crates/bolty-core/src/derivation.rs:117-144`, `docs/key-derivation-decision.md` | Canonical boltcard.org deterministic derivation (NOT NXP AN10922): `CardKey = CMAC(issuer, 2d003f75 \|\| UID[7] \|\| u32_le(version))`, `K0 = CMAC(CardKey, 2d003f76)`, `K1 = CMAC(issuer, 2d003f77)` (issuer-wide), `K2 = CMAC(CardKey, 2d003f78)`, `K3 = CMAC(CardKey, 2d003f79)`, `K4 = CMAC(CardKey, 2d003f7a)`, `CardID = CMAC(issuer, 2d003f7b \|\| UID[7])`. |
| `bolty-rs` | `tools/hil/burn_cycle.py:29-30`, `apps/bolty-cli/FINDINGS.md:7` | HIL burn cycle uses `PUBLIC_ISSUER = 00000000000000000000000000000001` (v1) against the bench card (`04C4..80`). |
| `bolty-rs` | `crates/bolty-ntag/src/lib.rs:378` | Factory-blank NTAG 424 DNA cards use all-zero `K0..K4` (`00000000000000000000000000000000`). |
| `ccid-firmware-rs` | `host-tools/boltwipe.py`, `host-tools/README.md` | No key derivation logic: requires explicit `--keys` and states the driver never guesses keys. (GPL-2.0 tree: design inspected only, zero text copied.) |

Key mathematical property verified against `tests/conformance/ntag424-vectors/vectors.json`:

- For the public default issuer `00000000000000000000000000000001`, `K1` is
  `55da174c9608993dc27bb3f30a4a7314` for every UID and version.
- For an all-zero issuer `00000000000000000000000000000000`, `K1` is
  `dfea2649f9ce19d0556d0c04cef56fa2`.
- Therefore, an offline check of `(p, c)` read from NDEF proves whether a card holds
  default-burn keys, factory-blank all-zero keys, or something else **with zero
  authentication attempts against the chip** (no lockout-counter risk).

### Protected record & opencode history check (counts and paths only)

- `evidence/device-bench/card-keys-PROTECTED.txt` (201 lines): its top summary lists
  seven other card identifiers (none `04C4..80`), while 5 body record lines mention
  `04C4..80` — all referencing only the public default issuer literal
  `00000000000000000000000000000001` (from a 2026-10-31 session).
- Read-only scan of `/root/.local/share/opencode/opencode.db` (`mode=ro`, helper copy at
  `/tmp/opencode/opencode-card-keys.py`): 137 card-titled sessions total, 26 referencing
  `04C4..80` (notably a 2026-10-31 session with 45 matches mentioning `0000...0001`,
  all-zeros wipe, `3B81`, and ISO-DEP). No private/secret issuer key for `04C4..80` was
  present to recover, and no raw Type-2 rejection bytes were logged.

### Known vs likely summary for the bench card's keys

- **Known from code**: "default burn" means boltcard.org deterministic derivation from
  public dev issuer `00000000000000000000000000000001`, version `1`; factory-blank means
  all-zero `K0..K4`.
- **Likely (pending hardware capture)**: `04C4..80` holds either the public default-burn
  set (v1, from a `bolty-rs` HIL burn cycle) or all-zero factory keys (from a wipe).

---

## Task 2 — Making a Default-Burned Card Verifiable by the Local Loopback Worker

### What "default" corresponds to in the local Worker

- **Known from code**: When started locally via
  `DEV_ENV=k1 DEV_PERSIST=ephemeral DEV_PORTS=8890-8898 node scripts/dev/worker.mjs start`
  on `http://127.0.0.1:<port>`, `ISSUER_KEY` is unset and `WORKER_ENV` is not
  `"production"`. `getDeterministicKeys()` therefore uses the public development issuer
  `00000000000000000000000000000001` at version `1` — identical to `bolty-rs`'s default
  HIL burn issuer.

### Enrollment requirements by endpoint on `http://127.0.0.1:<port>`

| Flow | Request on loopback | Pre-enrollment needed? | Verified behavior |
|---|---|---|---|
| LNURL-withdraw step 1 | `GET /?p=<P>&c=<C>` (`Accept: application/json`) | **No** — first tap with public default issuer auto-discovers via `discoverUnknownCard()` / deterministic fallback (`handlers/lnurlwHandler.ts`) | Returns `200` `withdrawRequest` with `k1 === c` (default `K1_FRESH` off) and `maxWithdrawable: 1000000` (`WITHDRAW_MAX_MSAT_FAKWALLET`); tampered `c` returns `403`. |
| Operator top-up & balance check | `POST /operator/login` (`pin=1234`) -> `GET /operator/pos` (`op_csrf`) -> `POST /operator/topup/apply` (`{ p, c, amount }`, `X-CSRF-Token` + cookies) -> `POST /api/balance-check` (`{ p, c }`) | **Operator session + CSRF** (no prior DO row required) | Credits DO balance; `POST /api/balance-check` reflects the updated balance (0 before top-up, `amount` after top-up). |
| Explicit pull-payment enrollment | `POST /api/v1/pull-payments/<id>/boltcards?onExisting=UpdateVersion` (`{ "UID": "<14-hex>" }`) | Optional (`withKeyEndpointAuth`; open in default dev mode) | Creates DO state/config row and returns derived `k0..k4` byte-identical to `tests/hil/card_keys.py`. |
| Identity verification | `GET /api/verify-identity?p=<P>&c=<C>` | **Yes** — requires explicit KV enrollment (or `IDENTITY_DEMO_FALLBACK=1` in dev) | Deterministic fallback cards without KV enrollment fail closed (`verified: false`). |

### What must never enter the repository, logs, or PR

- Any real card's derived keys (`k0..k4`, `card_key`, `card_id`) or any non-public
  `ISSUER_KEY` / production issuer CSV entries.
- Full real card UIDs (always mask as `04C4..80`; use synthetic `04b1..` UIDs for tests).
- Live `p`/`c` bearer tap values from physical cards (replayable credentials).
- Bench phone serials, phone numbers, credentials, session cookies, or non-loopback IPs.

---

## Task 3 & Task 4 — Deliverables and H2 Ownership Boundary

- `tests/hil/card_keys.py` + `tests/hil/test_card_keys.py`: stdlib-only AES-128 /
  AES-CMAC / boltcard.org derivation + offline SUN verification + `0600` protected file
  writer (refuses overwrite, refuses git checkouts, never prints keys) + synthetic-only
  tap builder (`04b1..` guard). Tested against all 46 canonical vectors in
  `tests/conformance/ntag424-vectors/vectors.json` plus security/CLI invariants.
- `tests/hil/acr_capture.py` + `tests/hil/test_acr_capture.py`: standalone, SSH-shippable
  read-only ACR1252 raw-answer capture across ISO-DEP (`SELECT AID`/`E103`/`E104`,
  `READ BINARY`, NTAG 424 `GetVersion`), PC/SC Type-2 (`FF B0 00 <page> <4|16>`), and
  ACS direct (`FF 00 48/50`, `FF 00 00 00 ... D4 42/40`) forms under a frozen allow-list
  (`guard_read_only()`). Coordinates bench flock + labgrid `ref-acr1252-small`, redacts
  UID and bearer bytes in public output, and writes full identifiers only to a new `0600`
  file outside any git tree.
- `tests/hil/defect_injection_k1.py`: 8/8 targeted security mutations killed.
- `tests/hil/README-real-card-keys.md`: exact hardware runbook for the hand-off.
- **Additive boundary with H2/H2b**: `tests/hil/card_source_acr.py` (currently on
  unmerged PR #163) and `tests/hil/README.md` / `tests/hil/defect_injection.py` belong
  to the H2/H2b harness lane. K1 ships strictly additive files so both branches merge
  cleanly; after PR #163 merges, `acr_capture.py` can be wired into `card_source_acr.py`
  if desired.
