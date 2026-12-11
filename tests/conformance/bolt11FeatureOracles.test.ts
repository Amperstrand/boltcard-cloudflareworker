/**
 * BOLT 11 tag 5 (features): bit numbers and names against decoders that do
 * not live in this repository.
 *
 * Review B2-3 objected that `bolt11PublishedKat.test.ts` asserted the Worker's
 * own reading of the feature bits: the spec examples print only the bit string
 * (`b100000100000000`), never a bit number or a name.
 * `fixtures/bolt11-oracles.json` is written by `generators/bolt11_oracles.py`
 * from three outside implementations:
 *
 *   - Core Lightning `bolt11-cli` encoded every invoice and prints the bit numbers
 *   - `python-bolt11` prints each flag name and whether it is required (even
 *     bit) or supported (odd bit); flags it does not know are `extra_<bit / 2>`
 *   - LDK's unit test states "Feature bits 9, 15, and 99 are set" for its invoice
 *
 * BOLT 11 numbers the field big-endian with bit 0 the least significant bit,
 * which is the last bit of the last 5-bit word. The vectors are 2, 3, 4, 5, 6
 * and 13 bytes long, so every padding count from 0 to 4 bits is met.
 */
import { describe, expect, it } from "vitest";
import { decodeBolt11 } from "../../utils/bolt11.js";
import oracles from "./fixtures/bolt11-oracles.json";

interface ClnDecode {
  features: number[];
  payee: string;
  amount_msat: number;
  expiry: number;
  timestamp: number;
}

interface FeatureVector {
  id: string;
  bytes_hex: string;
  set_bits: number[];
  invoice: string;
  cln: ClnDecode;
  python_features: Record<string, string>;
}

const fixture = oracles as unknown as {
  feature_vectors: FeatureVector[];
  ldk_invoice: {
    invoice: string;
    comment_bits: number[];
    from_le_bytes: number[];
    cln: ClnDecode;
    python_features: Record<string, string>;
  };
};

const sorted = (values: number[]) => [...values].sort((a, b) => a - b);

function decoded(invoice: string) {
  const result = decodeBolt11(invoice);
  if (!result.ok) throw new Error(result.error);
  const features = result.tags.features as Array<{ bit: number; name: string }>;
  const rawHex = result.rawTags.find((tag) => tag.code === 5)?.rawHex ?? "";
  return { result, features, bits: sorted(features.map((f) => f.bit)), rawHex };
}

function expectPythonAgrees(features: Array<{ bit: number; name: string }>, pythonFeatures: Record<string, string>) {
  const pythonKeys = Object.keys(pythonFeatures);
  for (const key of pythonKeys) {
    if (key.startsWith("extra_")) {
      const half = Number(key.slice("extra_".length));
      expect(features.some((f) => Math.floor(f.bit / 2) === half), key).toBe(true);
      continue;
    }
    const named = features.filter((f) => f.name === key);
    expect(named.length, key).toBeGreaterThan(0);
    const wantedParity = pythonFeatures[key] === "required" ? 0 : 1;
    expect(named.some((f) => f.bit % 2 === wantedParity), `${key} ${pythonFeatures[key]}`).toBe(true);
  }
  for (const f of features) {
    const mapped = pythonKeys.includes(f.name) || pythonKeys.includes(`extra_${Math.floor(f.bit / 2)}`);
    expect(mapped, `bit ${f.bit} (${f.name}) has no python-bolt11 counterpart`).toBe(true);
  }
}

function expectDecodedLikeCln(invoice: string, cln: ClnDecode) {
  const { result } = decoded(invoice);
  expect(result.signatureValid).toBe(true);
  expect(result.payee).toBe(cln.payee);
  expect(result.amountMsat).toBe(cln.amount_msat);
  expect(result.timestamp).toBe(cln.timestamp);
  expect(result.expiry).toBe(cln.expiry);
}

describe("BOLT 11 tag 5 feature bits against independent decoders", () => {
  it("the fixture covers every end-padding count from 0 to 4 bits", () => {
    const paddings = fixture.feature_vectors.map((v) => ((v.bytes_hex.length / 2) * 8) % 5);
    expect(sorted([...new Set(paddings)])).toEqual([0, 1, 2, 3, 4]);
  });

  it.each(fixture.feature_vectors.map((v) => [v.id, v] as const))(
    "%s: bit numbers equal Core Lightning's decode and the BOLT 9 numbering of the byte vector",
    (_id, vector) => {
      const { bits, rawHex } = decoded(vector.invoice);
      expect(bits).toEqual(sorted(vector.set_bits));
      expect(bits).toEqual(sorted(vector.cln.features));
      expect(BigInt(`0x${rawHex}`)).toBe(BigInt(`0x${vector.bytes_hex}`));
    },
  );

  it.each(fixture.feature_vectors.map((v) => [v.id, v] as const))(
    "%s: every feature name and required/supported level agrees with python-bolt11",
    (_id, vector) => {
      expectPythonAgrees(decoded(vector.invoice).features, vector.python_features);
    },
  );

  it.each(fixture.feature_vectors.map((v) => [v.id, v] as const))(
    "%s: the Worker validates Core Lightning's signature and decodes the fields CLN prints",
    (_id, vector) => {
      expectDecodedLikeCln(vector.invoice, vector.cln);
    },
  );

  it("LDK's published invoice carries bits 9, 15 and 99 (its unit test says so; CLN agrees)", () => {
    const ldk = fixture.ldk_invoice;
    const { bits, rawHex } = decoded(ldk.invoice);
    expect(bits).toEqual(sorted(ldk.comment_bits));
    expect(bits).toEqual(sorted(ldk.cln.features));
    const bigEndian = [...ldk.from_le_bytes].reverse().map((b) => b.toString(16).padStart(2, "0")).join("");
    expect(rawHex).toBe(bigEndian);
    expectPythonAgrees(decoded(ldk.invoice).features, ldk.python_features);
    expectDecodedLikeCln(ldk.invoice, ldk.cln);
  });
});
