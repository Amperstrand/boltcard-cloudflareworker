# B - Conformance oracle matrix (units B1 + B2 + B2b)

Scope: the card-tap crypto of this Worker - `p` decrypt, `c` CMAC, deterministic
key derivation, counter rule - and its BOLT 11 decoder/encoder, held against constants
printed by primary documents and against implementations that do not live in
this repository.

Suite: `tests/conformance/**` (9 test files, **328 tests, all passing**, plus
one intentionally skipped emit-mode hook). Base of the lane: `f6c4cbefb62a56f194cacdb9d4f78d6ebe8f9e9d`;
B2 builds on `campaign/integration` (`49075a3`); B2b (the follow-ups of the B2
review) builds on `bcfbe48`.

Status words: **PASS** = equals a published constant. **AGREE** = equals the
independent producers (no published constant exists for the case).
**DEVIATION** = deliberately different from another implementation, now pinned.
**DEFECT** = wrong behaviour, recorded, not fixed here. **N/A** = the
implementation has no such capability.

### B.1 Sources and oracles

| Oracle | Identity | Verification |
|---|---|---|
| RFC 4493 §4 | `https://www.rfc-editor.org/rfc/rfc4493.txt`, fetched 2026-12-10 | key, L, K1, K2, examples 1-4 lifted to `fixtures/published.json` |
| NXP AN12196 Rev. 1.8 (17 Nov 2020) | pinned copy `bolty-rs/spec/docs/AN12196.pdf`, sha256 `3af81fc25fd1310184030aac689439a2e6099ac8e6d6351942cdc064f60dfb38` (the NXP download URL answers 404) | Tables 2-6 lifted; table numbers are Rev. 1.8's |
| boltcard.org DETERMINISTIC.md | `https://raw.githubusercontent.com/boltcard/boltcard/main/docs/DETERMINISTIC.md`, fetched 2026-12-10 | test vector (UID `04a39493cc8680`) lifted |
| BOLT 11 (lightning-rfc `11-payment-encoding.md`) | `https://github.com/lightningnetwork/lightning-rfc/blob/master/11-payment-encoding.md`, fetched 2026-12-10 | five examples of the "Examples" section lifted by script; tag numbers `p`(1) `9`(5) `x`(6) `f`(9) `d`(13) `s`(16) `n`(19) `h`(23) `c`(24) |
| bitcoinjs/bolt11 README | `https://github.com/bitcoinjs/bolt11`, raw file sha256 `4b6ac103dab8a577b24614756f00b678e600331f2935f1fd09b155cb0aa76d19`, fetched 2026-12-10 | one signed invoice and bitcoinjs's decoded fields lifted |
| Core Lightning `devtools/bolt11-cli` | offline build v26.06.6 of a pinned checkout (commit recorded in `fixtures/bolt11-oracles.json`), run locally | encoded the seven feature vectors of row 33 and the tag-19 invoice of row 38; its `decode` prints the feature bit numbers, payee and amounts |
| python-bolt11 | 2.2.0, run locally | prints each feature flag name and whether it is required (even bit) or supported (odd bit); flags it does not know as `extra_<n>` |
| LDK `lightning-invoice/src/de.rs` | pinned checkout (commit recorded in the fixture) | a unit test states "Feature bits 9, 15, and 99 are set" for the invoice it carries; `bolt11-cli` decodes that invoice to the same bits |
| ntag424-vectors | vendored `tests/conformance/ntag424-vectors/`, upstream commit `3c35b1ead9cd560bd7f526c943706c2b2e8d8ebd` (see LOCK), `vectors.json` sha256 `522cab963c3f7db1ab9249c0d4e207b43abc0b4061323fd5c55755959a4ff65f` | byte-identical before and after this unit; consumed by the pre-existing `tests/ntag424Vectors.test.ts` |

### B.2 Producers (all executed, zero disagreements)

