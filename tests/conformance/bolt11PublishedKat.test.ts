/**
 * BOLT 11 decoding and signing against invoices this repository did not make.
 *
 * The pre-existing tests (tests/bolt11.test.ts, tests/bolt11Decode.test.ts)
 * decode only invoices written by the Worker's own generateFakeBolt11. An
 * encoder and a decoder written together agree with each other, whether or
 * not either follows BOLT 11. Here the invoices and every expected field are
 * lifted, by script, from two published sources (fixtures/published.json,
 * section `bolt11`):
 *
 *   - BOLT 11 "Examples" (lightning-rfc 11-payment-encoding.md): signed
 *     invoices with their field-by-field breakdown, the hex of the signed
 *     data (prefix + zero-padded data part) and its SHA-256.
 *   - bitcoinjs/bolt11 README: a signed invoice with bitcoinjs's own decoded
 *     fields.
 *
 * All five published invoices are signed by one key, which the spec prints:
 * hashing `hrp || zero-padded data part` with SHA-256 and verifying/recovering
 * without a second prehash recovers that exact key for every one of them.
 */
import { sha256 } from "@noble/hashes/sha2.js";
import { hmac } from "@noble/hashes/hmac.js";
import * as secp from "@noble/secp256k1";
import { bech32 } from "@scure/base";
import { describe, expect, it } from "vitest";
import { bytesToHex } from "../../cryptoutils.js";
import { decodeBolt11, decodeBolt11Amount, generateFakeBolt11 } from "../../utils/bolt11.js";
import published from "./fixtures/published.json";

secp.hashes.sha256 = sha256;
secp.hashes.hmacSha256 = (key: Uint8Array, data: Uint8Array) => hmac(sha256, key, data);

const README = published.bolt11.bitcoinjs_readme;
const SPEC = published.bolt11.bolt11_spec;
const PAYEE = SPEC.signing_public_key;

function decode(invoice: string) {
  const result = decodeBolt11(invoice);
  if (!result.ok) throw new Error(result.error);
  return result;
}

function fiveBitToBytesPadded(words: number[]): Uint8Array {
  let acc = 0;
  let bits = 0;
  const out: number[] = [];
  for (const w of words) {
    acc = (acc << 5) | w;
    bits += 5;
    while (bits >= 8) {
      bits -= 8;
      out.push((acc >> bits) & 0xff);
    }
  }
  if (bits > 0) {
    out.push((acc << (8 - bits)) & 0xff);
  }
  return new Uint8Array(out);
}

const CLN_TAG19 = {
  invoice: "lnbc500n1pvjluezsp5zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zygspp5qqqsyqcyq5rqwzqfqqqsyqcyq5rqwzqfqqqsyqcyq5rqwzqfqypqdqlv4u8qmrfvd5hgttsv9uk2efdw3jhxaqnp4q0n326hr8v9zprg8gsvezcch06gfaqqhde2aj730yg0durunfhv66cqpjjn5f092ncxm09a366l04yj6ch52xfnuvlk8nnw5mwc8s0fj603usfcc93fdqcsx547z3sldv8lu0e09avm2y8wtf5cd3gnknsd2ln5cpxvczcm",
  payee: "03e7156ae33b0a208d0744199163177e909e80176e55d97a2f221ede0f934dd9ad",
  payment_hash: "0001020304050607080900010203040506070809000102030405060708090102",
  payment_secret: "11".repeat(32),
  description: "explicit-payee-test",
  min_final_cltv_expiry: 18,
  expiry: 3600,
  timestamp: 1496314658,
  amount_msat: 50000,
};

const SPEC_INVOICES = [
  ["coffee, expiry 60 s", SPEC.coffee],
  ["hashed description", SPEC.hashed_description],
  ["P2WPKH fallback address", SPEC.p2wpkh_fallback],
  ["the same in upper case", SPEC.upper_case],
] as const;

