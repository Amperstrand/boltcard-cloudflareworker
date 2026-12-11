# B - Conformance oracle matrix (unit B1)

Scope: the card-tap crypto of this Worker - `p` decrypt, `c` CMAC, deterministic
key derivation, counter rule - and its BOLT 11 decoder, held against constants
printed by primary documents and against implementations that do not live in
this repository.

Suite: `tests/conformance/**` (7 test files, **240 tests, all passing**, plus
one intentionally skipped emit-mode hook). Whole unit tier at commit `20528ed`:
**2536 passed / 1 skipped** (109 files), `npm run lint` and `npm run typecheck`
clean. Base of the lane: `f6c4cbefb62a56f194cacdb9d4f78d6ebe8f9e9d`.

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
| ntag424-vectors | vendored `tests/conformance/ntag424-vectors/`, upstream commit `3c35b1ead9cd560bd7f526c943706c2b2e8d8ebd` (see LOCK), `vectors.json` sha256 `522cab963c3f7db1ab9249c0d4e207b43abc0b4061323fd5c55755959a4ff65f` | byte-identical before and after this unit; consumed by the pre-existing `tests/ntag424Vectors.test.ts` |

### B.2 Producers (all executed, zero disagreements)

| Producer | Implementation | Provenance recorded in `fixtures/cross-language.json` |
|---|---|---|
| python | `tests/conformance/generators/oracle_cryptography.py` (Python `cryptography` 50.0.2, OpenSSL) | Python 3.12.3 |
| sunpy | `boltcard-rig/sun.py` (pycryptodome 3.20.0) | sha256 `93ef6c7516eb1333e6cf687d0aa8fea5973daea6ccf68addc272b8b6dbb56813` |
| bolty | the real `bolty-core` crate (`picc.rs`, `derivation.rs`), RustCrypto aes 0.9.1 / cmac 0.8.0 | bolty-rs `476ac34693958e31563c0445ccc08970df99e176`, rustc 1.99.0, licence GPL-3.0-or-later |
| go | boltcard reference `crypto/crypto.go` copied verbatim + `github.com/aead/cmac` at the reference's pin | crypto.go sha256 `2cd8fabb880b5b94cc61107a81c97631b94e77f8afc2d0cd316c14ab366a803a`, go1.22.2, reference licence MIT |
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
| 16 | `c` of 16 characters with a non-hex character | **500** | | | rejects | rejects | rejects | rejects | **DEFECT** | `sunNegatives.test.ts` "KNOWN DEFECT"; finding B-F1 |
| 17 | All-zero PICC block | rejects | generates | generates | accepts | accepts | accepts | accepts | DEVIATION | finding B-F4 |
| 18 | UID-less 0x40 PICC layout | rejects (400) | N/A | N/A | not modelled | rejects | accepts | rejects | DEVIATION | `crossLanguage.test.ts`, `sunNegatives.test.ts`; no published vector exists |
| 19 | AN12196's own URL shape (`…&cmac=`) | no window | | | | | | | not expressible | `publishedKat.test.ts`; finding B-F6 |
| 20 | Counter rule: no stored counter or strictly greater; equal and lower are replays; **no wrap** | pinned | | | | | | | AGREE (characterisation) | `counterBoundaries.test.ts`; DETERMINISTIC.md step 10; finding B-F7 |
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
| 31 | BOLT 11 `x` expiry 3600 and 60 on published invoices | **28 and 15** | | | | | | | **DEFECT** | finding B-F9 |
| 32 | BOLT 11 payee recovered from the signature | **another key** | | | | | | | **DEFECT** | finding B-F10 |
| 33 | BOLT 11 features (tag 5) and fallback address (tag 9) | **unknown / read as features** | | | | | | | **DEFECT** | finding B-F11 |

### B.4 Defect injection

`generators/defect_injection.py`, record in `evidence/B/defect-injection.json`
(raw log alongside in the campaign evidence directory). 19 single-defect
mutants in `node_modules/@ntag424/crypto/dist`; **19 / 19 killed by
`npx vitest run --maxWorkers=4 tests/conformance`**; restore verified by
SHA-256 for all five files. Run with the suite at 222 tests, before
`bolt11PublishedKat.test.ts` was added (that file does not touch
`@ntag424/crypto`).