| Producer | Implementation | Provenance recorded in `fixtures/cross-language.json` |
|---|---|---|
| python | `tests/conformance/generators/oracle_cryptography.py` (Python `cryptography` 50.0.2, OpenSSL) | Python 3.12.3 |
| sunpy | `boltcard-rig/sun.py` (pycryptodome 3.20.0) | sha256 `93ef6c7516eb1333e6cf687d0aa8fea5973daea6ccf68addc272b8b6dbb56813` |
| bolty | `bolty-core` crate (`picc.rs`, `derivation.rs`, `crypto.rs`); wrapper builds and encrypts `p` itself with RustCrypto | bolty-rs `476ac34693958e31563c0445ccc08970df99e176`, rustc 1.99.0, offline build (`CARGO_NET_OFFLINE=true`), resolved `cargo_tree` recorded, licence GPL-3.0-or-later |
| go | boltcard reference `crypto/crypto.go` copied verbatim + `github.com/aead/cmac` at the reference's pin + transcription of `lnurlw_request.go` check | crypto.go sha256 `2cd8fabb880b5b94cc61107a81c97631b94e77f8afc2d0cd316c14ab366a803a`, go1.22.2, offline build (`GOPROXY=off`), `go_modules` recorded, reference licence MIT |
| worker (side under test) | `@ntag424/crypto` 1.4.0 via `cryptoutils.ts`, `keygenerator.ts`, `boltCardHelper.ts`, `static/js/virtual-card-sim.js`, `tests/testHelpers.ts` | sim sha256 `57eefa2c3fd395f9f7e89dd1cf39535576604da20650047db2a4f21b0d7a0cd4`, `tree_dirty` flag |

Every producer's entry also records the exact `command` it was run with.

### B.3 Matrix

Columns: W = Worker (`@ntag424/crypto`), S = shipped browser simulator
(`static/js/virtual-card-sim.js`, aes-js), T = `tests/testHelpers.ts`
(`virtualTap`), PY / SP / B / G = python, sun.py, bolty-core, Go reference.