describe("bitcoinjs/bolt11 README invoice", () => {
  const d = decode(README.invoice);

  it("decodes: mainnet, 2 000 000 msat, signed 2017-06-01T10:57:38Z", () => {
    expect(d.network).toBe("mainnet");
    expect(d.amountMsat).toBe(README.millisatoshis);
    expect(decodeBolt11Amount(README.invoice)).toBe(README.millisatoshis);
    expect(d.timestamp).toBe(README.timestamp);
    expect(d.timestampISO).toBe("2017-06-01T10:57:38.000Z");
  });

  it("payment_hash, payment_secret, tag 23 and min_final_cltv_expiry = 9 equal the published fields", () => {
    expect(d.tags.payment_hash).toBe(README.payment_hash);
    expect(d.tags.payment_secret).toBe(README.payment_secret);
    expect(d.tags.min_final_cltv_expiry).toBe(README.min_final_cltv_expiry);
    expect(d.rawTags).toEqual(expect.arrayContaining([expect.objectContaining({ code: 23, value: README.tag_23 })]));
  });

  it("decodes expire_time 3600 from 5-bit base-32 words", () => {
    expect(d.expiry).toBe(README.expire_time);
    expect(d.expiresAt).toBe("2017-06-01T11:57:38.000Z");
  });

  it("recovers the published signing key and validates the signature", () => {
    expect(d.signatureValid).toBe(true);
    expect(d.payee).toBe(README.payee_node_key);
  });

  it("decodes tag 9 as fallback_address and tag 5 as features", () => {
    expect(d.tags.fallback_address).toBe(README.fallback_address);
    expect(d.rawTags).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: 9, name: "fallback_address", value: README.fallback_address }),
      ]),
    );
    expect(d.tags.features).toEqual([
      expect.objectContaining({ bit: 15, name: "payment_secret" }),
    ]);
    expect(d.rawTags).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: 5, name: "features", value: ["payment_secret"] }),
      ]),
    );
  });
});

