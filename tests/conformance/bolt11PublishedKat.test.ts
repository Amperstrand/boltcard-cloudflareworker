/**
 * BOLT 11 decoding against invoices this repository did not make.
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
 *     data and of its SHA-256.
 *   - bitcoinjs/bolt11 README: a signed invoice with bitcoinjs's own decoded
 *     fields.
 *
 * All BOLT 11 examples are signed by one key, which the spec prints: a decoder
 * that hashes the signed data as BOLT 11 prescribes recovers that key from
 * every one of them. (Checked in session with noble: the public key of the
 * scalar the spec prints is that key.)
 *
 * Tests marked KNOWN DEFECT pin behaviour that differs from the published
 * values (findings B-F9, B-F10, B-F11 in ORACLE-MATRIX.md). Production code
 * is outside this unit's ownership; whoever fixes the decoder flips those
 * expectations - they fail on purpose the moment the fix lands.
 */
import { describe, expect, it } from "vitest";
import { decodeBolt11, decodeBolt11Amount } from "../../utils/bolt11.js";
import published from "./fixtures/published.json";

const README = published.bolt11.bitcoinjs_readme;
const SPEC = published.bolt11.bolt11_spec;
const PAYEE = SPEC.signing_public_key;

function decode(invoice: string) {
  const result = decodeBolt11(invoice);
  if (!result.ok) throw new Error(result.error);
  return result;
}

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

  it("KNOWN DEFECT (B-F9): expire_time 3600 is reported as 28", () => {
    // readTagInt repacks the 5-bit words into bytes and drops the bits left
    // over: 3600 = [3, 16, 16] -> 0b00011100 -> 28. The reported value is
    // never above the true one, and never right above 31.
    expect(d.expiry).toBe(28);
    expect(d.expiresAt).not.toBe("2017-06-01T11:57:38.000Z");
  });

  it("KNOWN DEFECT (B-F10): the payee recovered from the signature is not the published node key", () => {
    // The signed message drops the zero padding to a byte boundary that BOLT
    // 11 prescribes, so the hash is of other data and another key is
    // recovered. signatureValid is then true by construction: the key is
    // recovered from the very signature it is checked against.
    expect(d.signatureValid).toBe(true);
    expect(d.payee).not.toBe(README.payee_node_key);
    expect(d.payee).toBe("02c7123f05f48e90c1e7956668bf4e5305fb624752e77db0a687e5482bc2acd8f1");
  });

  it("KNOWN DEFECT (B-F11): the fallback address (tag 9) is read as features, the features field (tag 5) is unknown", () => {
    expect(d.rawTags).toEqual(expect.arrayContaining([expect.objectContaining({ code: 9, name: "features" })]));
    expect(d.rawTags).toEqual(expect.arrayContaining([expect.objectContaining({ code: 5, name: "unknown_tag_5", value: "0800" })]));
    expect(d.tags.features).toHaveLength(75);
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

  it("KNOWN DEFECT (B-F9): expiry 60 is reported as 15", () => {
    // 60 = [1, 28] -> 0b00001111 -> 15
    expect(decode(SPEC.coffee.invoice).expiry).toBe(15);
  });

  it("KNOWN DEFECT (B-F11): the features field b100000100000000 (tag 5) is not decoded", () => {
    const d = decode(SPEC.coffee.invoice);
    expect(d.tags.features).toBeUndefined();
    expect(d.rawTags).toEqual(expect.arrayContaining([expect.objectContaining({ code: 5, name: "unknown_tag_5", value: "82" })]));
  });

  it.each(SPEC_INVOICES)("KNOWN DEFECT (B-F10): %s: the recovered payee is not the key that signed every spec example", (_name, example) => {
    expect(decode(example.invoice).payee).not.toBe(PAYEE);
  });
});