| # | Vector / behaviour | W | S | T | PY | SP | B | G | Status | Evidence |
|---|---|---|---|---|---|---|---|---|---|---|
| 1 | RFC 4493 ex. 1-4 (0/16/40/64 bytes) | = | = | = | = | = | = | = | PASS | `fixtures/cross-language.json` cmacs; `crossLanguage.test.ts` |
| 2 | RFC 4493 subkeys L, K1, K2 | = | | | = | | | | PASS | `publishedKat.test.ts`, `crossLanguage.test.ts` |
| 3 | AN12196 T2 SV1 -> KSesSDMFileReadENC | = | | | = | = | = | = | PASS | same |
| 4 | AN12196 T2 SV2 -> KSesSDMFileReadMAC | = | | | = | = | = | = | PASS | same |
| 5 | AN12196 T5 SV2 -> session key `3fb5f6e3…` | = | | | = | = | = | = | PASS | same |
| 6 | AN12196 T6 SV2 -> session key `3ed0920e…` | = | | | = | = | = | = | PASS | same |
| 7 | AN12196 T6 full MAC over the 38-byte window `81ec45c1…` | = | | | = | = | = | = | PASS | same |
| 8 | AN12196 T3, T4: published `p` decrypts to the published PICCData | = | | | | | | | PASS | `publishedKat.test.ts` (only the Worker was fed the published `p`; the other producers were fed regenerated taps) |
| 9 | AN12196 T5 SDMMAC `94eed9ee65337086` verified and regenerated | = | = | = | = | = | = | = | PASS | `publishedKat.test.ts`, `crossLanguage.test.ts`, `percardFallback.test.ts` (tap builder on aes-js) |
| 10 | AN12196 T6 SDMMAC `ecc1e7f6c6c73bf6` over the published window | = | N/A | N/A | = | = | N/A | N/A | PASS | `publishedKat.test.ts` |
| 11 | DETERMINISTIC.md vector (CardKey, K0-K4, ID) | = | | | = | = | = | N/A | PASS | `publishedKat.test.ts`, `crossLanguage.test.ts` |
| 12 | Derivation: versions 0, 1, 2, 3, 255, 256, 65536, 0x01020304; two issuers; four UIDs | = | | | = | = | = | N/A | AGREE | `crossLanguage.test.ts` |
| 13 | SUN generation: 14 cases incl. counters 0, 1, 0x0100, 0x010000, 0x123456, 0xFFFFFF, version 2, all-zero UID | = | = | = | = | = | = | (c only) | AGREE | `crossLanguage.test.ts` |
| 14 | MAC-windowed SUN from a real request URL | accepts | N/A | N/A | accepts | accepts | rejects | rejects | AGREE (W superset) | `sunNegatives.test.ts`: 200 only for the exact URL, 403 for any other host |
| 15 | 22 negatives (wrong K2, flipped bits, wrong tag, wrong K1, other UID/counter, length and hex malformation, swapped-endian counter, windowed `c` on a plain URL, valid `c` plus suffix, windowed URL with `p` in upper case) | all rejected | | | all rejected | all rejected | all rejected | all rejected | PASS | `crossLanguage.test.ts` (function level), `sunNegatives.test.ts` (HTTP: exact 400 / 403) |
| 16 | `c` of 16 characters with a non-hex character | **400** | | | rejects | rejects | rejects | rejects | **PASS** (fixed in B2) | `sunNegatives.test.ts` (HTTP + `validateCmac` + all callers), `crossLanguage.test.ts` (`{ok:false, stage:"cmac"}`, no throw); finding B-F1 resolved |
| 17 | All-zero PICC block | rejects | generates | generates | accepts | accepts | accepts | accepts | DEVIATION | finding B-F4 |
| 18 | UID-less 0x40 PICC layout | rejects (400) | N/A | N/A | not modelled | rejects | accepts | rejects | DEVIATION | `crossLanguage.test.ts`, `sunNegatives.test.ts`; no published vector exists |
| 19 | AN12196's own URL shape (`…&cmac=`) | no window | | | | | | | not expressible | `publishedKat.test.ts`; finding B-F6 |
| 20 | Counter rule: no stored counter or strictly greater; equal and lower are replays; **no wrap** | pinned | | | | | | | AGREE (characterisation) | Real DO oracle: `tests/do/cardReplayDO.real.test.ts` ("counter check > rejects replayed counter"); in-memory mock boundaries: `counterBoundaries.test.ts`; DETERMINISTIC.md step 10; finding B-F7 |
| 21 | Version-2 SUN while the card is at version 1 | 403 | | | | | | | characterisation | `sunNegatives.test.ts` |
| 22 | Default posture: repeated tap still 200; `REPLAY_ENFORCE=1` -> 409 | pinned | | | | | | | characterisation | `counterBoundaries.test.ts` |
| 23 | Hex letter case of `p` and `c`: upper case, mixed | accepts | accepts | accepts | accepts | accepts | accepts | accepts | AGREE | `cases.json` `presentations`; `crossLanguage.test.ts`; `sunNegatives.test.ts` (HTTP 200, `k1` and `callback` echo the tap verbatim) |
| 24 | MAC-windowed SUN with `c` in upper case / with `p` in upper case (the URL text is inside the MAC input) | 200 / **403** | N/A | N/A | accepts / rejects | accepts / rejects | rejects | rejects | AGREE | `cases.json` `presentations` + `neg-windowed-p-upper`; `sunNegatives.test.ts` |
| 25 | K1 keyed by the IssuerKey only: every card of an issuer shares K1, equal to the published K1 | = | | | = | = | = | N/A | PASS | `derivationProperties.test.ts`, `crossLanguage.test.ts` |
| 26 | Version encoded 4-byte little-endian in the CardKey input (256, 65536, 0x01020304 differ from big-endian) | = | | | = | = | = | N/A | PASS | same |
| 27 | A version advance rotates CardKey, K0, K2, K3, K4; K1 and ID do not move; a tap signed under one version fails under the next | pinned | | | | | | | PASS (formula) | `derivationProperties.test.ts` (aes-js CMAC) |
| 28 | Per-card key fallback, flag off: `p` under a per-card K1 is not decoded, `c` under a per-card K2 is refused | pinned | N/A | N/A | N/A | N/A | N/A | N/A | characterisation | `percardFallback.test.ts` |
| 29 | Per-card key fallback, flag on: all 104 rows decode to their own UID and counter and authenticate under their own row K2; exactly one K2 of the table authenticates a tap for one UID | pinned | N/A | N/A | N/A | N/A | N/A | N/A | characterisation | `percardFallback.test.ts` |
| 30 | BOLT 11 on published invoices: network, amount (also `decodeBolt11Amount`), timestamp, payment_hash, payment_secret, description, tag 23, min_final_cltv_expiry, upper-case input | = published | N/A | N/A | N/A | N/A | N/A | N/A | PASS | `bolt11PublishedKat.test.ts` |
| 31 | BOLT 11 `x` expiry 3600 and 60 on published invoices | **3600 and 60** | | | | | | | **PASS** (fixed in B2) | `bolt11PublishedKat.test.ts`; finding B-F9 resolved |
| 32 | BOLT 11 payee recovered from the signature (`03e7156a…`), `signatureValid: true`, forged tag-19 rejected, `generateFakeBolt11` independently verified | **= published** | | | | | | | **PASS** (fixed in B2) | `bolt11PublishedKat.test.ts` (includes coffee 104-byte signed message SHA-256 `047e24bf…`); finding B-F10 resolved |
| 33 | BOLT 11 features (tag 5): bit numbers on seven `bolt11-cli`-encoded vectors of 2, 3, 4, 5 and 6 bytes (every end-padding count from 0 to 4 bits) and on LDK's 13-byte invoice; names and required/supported level against python-bolt11; fallback address (tag 9, bech32/bech32m/base58check) against the published invoice | **= CLN, LDK, python-bolt11, published** | | | | | | | **PASS** (fixed in B2, held to independent decoders in B2b) | `bolt11FeatureOracles.test.ts` (`fixtures/bolt11-oracles.json`, written by `generators/bolt11_oracles.py`); `bolt11PublishedKat.test.ts`; finding B-F11 resolved; review follow-up B2-R3 closed |
| 34 | Missing `c` (`null`, `undefined`, empty, omitted query param) | **400 / false** | | | | | | | **PASS** (B2) | `sunNegatives.test.ts` (HTTP boundary, `validateCmac`, `verifyCmac`); kills mutant N08 |
| 35 | `ISSUER_KEY`-only K1 derivation (no `BOLT_CARD_K1` env) at HTTP boundary (both issuer `...01` and non-fallback issuer `...02`) | **200 / 400** | | | | | | | **PASS** (B2) | `sunNegatives.test.ts`; exercises `getUidConfig.ts:21-25` |
| 36 | `c` of odd hex length (`abc`, `a`, 15 and 17 hex characters) or a valid `c` followed by a newline, at `GET /` (active and `keys_delivered`), `/card/info`, `identifyCard` and the pull-payment reset flow | **400** `Invalid card data` | | | | | | | **PASS** (B2b) | `sunNegatives.test.ts`; `/card/info` already answered 400; a `c` of even length but not 16 characters keeps its 403; review follow-up B2-R1 |
| 37 | `c` that is not 16 hex characters offered to the helpers: `validateCmac` answers false, `cmacScanVersions` returns no attempt and asks for no key, `detectCardVersion` returns null; none of them throws | pinned | | | | | | | **PASS** (B2b) | `sunNegatives.test.ts`; before B2b `cmacScanVersions` and `detectCardVersion` threw `Invalid hex string` |
| 38 | BOLT 11 explicit payee (tag 19) equal to the signer: `signatureValid: true`, `payee` equals tag 19, fields equal `bolt11-cli`'s decode | **= CLN** | | | | | | | **PASS** (B2b) | `bolt11PublishedKat.test.ts` (invoice encoded by `bolt11-cli`); review follow-up B2-R5 |
| 39 | BOLT 11 tag 9 long enough to exceed bech32's 90-character default (witness v0 and v1) | decoded | | | | | | | **PASS** (B2b) | `bolt11PublishedKat.test.ts`, `tests/bolt11Decode.test.ts`; before B2b `GET /api/decode` answered 500; review follow-up B2-R2 |
| 40 | `ISSUER_KEY`-only K1 (issuer `...02`): the same UID, counter, K2 and card config as an accepted tap; only the issuer key under which `p` is encrypted differs | **400 / 200** | | | | | | | **PASS** (B2b) | `sunNegatives.test.ts`; closes the review remark that the negative also changed the UID (B2-N1) |