describe("BOLT 11 spec examples", () => {
  it.each(SPEC_INVOICES)("%s: amount, timestamp, payment_hash", (_name, example) => {
    const d = decode(example.invoice);
    expect(d.network).toBe("mainnet");
    expect(d.amountMsat).toBe(example.millisatoshis);
    expect(decodeBolt11Amount(example.invoice)).toBe(example.millisatoshis);
    expect(d.timestamp).toBe(example.timestamp);
    expect(d.tags.payment_hash).toBe(example.payment_hash);
  });

  it("coffee: description, payment_secret", () => {
    const d = decode(SPEC.coffee.invoice);
    expect(d.tags.description).toBe(SPEC.coffee.description);
    expect(d.tags.payment_secret).toBe(SPEC.coffee.payment_secret);
  });

  it("coffee: signed message is 104 bytes (prefix + zero-padded data part) matching published SHA-256", () => {
    const decoded = bech32.decode(SPEC.coffee.invoice, SPEC.coffee.invoice.length);
    const dataWords = decoded.words.slice(0, -104);
    const hrpBytes = new TextEncoder().encode(decoded.prefix);
    const dataBytes = fiveBitToBytesPadded(dataWords);
    const msg = new Uint8Array(hrpBytes.length + dataBytes.length);
    msg.set(hrpBytes, 0);
    msg.set(dataBytes, hrpBytes.length);
    expect(msg.length).toBe(SPEC.coffee.signed_data_length);
    expect(bytesToHex(sha256(msg))).toBe(SPEC.coffee.signed_data_sha256);
  });

  it("hashed description: tag 23 carries the published hash", () => {
    expect(decode(SPEC.hashed_description.invoice).rawTags).toEqual(
      expect.arrayContaining([expect.objectContaining({ code: 23, value: SPEC.hashed_description.description_hash })]),
    );
  });

  it("upper case is accepted (BIP 173) and reads like the lower-case invoice", () => {
    const d = decode(SPEC.upper_case.invoice);
    expect(d.tags.description).toBe(SPEC.upper_case.description);
    expect(d.hrp).toBe("lnbc25m");
  });

  it("coffee: decodes expiry 60 from 5-bit base-32 words", () => {
    expect(decode(SPEC.coffee.invoice).expiry).toBe(SPEC.coffee.expiry);
  });

  it("coffee: decodes tag 5 features b100000100000000 (bits 8 and 14)", () => {
    const d = decode(SPEC.coffee.invoice);
    expect(d.tags.features).toEqual([
      { bit: 8, name: "var_onion_optin" },
      { bit: 14, name: "payment_secret" },
    ]);
    expect(d.rawTags).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: 5, name: "features", value: ["var_onion_optin", "payment_secret"] }),
      ]),
    );
  });

  it("P2WPKH fallback: decodes tag 9 fallback_address", () => {
    const d = decode(SPEC.p2wpkh_fallback.invoice);
    expect(d.tags.fallback_address).toBe(SPEC.p2wpkh_fallback.fallback_address);
    expect(d.rawTags).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: 9, name: "fallback_address", value: SPEC.p2wpkh_fallback.fallback_address }),
      ]),
    );
  });

  it.each(SPEC_INVOICES)("%s: recovers the published signing key and validates the signature", (_name, example) => {
    const d = decode(example.invoice);
    expect(d.signatureValid).toBe(true);
    expect(d.payee).toBe(PAYEE);
  });

  it("generateFakeBolt11 signs hrp || zero-padded data part with single SHA-256 (independent BOLT 11 verify)", () => {
    const inv = generateFakeBolt11(25000, { description: "conformance check" });
    const decoded = bech32.decode(inv, inv.length);
    const dataWords = decoded.words.slice(0, -104);
    const sigWords = decoded.words.slice(-104);
    const hrpBytes = new TextEncoder().encode(decoded.prefix);
    const dataBytes = fiveBitToBytesPadded(dataWords);
    const msg = new Uint8Array(hrpBytes.length + dataBytes.length);
    msg.set(hrpBytes, 0);
    msg.set(dataBytes, hrpBytes.length);
    const msgHash = sha256(msg);

    let acc = 0;
    let bits = 0;
    const sigBytesArr: number[] = [];
    for (const w of sigWords) {
      acc = (acc << 5) | w;
      bits += 5;
      while (bits >= 8) {
        bits -= 8;
        sigBytesArr.push((acc >> bits) & 0xff);
      }
    }
    const sigBytes = new Uint8Array(sigBytesArr);
    const recoveredSig = new Uint8Array(65);
    recoveredSig[0] = sigBytes[64]!;
    recoveredSig.set(sigBytes.slice(0, 64), 1);
    const recoveredPubkey = secp.recoverPublicKey(recoveredSig, msgHash, { prehash: false });
    expect(secp.verify(sigBytes.slice(0, 64), msgHash, recoveredPubkey, { prehash: false })).toBe(true);

    const d = decode(inv);
    expect(d.signatureValid).toBe(true);
    expect(d.payee).toBe(bytesToHex(recoveredPubkey));
    expect(d.expiry).toBe(3600);
    expect(d.tags.features).toEqual([
      { bit: 8, name: "var_onion_optin" },
      { bit: 14, name: "payment_secret" },
    ]);
  });

  it("rejects signature when explicit n (tag 19) payee pubkey disagrees with signer", () => {
    const decoded = bech32.decode(SPEC.coffee.invoice, SPEC.coffee.invoice.length);
    const dataWords = decoded.words.slice(0, -104);
    const sigWords = decoded.words.slice(-104);
    const wrongPayee = new Uint8Array(33);
    wrongPayee[0] = 0x02;
    wrongPayee[32] = 0x01;
    let acc = 0;
    let bits = 0;
    const payeeWords: number[] = [];
    for (const b of wrongPayee) {
      acc = (acc << 8) | b;
      bits += 8;
      while (bits >= 5) {
        bits -= 5;
        payeeWords.push((acc >> bits) & 0x1f);
      }
    }
    if (bits > 0) payeeWords.push((acc << (5 - bits)) & 0x1f);
    const nTag = [19, (payeeWords.length >> 5) & 0x1f, payeeWords.length & 0x1f, ...payeeWords];
    const forged = bech32.encode(decoded.prefix, [...dataWords, ...nTag, ...sigWords], 1024);
    const d = decode(forged);
    expect(d.signatureValid).toBe(false);
  });

  it("accepts a matching explicit n (tag 19): signatureValid true, payee equals tag 19 (invoice encoded and decoded by Core Lightning bolt11-cli v26.06.6)", () => {
    const d = decode(CLN_TAG19.invoice);
    expect(d.tags.payee).toBe(CLN_TAG19.payee);
    expect(d.signatureValid).toBe(true);
    expect(d.payee).toBe(CLN_TAG19.payee);
    expect(d.amountMsat).toBe(CLN_TAG19.amount_msat);
    expect(d.timestamp).toBe(CLN_TAG19.timestamp);
    expect(d.expiry).toBe(CLN_TAG19.expiry);
    expect(d.tags.payment_hash).toBe(CLN_TAG19.payment_hash);
    expect(d.tags.payment_secret).toBe(CLN_TAG19.payment_secret);
    expect(d.tags.description).toBe(CLN_TAG19.description);
    expect(d.tags.min_final_cltv_expiry).toBe(CLN_TAG19.min_final_cltv_expiry);
  });

  it.each([
    ["witness v0 (bech32)", 0],
    ["witness v1 (bech32m)", 1],
  ])("decodes a crafted invoice with an oversized tag 9 (%s, >90 chars) without throwing", (_label, witnessVersion) => {
    const decoded = bech32.decode(SPEC.coffee.invoice, SPEC.coffee.invoice.length);
    const dataWords = decoded.words.slice(0, -104);
    const sigWords = decoded.words.slice(-104);
    const oversizedWords = [witnessVersion, ...new Array<number>(89).fill(0)];
    const fTag = [9, (oversizedWords.length >> 5) & 0x1f, oversizedWords.length & 0x1f, ...oversizedWords];
    const crafted = bech32.encode(decoded.prefix, [...dataWords, ...fTag, ...sigWords], 2048);

    const result = decodeBolt11(crafted);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(typeof result.tags.fallback_address).toBe("string");
    expect((result.tags.fallback_address as string).startsWith("bc1")).toBe(true);
  });
});