| Mutant | Conformance suite | Pre-existing crypto tests |
|---|---|---|
| M01 SV2 flags byte, M02 counter order in SV2, M03 even-byte truncation, M05 `c` length check, M06 UID offset, M07 tag 0xC6, M08 counter order in PICC, M10 version endian, M11 K1 keyed by CardKey, M12 Rb, M13 padding position | killed | killed |
| M14 K1 diversified with the UID, M15 K0 with K2's domain tag, M16 UID written one byte late, M17 UID read from the tag byte, M18 CMAC subkey K2 from L, M19 hex decoder refusing upper-case letters (new in this pass) | killed | killed |
| **M04 MAC window ignored** | killed | **survived** |
| **M09 null-PICC guard removed** | killed | **survived** |

M05 is only killable because of the negative added for it (`neg-c-valid-with-suffix`): a verifier that drops the length check would otherwise accept a valid tag with trailing characters.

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
| BOLT 11 decode | `tests/bolt11.test.ts` (hand-written HRP prefixes from the unit table), `tests/bolt11Decode.test.ts` (round trip through the Worker's own encoder) | **self-referential** round trip + hand-derived constants | **weak** -> three defects found and pinned (B-F9 to B-F11); amount parsing was already right |
| BOLT 11 `signatureValid`, `isExpired`, `payee` consumers | none beyond the decoder page (`static/js/bolt11-decode.js`) | - | display only: no payment path reads these fields |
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

### B.7 Findings outside this unit's ownership

| Id | Severity | Finding | Recommended change |
|---|---|---|---|
| B-F1 | low (robustness) | `GET /?p=<valid>&c=<16 chars, one non-hex>` answers **500 `Internal error`**. `boltCardHelper.validateCmac` calls `@ntag424/crypto hexToBytes`, which throws; `handlers/lnurlwHandler.ts` does not catch it. A malformed `p` of the same class is answered 400 (`extractUIDAndCounter` catches). The tap is not accepted, so there is no payment impact. The same `validateCmac` call is made at `handlers/identifyCardHandler.ts:61`, `utils/cardMatching.ts:95,143`, `utils/validateCardTap.ts:69`; their callers were not audited. | Validate length and hex in `validateCmac` (or catch and return `cmac_validated: false`). Then `sunNegatives.test.ts` "neg-c-nonhex" fails on purpose - change its expectation to 400/403. |
| B-F2 | medium (test oracle) | `tests/crypto-fuzz.test.ts` lines 169, 182, 195, 610 assert `expect([200, 403, 400]).toContain(resp.status)` in tests named "HTTP rejects …": they pass when the tap is **accepted**. Consistently, the pre-existing crypto suite let mutants M04 and M09 through (B.4). | Replace with exact status assertions; `tests/conformance/sunNegatives.test.ts` has the exact contract for 22 inputs. |
| B-F3 | low (documentation) | AGENTS.md describes the crypto as "`aes-js` for AES-ECB/CMAC". On the Worker the production path is `@ntag424/crypto` (`cryptoutils.ts` is a pure re-export, built on `@noble/ciphers`). aes-js remains in the browser simulator, `tests/testHelpers.ts` and the virtual-card widget. The brief's "aes-js helper" was therefore read as: the shipped simulator. | Correct the two AGENTS.md lines. |
| B-F4 | information | The Worker rejects an all-zero PICC block; the Go reference, bolty-rs and sun.py accept it. The Worker is the stricter one and the guard carries no comment. | Keep; cite the reason in a comment at `decrypt.js` / the vendoring decision. |
| B-F5 | information (cross-repo) | The Worker accepts a MAC-windowed SUN (AN12196 Table 6 layout); the Go reference and bolty-rs implement no MAC window and reject such a card. | Raise with the lane owners of the reference and bolty-rs; no change here. |
| B-F6 | information | `buildMacWindowData` recognises only a `c=` parameter, so AN12196's own example URL (`…&cmac=`) cannot be verified through the request path; it is pinned at the primitive level only. | None; boltcard firmware uses `c=`. |
| B-F7 | low | DETERMINISTIC.md step 10 requires the counter to be strictly greater than the last one seen. The default posture records the replay and still answers 200 (deliberate, `REPLAY_ENFORCE` off); with the flag set the rule is enforced. The replay counter never wraps: after `0xFFFFFF` the card's next counter (0) is never greater than the stored one, so with `REPLAY_ENFORCE` every further tap is 409. | Document the operator action (re-provision) for a card that reaches the top of the range. |
| B-F8 | low (hardening) | Three page templates still emit third-party CDN script tags - `templates/bulkWipePage.ts:9` (qrcodejs), `templates/debugConsolePage.ts:187` (aes-js), `templates/virtualCardPage.ts:220,235` (aes-js, Tailwind) - and `static/js/virtual-card-sim.js:3` keeps a jsDelivr fallback loader, while the documented CSP is `script-src 'self'`. Read in source, not rendered in a browser. | Delete the CDN tags and the fallback; extend the lint to raw script tags. |
| B-F9 | medium (decoder correctness) | `utils/bolt11.ts` `readTagInt` (lines 257-268) repacks the tag's 5-bit words into bytes and drops the bits left over, so `expiry` and `min_final_cltv_expiry` are wrong whenever the field is not a whole number of bytes: the published values 3600 and 60 are reported as 28 and 15. The mis-read value is never above the true one. The Worker's own invoices carry a two-byte expiry and are not affected. | Read the integer from the 5-bit words. Then flip the two B-F9 expectations in `bolt11PublishedKat.test.ts`. |
| B-F10 | medium (decoder correctness) | The message hashed for the signature (`utils/bolt11.ts` lines 365-368, and the encoder at 197) drops the zero padding to a byte boundary that BOLT 11 prescribes. For every published invoice the Worker recovers a payee that is not the key that signed it, yet reports `signatureValid: true` (the key is recovered from the very signature it is checked against). Display only today: nothing but `/decode` reads `payee` or `signatureValid`. | Hash `hrp || zero-padded data part`; verify the recovered key equals the `n` field when present. Then flip the B-F10 expectations. |
| B-F11 | medium (decoder correctness) | `TAG_NAMES` maps 9 to `features`, but BOLT 11's tag 9 is the fallback address and the features field is tag 5 (mapped by neither the decoder nor AGENTS.md). A real invoice's fallback address is rendered as a feature list and its features field as `unknown_tag_5`. `generateFakeBolt11` writes its own features under tag 9 (line 178): self-consistent, not BOLT 11. Tag 23 is `h`, the description hash, named `purpose_hash` here. | Correct the tag table in decoder and encoder; rename tag 23; fix the AGENTS.md "Tag types" line. |
| B-F12 | low (type contract) | `extractUIDAndCounter` returns a refused decode as `{ error }` cast to `ExtractFailure`, with no `success` member although the type promises `success: false`. Every caller tests `!result.success`, so the absence is read as a refusal. | Return `{ success: false, error }` and drop the three casts. |

### B.8 Limits

- AN12196 publishes only the truncated SDMMAC for Tables 5 and 6. The untruncated CMAC for Table 5 is not a published value and is never asserted as one.
- Counter boundaries (row 20) at unit tier run against the in-memory DO mock. The real Durable Object's `/check` is exercised only by the DO tier (`tests/do/**`), which this unit does not own.
- The UID-less 0x40 layout (row 18) has no published vector; bolty-rs is its only producer of `c`.
- No producer outside this repository has a per-card key table: rows 28-29 are pinned on an independently built tap, not on another implementation. The per-card keys are read from `utils/generatedKeyData.js` at run time; the fixtures hold none of them.
- The BOLT 11 prose "data for signing" of the coffee example is 104 bytes long where the invoice's data part is 95 bytes, so it is not that invoice's signed data and is not used. B-F10 rests on the published signing key, which the published invoices do not yield under the Worker's decoder.
- `generateFakeBolt11` was not checked against an independent decoder (its invoices are consumed only by this Worker).
- Defect injection mutates `node_modules/@ntag424/crypto/dist` only. Tracked Worker code (`boltCardHelper.ts`, `keygenerator.ts`, `utils/bolt11.ts`) is not mutated; its defects are reached through the published vectors instead.
- The pre-existing crypto suite was measured only against the 19 mutants and only in five files (`cryptoutils`, `ntag424Vectors`, `keyDerivationSpec.conformance`, `crypto-fuzz`, `sdm-simulator`); "survived" means those five files, not the whole unit tier.
- The Rust producer builds against `bolty-core` (GPL-3.0-or-later). It is a build-time tool linked by path; nothing of it is vendored or shipped. Owner decision whether that is acceptable long term.
- Fixtures embed host paths and commit hashes of the generating machine; they are provenance, not inputs.

Evidence: `/root/handoffs/boltcard-campaign-2026-12/evidence/B/`
(`conformance-*.log`, `unit-tier-*.log`, `lint-*.log`, `regenerate-*.log`,
`defect-injection*.log`, `defect-injection.json`).