### B.4 Defect injection

`generators/defect_injection.py`, record in `evidence/B/defect-injection.json`
(raw log in `/root/handoffs/boltcard-campaign-2026-12/evidence/B2/defect-injection.log`).
21 single-defect mutants in `node_modules/@ntag424/crypto/dist` (M01–M19 plus
review mutants N05 and N08); **21 / 21 killed by
`npx vitest run --maxWorkers=2 tests/conformance`**; restore verified by
SHA-256 for all five files (`aes-cmac.js`, `decrypt.js`, `hex.js`, `keys.js`, `verify.js`).

| Mutant | Conformance suite | Pre-existing crypto tests |
|---|---|---|
| M01 SV2 mirroring flags byte, M02 counter order in SV2, M03 even-byte truncation, M06 UID offset, M07 tag 0xC6, M08 counter order in PICC, M10 version endian, M11 K1 keyed by CardKey, M12 Rb, M13 padding position | killed | killed |
| M14 K1 diversified with the UID, M15 K0 with K2's domain tag, M16 UID written one byte late, M17 UID read from the tag byte, M18 CMAC subkey K2 from L, M19 hex decoder refusing upper-case letters | killed | killed |
| **N05** `verifyCmac` accepts odd- OR even-index bytes of full CMAC (new in B2) | killed | killed |
| **M04** MAC window ignored | killed | **survived** |
| **M05** `c` length check removed | killed | **survived** |
| **M09** null-PICC guard removed | killed | **survived** |
| **N08** `verifyCmac` accepts a missing `c` (fail-open, new in B2) | killed | **survived** |

