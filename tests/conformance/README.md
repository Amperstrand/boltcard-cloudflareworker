# Conformance suite (lane B, unit B1)

Code-independent known-answer and cross-language tests for the card-tap crypto
and the BOLT 11 decoder of this Worker. Every expected value is either a constant printed by a primary
document or the recorded output of an implementation that does not live in this
repository. `fixtures/published.json` and `fixtures/cases.json` were written by
hand from those documents. `fixtures/cross-language.json` also carries a
recording of the Worker itself (`results.worker*`): that column is a
regression pin, never the expectation the Worker is held to.

Doctrine: **vectors are the oracle** (ntag424-vectors/AGENTS.md). A test here
never derives its expectation from the Worker.

## Layout

| Path | Role |
|------|------|
| `fixtures/published.json` | Constants lifted from RFC 4493, NXP AN12196 Rev. 1.8, boltcard.org DETERMINISTIC.md, BOLT 11 and the bitcoinjs/bolt11 README, with citations |
| `fixtures/cases.json` | The case list (schema `bcw-conformance-cases/1`): CMAC jobs, derivations, SUN taps, negatives, hex-case presentations, and the verdict expected of each implementation |
| `fixtures/cross-language.json` | Recorded output of every producer for every case, with provenance (commits, SHA-256, tool versions) |
| `generators/oracle_cryptography.py` | Python `cryptography` oracle (OpenSSL AES + CMAC) |
| `generators/producer_sunpy.py` | Drives `boltcard-rig/sun.py` (pycryptodome) |
| `generators/bolty-producer/` | Rust producer built against the real `bolty-core` crate (GPL-3.0-or-later; build-time tool only, linked by path, never shipped) |
| `generators/goref/` | Go producer: the boltcard reference `crypto/crypto.go` copied verbatim, plus `github.com/aead/cmac` at the reference's pin |
| `generators/regenerate.py` | Runs all producers, writes `cross-language.json`, exits non-zero on any disagreement |
| `generators/defect_injection.py` | Mutates the Worker's crypto dependency one defect at a time and records which suite kills it |
| `helpers/workerProducer.ts` | Worker-side outputs (live, and in emit mode) |
| `helpers/browserSim.ts` | Loads the shipped `static/js/virtual-card-sim.js` and drives `window._vcTap()` |
| `helpers/aesjsCmac.ts` | RFC 4493 CMAC on aes-js, a second CMAC independent of `@noble/ciphers`; used to evaluate the published DETERMINISTIC.md formulas |
| `tools/workerProducer.test.ts` | Emit-mode hook used by `regenerate.py`; skipped in normal runs |
| `ntag424-vectors/` | Vendored upstream vectors, byte-identical to ntag424-vectors (see LOCK) |

## Tests

| File | Tests | Asserts |
|------|-------|---------|
| `publishedKat.test.ts` | 13 | Published constants reproduced by `@ntag424/crypto` (through `cryptoutils.ts`), `boltCardHelper.ts`, `keygenerator.ts`, the shipped browser simulator and `tests/testHelpers.ts` |
| `crossLanguage.test.ts` | 108 | The live Worker equals every recorded producer for every case; fixture is fresh (SHA-256 of the case list); verdict deviations occur only on declared rows; every negative rejected; hex-case presentations accepted |
| `derivationProperties.test.ts` | 31 | DETERMINISTIC.md formulas on an independent CMAC for 12 cases; K1 keyed by the issuer only; ID keyed by issuer and UID; version advance rotates CardKey, K0, K2, K3, K4 and invalidates the other version's taps; version is LE32 |
| `sunNegatives.test.ts` | 36 | 22 negatives rejected at the HTTP boundary with exact status codes; positives, including hex-case presentations, answered 200 |
| `counterBoundaries.test.ts` | 9 | Counter 0 / 1 / 0x010000 / 0xFFFFFF, equal and lower counters, no wrap, `REPLAY_ENFORCE` 409 |
| `percardFallback.test.ts` | 25 | Per-card key fallback (`ENABLE_PERCARD_FALLBACK`): taps built on the aes-js AES core and an RFC 4493 aes-js CMAC, pinned first to AN12196 Table 5 and the Python oracle, over the whole per-card table; nothing decodes or authenticates without the flag; exactly one K2 of the table, the UID's own, authenticates a tap |
| `bolt11PublishedKat.test.ts` | 18 | BOLT 11 decoding of invoices made by other implementations (BOLT 11 spec examples, bitcoinjs/bolt11 README). Fields equal to the published ones are pinned; three defects are pinned as KNOWN DEFECT (B-F9, B-F10, B-F11) |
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
documented at the top of `regenerate.py`. A producer that is missing is
recorded as `null` with the reason; the test then requires at least three
independent producers to have executed. `provenance.<producer>.command` records
how each producer was run, next to its repo, commit and file digests. `crossLanguage.test.ts` fails on a
stale fixture (the SHA-256 of `cases.json` is recorded in it), so the case list
cannot change without a regeneration.

## Defect injection

```
bash <campaign>/bin/gate python3 -B tests/conformance/generators/defect_injection.py --out record.json
```

Nineteen single-defect mutants are applied to `node_modules/@ntag424/crypto/dist`
only (git-ignored), restored byte-for-byte and the restore is verified by
SHA-256. The current record is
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
