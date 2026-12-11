# Conformance suite (lane B, units B1 + B2 + B2b)

Code-independent known-answer and cross-language tests for the card-tap crypto
and the BOLT 11 decoder of this Worker. Every expected value is either a constant printed by a primary
document or the recorded output of an implementation that does not live in this
repository. `fixtures/published.json` and `fixtures/cases.json` were written by
hand from those documents; `fixtures/bolt11-oracles.json` is written by a script
from three outside BOLT 11 decoders. `fixtures/cross-language.json` also carries a
recording of the Worker itself (`results.worker*`): that column is a
regression pin, never the expectation the Worker is held to.

Doctrine: **vectors are the oracle** (ntag424-vectors/AGENTS.md). A test here
never derives its expectation from the Worker, except rows labelled KNOWN DEFECT
or characterisation.

## Layout

| Path | Role |
|------|------|
| `fixtures/published.json` | Constants lifted from RFC 4493, NXP AN12196 Rev. 1.8, boltcard.org DETERMINISTIC.md, BOLT 11 and the bitcoinjs/bolt11 README, with citations |
| `fixtures/cases.json` | The case list (schema `bcw-conformance-cases/1`): CMAC jobs, derivations, SUN taps, negatives, hex-case presentations, and the verdict expected of each implementation |
| `fixtures/cross-language.json` | Recorded output of every producer for every case, with provenance (commits, SHA-256, tool versions) |
| `fixtures/bolt11-oracles.json` | BOLT 11 invoices encoded by Core Lightning `bolt11-cli` with the feature bits, names and fields that `bolt11-cli`, python-bolt11 and LDK report for them, with tool versions and checkout commits |
| `generators/oracle_cryptography.py` | Python `cryptography` oracle (OpenSSL AES + CMAC) |
| `generators/producer_sunpy.py` | Drives `boltcard-rig/sun.py` (pycryptodome) |
| `generators/bolty-producer/` | Rust producer built against the real `bolty-core` crate (GPL-3.0-or-later; build-time tool only, linked by path, never shipped); wrapper builds and encrypts `p` itself with RustCrypto |
| `generators/goref/` | Go producer: the boltcard reference `crypto/crypto.go` copied verbatim, plus `github.com/aead/cmac` at the reference's pin and a transcription of the `lnurlw_request.go` check |
| `generators/regenerate.py` | Runs all producers, writes `cross-language.json`, exits non-zero on any disagreement |
| `generators/defect_injection.py` | Mutates the Worker's crypto dependency one defect at a time and records which suite kills it |
| `generators/bolt11_oracles.py` | Encodes feature vectors with `bolt11-cli` and records `bolt11-cli`, python-bolt11 and LDK; writes `fixtures/bolt11-oracles.json` |
| `helpers/workerProducer.ts` | Worker-side outputs (live, and in emit mode) |
| `helpers/browserSim.ts` | Loads the shipped `static/js/virtual-card-sim.js` and drives `window._vcTap()` |
| `helpers/aesjsCmac.ts` | RFC 4493 CMAC on aes-js, a second CMAC independent of `@noble/ciphers`; used to evaluate the published DETERMINISTIC.md formulas |
| `tools/workerProducer.test.ts` | Emit-mode hook used by `regenerate.py`; skipped in normal runs |
| `ntag424-vectors/` | Vendored upstream vectors, byte-identical to ntag424-vectors (see LOCK) |

## Tests