M05 is killed directly at `verifyCmac` (`sunNegatives.test.ts` on `neg-c-valid-with-suffix`, needed after B2 added the `CMAC_HEX_RE` guard in `boltCardHelper.validateCmac`). N05 is killed because B2 fixed `regenerate.py` to build `neg-c-even-bytes` from even-index bytes (`bytes.fromhex(cm)[0::2].hex()`) rather than hex characters. N08 is killed by the missing-`c` negatives at `verifyCmac`, `validateCmac`, and HTTP.

B2b did not touch `node_modules`. Its nine mutants were applied to a scratch
copy of the tree (a tar copy of the worktree plus a symlink to the installed
dependencies, deleted afterwards), to tracked Worker code only. Every one was
killed by the file named:

| Mutant (B2b) | Killed by |
|---|---|
| `CMAC_HEX_RE` loosened to any hex length (13 failed); `EVEN_HEX_RE` loosened to any hex string (17 failed); `detectCardVersion` guard removed (7 failed); `cmacScanVersions` guard removed (7 failed) | `sunNegatives.test.ts` |
| tag-19 branch never validates (1 failed); tag-19 branch removed, recovery always (1 failed) | `bolt11PublishedKat.test.ts` |
| feature bits numbered from the padded byte length, the reading the review proposed (9 failed); route-blinding name removed (1 failed) | `bolt11FeatureOracles.test.ts` |
| `ISSUER_KEY`-only K1 derived from a fixed issuer key (2 failed) | `sunNegatives.test.ts` |

Raw logs: `/root/handoffs/boltcard-campaign-2026-12/evidence/B/b2b-b2-1-mutants.log`, `b2b-b2-5-mutants.log`, `b2b-b2-3-mutants.log`, `b2b-item6-mutant.log`.

### B.5 Pre-existing coverage and its oracle kind

Oracle kinds: **published** = constants printed by a primary document.
**independent** = output of an implementation outside this repository.
**self-referential** = the expectation is recomputed with the code under test
(the library's own `TestCard`, `virtualTap`, the Worker's own invoice encoder,
or the in-memory DO mock).