| File | Tests | Asserts |
|------|-------|---------|
| `publishedKat.test.ts` | 13 | Published constants reproduced by `@ntag424/crypto` (through `cryptoutils.ts`), `boltCardHelper.ts`, `keygenerator.ts`, the shipped browser simulator and `tests/testHelpers.ts` |
| `crossLanguage.test.ts` | 110 | The live Worker equals every recorded producer for every case; all four independent producers executed; fixture is fresh (SHA-256 of `cases.json` and `published.json`); non-null rows required except declared capability nulls; `neg-c-even-bytes` verified against even-index bytes of `cm`; verdict deviations occur only on declared rows; every negative rejected; hex-case presentations accepted |
| `derivationProperties.test.ts` | 31 | DETERMINISTIC.md formulas on an independent CMAC for 12 cases; K1 keyed by the issuer only; ID keyed by issuer and UID; version advance rotates CardKey, K0, K2, K3, K4 and invalidates the other version's taps; version is LE32 |
| `sunNegatives.test.ts` | 92 | 22 negatives rejected at the HTTP boundary with exact status codes (including 400 on 16-char non-hex `c` across all callers); odd-length hex `c` answered 400 at `GET /`, `/card/info`, `identifyCard` and the pull-payment reset flow; `validateCmac`, `cmacScanVersions` and `detectCardVersion` refuse a `c` that is not 16 hex characters without throwing; missing `c` refused at HTTP, `validateCmac`, and `verifyCmac`; `verifyCmac` suffix length check; `ISSUER_KEY`-only K1 derivation positive and negative at HTTP, the negative changing only the issuer key; positives, including hex-case presentations, answered 200 |
| `counterBoundaries.test.ts` | 9 | Counter 0 / 1 / 0x010000 / 0xFFFFFF, equal and lower counters, no wrap, `REPLAY_ENFORCE` 409 (runs on in-memory DO mock; real DO oracle is `tests/do/cardReplayDO.real.test.ts`) |
| `percardFallback.test.ts` | 25 | Per-card key fallback (`ENABLE_PERCARD_FALLBACK`): taps built on the aes-js AES core and an RFC 4493 aes-js CMAC, pinned first to AN12196 Table 5 and the Python oracle, over the whole per-card table; nothing decodes or authenticates without the flag; exactly one K2 of the table, the UID's own, authenticates a tap |
| `bolt11PublishedKat.test.ts` | 25 | BOLT 11 decoding and encoding against published invoices (BOLT 11 spec examples, bitcoinjs/bolt11 README): exact expiry (3600/60), zero-padded single-SHA-256 signing and payee recovery (`03e7156a…`), tag 5 features and tag 9 fallback address (bech32, bech32m, base58check, including a tag long enough to exceed bech32's default length limit), forged tag-19 payee rejection, a matching tag 19 accepted (invoice encoded by Core Lightning `bolt11-cli`) |
| `bolt11FeatureOracles.test.ts` | 23 | Feature bits (tag 5) held to decoders outside this repository: bit numbers equal `bolt11-cli`'s decode and LDK's published list on seven vectors covering every end-padding count; names and required/supported level equal python-bolt11; every `bolt11-cli`-encoded signature validates and every field equals `bolt11-cli`'s decode |
| `tools/workerProducer.test.ts` | 1 skipped | Emit-mode hook; runs only under `regenerate.py` |

Requirement map and per-behaviour oracle status: `docs/engineering-campaign/evidence/B/ORACLE-MATRIX.md`.

```
npx vitest run tests/conformance
```

## Regenerating the fixture

```
bash <campaign>/bin/gate python3 -B tests/conformance/generators/regenerate.py
```

Needs `boltcard-rig/sun.py`, a `bolty-rs` checkout (crate + Go reference) and
the Rust/Go toolchains; paths and tool locations are environment variables
documented at the top of `regenerate.py`. Builds are enforced offline
(`CARGO_NET_OFFLINE=true`, `GOPROXY=off`) in temporary directories removed on
exit, and resolved crate/module lists are recorded in provenance. A producer
that is missing is recorded as `null` with the reason; `crossLanguage.test.ts`
requires all four independent producers to have executed and fails on a stale
fixture (both `cases_sha256` and `published_sha256` are asserted).

## Regenerating the BOLT 11 oracle fixture

```
bash <campaign>/bin/gate python3 -B tests/conformance/generators/bolt11_oracles.py
```

Needs Core Lightning's `bolt11-cli` (built from a `devtools` build), the
`bolt11` Python package and an LDK checkout; `BOLT11_CLI`, `PY_BOLT11` and
`LDK_DE_RS` give their locations. Everything runs offline. The script reads
nothing from the Worker, writes no timestamp, and stops with an error if LDK's
feature-bit test is not where the pinned checkout has it.

## Defect injection

```
bash <campaign>/bin/gate python3 -B tests/conformance/generators/defect_injection.py --out record.json
```

Twenty-one single-defect mutants (M01–M19 plus N05 and N08) are applied to
`node_modules/@ntag424/crypto/dist` only (git-ignored), restored byte-for-byte
and the restore is verified by SHA-256. The current record is
`docs/engineering-campaign/evidence/B/defect-injection.json`.

Those files are pnpm **hard links** shared with the content store and with every
other checkout on the machine (the owner's main checkout included). The script
therefore never writes to the path in place: every mutant and every restore is
written to a sibling file and renamed over the directory entry, which changes
only THIS worktree. Do not run anything else in this worktree while it works:
here the mutants are live for the duration of two vitest runs each.

## Rules

- Synthetic data only: issuer keys `0000…0001` / `0000…0002`, UIDs `04b2…`,
  hosts `example.com` / `test.local`.
- Tests use exact expectations. `[200, 403, 400]).toContain(status)` is not an
  oracle and is not used here.
- A behaviour the Worker chooses deliberately but that differs from another
  implementation is pinned as a **declared deviation** in `cases.json`
  (`expected_verdicts`), never silently normalised.
- Production crypto is never edited from this suite. A defect is recorded as a
  named characterisation test plus a finding.