| Behaviour | Existing test file(s) | Oracle kind before this unit | Status before -> after |
|---|---|---|---|
| AES-CMAC primitive | `tests/cryptoutils.test.ts` (RFC 4493 §4), `tests/ntag424Vectors.test.ts` (46 vendored vectors: RFC 4493, AN12196, bolty-rs fixtures, cross-implementation audit) | published | pinned -> kept; four more producers |
| `p` decrypt (`extractUIDAndCounter`) | `tests/boltCardHelper.test.ts`, `tests/cryptoutils.test.ts`, `tests/ntag424Vectors.test.ts` (AN12196 Table 3 `p`), `tests/crypto-fuzz.test.ts` | published + self-referential (`TestCard`, `virtualTap`) | pinned -> kept; refusal shape characterised (B-F12) |
| SUN CMAC verify (odd-byte truncation, counter bytes copied verbatim into SV2) | `tests/cryptoutils.test.ts`, `tests/sdm-simulator.test.ts` (Table 5 MAC via an in-test simulator), `tests/cmacScan.test.ts` (one constant of unrecorded origin) | published | pinned -> kept; Table 6 and the window added; the `cmacScan` constant reproduces under the Python oracle |
| MAC window (`buildMacWindowData`) | none | - | **missing** -> pinned (AN12196 Table 6) |
| Deterministic derivation | `tests/keygenerator.test.ts` (DETERMINISTIC.md vector), `tests/keyDerivationSpec.conformance.test.ts` (same vector recomputed with an aes-js CMAC), `tests/ntag424Vectors.test.ts` (26 vectors) | published | pinned -> kept; K1 / ID / version properties and three more producers added |
| Counter encoding | `tests/boltCardHelper.test.ts` (`00002a`), `tests/keyDerivationSpec.conformance.test.ts` | hand-derived from the formulas | pinned -> AN12196 Tables 5 and 6 through the production path added |
| Per-card key fallback | `tests/boltCardHelper.test.ts`, `tests/identifyIssuerKey.test.ts` | **self-referential** (taps from `virtualTap` and `TestCard`) | **weak** -> pinned (`percardFallback.test.ts`, tap built on aes-js) |
| Replay / counter boundaries | `tests/replayProtection.test.ts`, `tests/replayEnforce.test.ts` (in-memory DO mock); real Durable Object only in `tests/do/cardReplayDO.real.test.ts` and `tests/do/mockConformance.test.ts` (other tier) | spec rule (DETERMINISTIC.md step 10) hand-encoded, executed on the mock | characterised -> boundaries pinned through `checkAndAdvanceCounter`; the real DO stays with the DO tier |
| CMAC issuer scan, version probe | `tests/cmacScan.test.ts`, `tests/lnurlwHandler.test.ts`, `tests/state-machine.test.ts`, `tests/identifyIssuerKey.test.ts` | **self-referential** (taps from the Worker's own code) | **weak** -> the tap generators are now themselves pinned (`crossLanguage.test.ts` holds `virtualTap` to the oracle); the scan logic has no independent oracle, no other implementation scans |
| BOLT 11 decode | `tests/bolt11.test.ts` (hand-written HRP prefixes from the unit table), `tests/bolt11Decode.test.ts` (round trip through the Worker's own encoder) | **self-referential** round trip + hand-derived constants | **weak** -> three defects found in B1 and **fixed in B2** (B-F9 to B-F11); all 5 published invoices now pass exact KAT + independent verify of `generateFakeBolt11` |
| BOLT 11 `signatureValid`, `isExpired`, `payee` consumers | none beyond the decoder page (`static/js/bolt11-decode.js`) | - | display only: no payment path reads these fields |

BOLT 11 consumers (review follow-up B2-4). `decodeBolt11` is called only by
`handlers/bolt11DecodeHandler.ts:20` (`GET /api/decode`, a display endpoint).
`decodeBolt11Amount` is the one decoded value that reaches a decision: it
supplies the debit amount at `handlers/lnurlHandler.ts:109` and `:177` when the
callback carries no explicit amount. It reads the amount digits of the HRP only,
and its body is byte-identical to the reviewed tip `f5e57f3`, which B2 did not
change either. The three B2 decoder fixes (expiry, signature, tag table)
therefore changed what the decode page displays; none of them could make the
Worker accept or refuse a payment.

| HOTP (`/2fa`) | `tests/otp.test.ts` | published (RFC 4226) | pinned, not touched |
| VC proofs (ES256, EdDSA, Data Integrity, SD-JWT) | `tests/vc.test.ts` | not assessed | no independent oracle recorded by this unit |

### B.6 Test-to-requirement map

| Brief Requirement | Covered by |
|---|---|
| Verify against every published KAT, not only in-repo vectors | B.3 rows 1-11 and 25-30. Already pinned in-repo before this unit: RFC 4493 §4 (`tests/cryptoutils.test.ts`) and the AN12196 Table 5 MAC through an in-test simulator (`tests/sdm-simulator.test.ts`). New: AN12196 Tables 2, 3, 4 and 6, DETERMINISTIC.md as a true KAT, BOLT 11 invoices, and all of it through the production path, the shipped browser simulator and four external implementations |
| Cross-language agreement from independent implementations | rows 12-15 and 23-24; four producers outside this repository |
| Both `@ntag424/crypto` and the aes-js helper | columns W / S / T (finding B-F3 on the brief's wording); `derivationProperties.test.ts` and `percardFallback.test.ts` build on aes-js directly |
| Negatives rejected by all implementations | row 15 |
| Counter boundaries | row 20 |
| Defect-injection record | B.4 |
| Matrix of behaviours, test files, oracle kind and status | B.3 and B.5 |
| Every test explains its requirement | `tests/conformance/README.md`; this table |

### B.7 Findings and dispositions

| Id | Severity | Finding | Disposition / recommended change |
|---|---|---|---|
| B-F1 | low (robustness) | `GET /?p=<valid>&c=<16 chars, one non-hex>` answered **500 `Internal error`** via uncaught `hexToBytes` throw in `boltCardHelper.validateCmac`. | **Fixed in B2** (`13a2cce` + `validateCardTap` guard): `CMAC_HEX_RE` guard in `validateCmac` (never throws) + 400 `"Invalid card data"` gates in `lnurlwHandler`, `identifyCardHandler`, `fetchBoltCardKeys`, hex guard in `cardMatching`, and `detectCardVersion` hex guard in `validateCardTap` (returns 403 without throwing); regression tests for every caller. |
| B-F2 | medium (test oracle) | `tests/crypto-fuzz.test.ts` lines 169, 182, 195, 610 asserted `expect([200, 403, 400]).toContain(resp.status)` in tests named "HTTP rejects …": they passed when the tap was **accepted**. | **Fixed in B2** (commit `fc60e72`): replaced all permissive status arrays with exact expected status codes (`400` / `403`). |
| B-F3 | low (documentation) | AGENTS.md describes the crypto as "`aes-js` for AES-ECB/CMAC". On the Worker the production path is `@ntag424/crypto` (`cryptoutils.ts` is a pure re-export, built on `@noble/ciphers`). aes-js remains in the browser simulator, `tests/testHelpers.ts` and the virtual-card widget. The brief's "aes-js helper" was therefore read as: the shipped simulator. | Correct the two AGENTS.md lines (approval-gated). |
| B-F4 | information | The Worker rejects an all-zero PICC block; the Go reference, bolty-rs and sun.py accept it. The Worker is the stricter one and the guard carries no comment. | Keep; cite the reason in a comment at `decrypt.js` / the vendoring decision. |
| B-F5 | information (cross-repo) | The Worker accepts a MAC-windowed SUN (AN12196 Table 6 layout); the Go reference and bolty-rs implement no MAC window and reject such a card. | Raise with the lane owners of the reference and bolty-rs; no change here. |
| B-F6 | information | `buildMacWindowData` recognises only a `c=` parameter, so AN12196's own example URL (`…&cmac=`) cannot be verified through the request path; it is pinned at the primitive level only. | None; boltcard firmware uses `c=`. |
| B-F7 | low | DETERMINISTIC.md step 10 requires the counter to be strictly greater than the last one seen. The default posture records the replay and still answers 200 (deliberate, `REPLAY_ENFORCE` off); with the flag set the rule is enforced. The replay counter never wraps: after `0xFFFFFF` the card's next counter (0) is never greater than the stored one, so with `REPLAY_ENFORCE` every further tap is 409. | Document the operator action (re-provision) for a card that reaches the top of the range. |
| B-F8 | low (hardening) | Three page templates still emit third-party CDN script tags - `templates/bulkWipePage.ts:9` (qrcodejs), `templates/debugConsolePage.ts:187` (aes-js), `templates/virtualCardPage.ts:220,235` (aes-js, Tailwind) - and `static/js/virtual-card-sim.js:3` keeps a jsDelivr fallback loader, while the documented CSP is `script-src 'self'`. Read in source, not rendered in a browser. | Assigned to lane E. |
| B-F9 | medium (decoder correctness) | `utils/bolt11.ts` `readTagInt` repacked 5-bit words into bytes and dropped leftover bits, reporting published expiries 3600 and 60 as 28 and 15. | **Fixed in B2** (commit `cfc82f5`): base-32 `readUint5BE` + base-32 `encodeInt5Bit`/`encodeTagInt`; `bolt11PublishedKat.test.ts` asserts exact published values 3600 and 60. |
| B-F10 | medium (decoder correctness) | `utils/bolt11.ts` omitted zero-padding of the 5-bit data part before hashing AND called `@noble/secp256k1` 3.2.0 `sign`/`verify`/`recoverPublicKey` without `{ prehash: false }`, double-hashing the digest and recovering the wrong payee on every published invoice. | **Fixed in B2** (commit `cfc82f5`): `fiveBitToBytesPadded` + `{ prehash: false }` in both encoder and decoder, explicit tag-19 payee check; all 5 published invoices recover `03e7156a…` with `signatureValid: true`. |
| B-F11 | medium (decoder correctness) | `TAG_NAMES` mapped 9 to `features` instead of 5 (`features`) and 9 (`fallback_address`); `FEATURES` used non-BOLT-9 bit numbers; tag 23 was named `purpose_hash` instead of `description_hash`. | **Fixed in B2** (commit `cfc82f5`): corrected `TAG_NAMES`, BOLT 9 `FEATURES`, `decodeFeaturesWords`, `decodeFallbackAddress`, and `generateFakeBolt11`. `AGENTS.md:145` tag-types line still needs owner-approved doc update. |
| B-F12 | low (type contract) | `extractUIDAndCounter` returns a refused decode as `{ error }` cast to `ExtractFailure`, with no `success` member although the type promises `success: false`. Every caller tests `!result.success`, so the absence is read as a refusal. | Return `{ success: false, error }` and drop the three casts. |
| B2-R1 | medium (robustness; B2 review B2-1) | The three handler gates for `c` tested hex characters only, so `c=abc` passed them: `GET /` answered 403, `identifyCard` 200 and the reset flow 403 where `/card/info` already answered 400. At helper level `cmacScanVersions` and `detectCardVersion` threw `Invalid hex string` on such input. The review's claim of a 500 on `GET /` and `/card/info` was **not reproduced**: the red run (`evidence/B/b2b-b2-1-red.log`, 28 failed of 91) shows 403 / 200 / 403 at the gates and the throws only when the helpers are called directly. | **Fixed in B2b** (commit `d3b4987`): one shared even-length-hex predicate at the four gates (400), and a shared 16-hex predicate in `validateCmac`, the `cmacScanVersions` wrapper and `detectCardVersion`. A strict 16-character gate was not adopted: tests outside this lane's ownership pin 403 for a `c` of even length but not 16 characters (`tests/crypto-fuzz.test.ts`, `tests/cardDashboardHandler.test.ts`). |
| B2-R2 | low (B2 review B2-2) | `decodeFallbackAddress` encoded the address with bech32's 90-character default, so a checksum-valid invoice with a long tag 9 threw and `GET /api/decode` answered 500. | **Fixed in B2b** (commit `96e42da`). |
| B2-R3 | low (oracle; B2 review B2-3) | Feature-bit numbers and names were the Worker's own reading of the published bit strings. The review read BOLT 9 numbering as offset by the end padding. | **Closed in B2b** (commit `dc5a9e7`): seven `bolt11-cli`-encoded vectors and LDK's invoice show the numbering was already right and the padding reading wrong; the code change is one BOLT 9 flag name (bits 24/25). |
| B2-R4 | low (docs; B2 review B2-4) | The matrix did not name the code that consumes the decoder. | **Closed in B2b**: "BOLT 11 consumers" under B.5. |
| B2-R5 | low (test; B2 review B2-5) | Only the disagreeing tag-19 case was tested, so a decoder that never validates an explicit payee would have passed. | **Closed in B2b** (commit `76095a8`): test only; the `bolt11-cli`-encoded invoice passes on the B2 code. |
| B2-N1 | low (test; B2 review checklist item 3) | The `ISSUER_KEY`-only negative for issuer `...02` also changed the UID, so it did not isolate the issuer-key rule. | **Closed in B2b** (commit `d9edb67`): test only. |

### B.8 Limits

- AN12196 publishes only the truncated SDMMAC for Tables 5 and 6. The untruncated CMAC for Table 5 is not a published value and is never asserted as one.
- Counter boundaries (row 20) at unit tier run against the in-memory DO mock (`tests/conformance/counterBoundaries.test.ts`). The real Durable Object oracle for the strictly-increasing counter rule is the DO-tier test `tests/do/cardReplayDO.real.test.ts` ("counter check > rejects replayed counter").
- The UID-less 0x40 layout (row 18) has no published vector; bolty-rs is its only producer of `c`.
- No producer outside this repository has a per-card key table: rows 28-29 are pinned on an independently built tap, not on another implementation. The per-card keys are read from `utils/generatedKeyData.js` at run time; the fixtures hold none of them.
- `generateFakeBolt11` is now verified against an independent BOLT 11 signature check (`hrp || zero-padded data part`, single SHA-256, `{ prehash: false }`) in `bolt11PublishedKat.test.ts`.
- Defect injection mutates `node_modules/@ntag424/crypto/dist` only. Tracked Worker code (`boltCardHelper.ts`, `keygenerator.ts`, `utils/bolt11.ts`) is not mutated; its defects are reached through the published vectors and boundary tests instead.
- The pre-existing crypto suite was measured only against the 21 mutants and only in five files (`cryptoutils`, `ntag424Vectors`, `keyDerivationSpec.conformance`, `crypto-fuzz`, `sdm-simulator`); "survived" means those five files, not the whole unit tier.
- The Rust producer builds against `bolty-core` (GPL-3.0-or-later). It is a build-time tool linked by path; nothing of it is vendored or shipped. Owner decision whether that is acceptable long term.
- Fixtures embed host paths and commit hashes of the generating machine; they are provenance, not inputs.
- Feature-bit names are only partly oracular: python-bolt11 2.2.0 and the Worker's `FEATURES` table each know a part of BOLT 9. Where python-bolt11 prints `extra_<n>` the oracle pins the bit number only, and a bit the Worker has no name for is printed as `unknown_bit_<n>`.
- `bolt11-cli encode` omits the payment-metadata flag (bits 48/49) unless the invoice carries metadata, so no `bolt11-cli`-encoded vector carries bit 49.
- The B2b review follow-ups were verified by tests run against the in-memory DO mock at the HTTP boundary; the Durable Object tier was not extended for them.
- `npm run lint` passes at the B2b tip (the `build-info` audit finds a build-time revision stamp), so the review's lint-red remark for `f5e57f3` does not apply to this branch.

Evidence: `/root/handoffs/boltcard-campaign-2026-12/evidence/B/` (B1, and the `b2b-*` logs of B2b) and `/root/handoffs/boltcard-campaign-2026-12/evidence/B2/` (B2).
