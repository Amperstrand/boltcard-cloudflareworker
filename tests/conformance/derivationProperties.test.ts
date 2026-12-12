/**
 * Structural properties of the deterministic key derivation.
 *
 * DETERMINISTIC.md publishes one vector (one UID, one version 1). These tests
 * pin what that single vector cannot show: which inputs each key depends on
 * and how the version is encoded. The formulas are the published ones
 * (boltcard/boltcard docs/DETERMINISTIC.md, "Keys generation"), PRF = CMAC:
 *
 *   CardKey = PRF(IssuerKey, '2d003f75' || UID || Version)   Version = 4 bytes, little-endian
 *   K1      = PRF(IssuerKey, '2d003f77')                      keyed by IssuerKey, not CardKey
 *   ID      = PRF(IssuerKey, '2d003f7b' || UID)
 *   K0/K2/K3/K4 = PRF(CardKey, '2d003f76' / '78' / '79' / '7a')
 *
 * Expectations come from the formula evaluated with the aes-js CMAC of
 * helpers/aesjsCmac.ts (a different AES and a different CMAC than
 * @ntag424/crypto, itself pinned to RFC 4493 in publishedKat.test.ts) and
 * from the published K1 and ID, which - by the formulas - hold for every card
 * of the test vector's issuer.
 */
import { describe, expect, it } from "vitest";
import { bytesToHex, hexToBytes } from "../../cryptoutils.js";
import published from "./fixtures/published.json";
import { derive, ISSUER_KEY, workerSun, workerVerify, type DerivationKeys } from "./helpers/workerProducer.js";
import { aesjsCmac } from "./helpers/aesjsCmac.js";
import cases from "./fixtures/cases.json";

const TAG = {
  card_key: "2d003f75",
  k0: "2d003f76",
  k1: "2d003f77",
  k2: "2d003f78",
  k3: "2d003f79",
  k4: "2d003f7a",
  card_id: "2d003f7b",
} as const;

const cat = (...parts: Uint8Array[]): Uint8Array => {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
};

/** DETERMINISTIC.md "Keys generation", evaluated on the aes-js CMAC. `littleEndian = false` is the one deliberate mis-encoding. */
function specDerivation(uidHex: string, issuerHex: string, version: number, littleEndian = true): DerivationKeys {
  const issuer = hexToBytes(issuerHex);
  const uid = hexToBytes(uidHex);
  const versionBytes = new Uint8Array(4);
  new DataView(versionBytes.buffer).setUint32(0, version, littleEndian);
  const prf = (key: Uint8Array, ...message: Uint8Array[]): string => bytesToHex(aesjsCmac(cat(...message), key));
  const cardKey = prf(issuer, hexToBytes(TAG.card_key), uid, versionBytes);
  const under = (key: string, tag: string): string => prf(hexToBytes(key), hexToBytes(tag));
  return {
    card_key: cardKey,
    k0: under(cardKey, TAG.k0),
    k1: under(issuerHex, TAG.k1),
    k2: under(cardKey, TAG.k2),
    k3: under(cardKey, TAG.k3),
    k4: under(cardKey, TAG.k4),
    card_id: prf(issuer, hexToBytes(TAG.card_id), uid),
  };
}

const VECTOR = published.deterministic_md;
const LANE_B_UID = "04b20000000001";
const jobs = cases.derivations;
const live = new Map(jobs.map((job) => [job.id, derive(job.id, job.issuer_key, job.uid, job.version)] as const));
const laneBVersions = jobs.filter((job) => job.uid === "04b20000000001" && job.issuer_key === "00000000000000000000000000000001");
const ROTATING = ["card_key", "k0", "k2", "k3", "k4"] as const;

describe("deterministic derivation matches the published formula on every case", () => {
  it.each(jobs.map((job) => job.id))("%s: the Worker equals the formula on an independent CMAC", (id) => {
    const job = jobs.find((entry) => entry.id === id)!;
    expect(live.get(id)).toEqual(specDerivation(job.uid, job.issuer_key, job.version));
  });
});

describe("K1 is keyed by the IssuerKey alone", () => {
  it("every card of the test vector's issuer has the published K1, whatever its UID or version", () => {
    for (const job of jobs.filter((entry) => entry.issuer_key === VECTOR.issuer_key)) {
      expect(live.get(job.id)!.k1, job.id).toBe(VECTOR.k1);
    }
  });

  it("K1 changes with the issuer key and follows the issuer, not the card", () => {
    const other = jobs.find((entry) => entry.issuer_key !== VECTOR.issuer_key)!;
    expect(live.get(other.id)!.k1).not.toBe(VECTOR.k1);
    expect(live.get(other.id)!.k1).toBe(bytesToHex(aesjsCmac(hexToBytes(TAG.k1), hexToBytes(other.issuer_key))));
    // K1 has no UID input: under that issuer the published UID gets the same K1.
    expect(specDerivation(VECTOR.uid, other.issuer_key, 1).k1).toBe(live.get(other.id)!.k1);
  });
});

describe("ID is keyed by the IssuerKey and takes the UID only", () => {
  it("the published ID holds for the published UID at every version", () => {
    for (const job of jobs.filter((entry) => entry.uid === VECTOR.uid && entry.issuer_key === VECTOR.issuer_key)) {
      expect(live.get(job.id)!.card_id, job.id).toBe(VECTOR.id);
    }
  });

  it("ID differs between UIDs of one issuer", () => {
    const ofIssuer = jobs.filter((job) => job.issuer_key === VECTOR.issuer_key);
    const ids = ofIssuer.map((job) => live.get(job.id)!.card_id);
    expect(new Set(ids).size).toBe(new Set(ofIssuer.map((job) => job.uid)).size);
  });
});

describe("a version advance rotates the CardKey family and nothing else", () => {
  it("cases.json covers byte, 16-bit and 32-bit boundaries of the version", () => {
    expect(laneBVersions.map((job) => job.version)).toEqual([0, 1, 2, 255, 256, 65536, 0x01020304]);
  });

  it("CardKey, K0, K2, K3 and K4 are pairwise distinct across all versions", () => {
    for (const name of ROTATING) {
      const values = laneBVersions.map((job) => live.get(job.id)![name]);
      expect(new Set(values).size, name).toBe(values.length);
    }
  });

  it("K1 and ID do not move on a version advance", () => {
    for (const name of ["k1", "card_id"] as const) {
      expect(new Set(laneBVersions.map((job) => live.get(job.id)![name])).size, name).toBe(1);
    }
  });

  it("a tap signed under one version does not verify under another version's K2, in either direction", () => {
    const keysAt = (version: number): DerivationKeys => live.get(laneBVersions.find((job) => job.version === version)!.id)!;
    for (const [from, to] of [[1, 2], [2, 1], [255, 256], [0, 0x01020304]] as const) {
      const signed = keysAt(from);
      const tap = workerSun({ id: `v${from}`, uid: LANE_B_UID, counter: 1, issuerKey: ISSUER_KEY, version: from, k1: signed.k1, k2: signed.k2, windowHex: "" });
      const checked = keysAt(to);
      expect(workerVerify({ id: `v${from}`, k1: checked.k1, k2: checked.k2, p: tap.p, c: tap.c }).ok, `signed at ${from}, checked at ${to}`).toBe(false);
    }
  });
});

describe("the version is encoded as 4 little-endian bytes", () => {
  it.each(laneBVersions.map((job) => job.id))("%s: CardKey equals CMAC(IssuerKey, tag || UID || version LE32)", (id) => {
    const job = jobs.find((entry) => entry.id === id)!;
    expect(live.get(id)!.card_key).toBe(specDerivation(job.uid, job.issuer_key, job.version).card_key);
  });

  it.each([256, 65536, 0x01020304])("version %i: a big-endian encoding is a different key, so the vector discriminates", (version) => {
    const job = laneBVersions.find((entry) => entry.version === version)!;
    const little = specDerivation(job.uid, job.issuer_key, version, true).card_key;
    const big = specDerivation(job.uid, job.issuer_key, version, false).card_key;
    expect(big).not.toBe(little);
    expect(live.get(job.id)!.card_key).toBe(little);
  });

  it("versions 0 and 1 differ in the first version byte only", () => {
    const issuer = hexToBytes(VECTOR.issuer_key);
    const uid = hexToBytes("04b20000000001");
    const withVersion = (bytes: number[]): string => bytesToHex(aesjsCmac(cat(hexToBytes(TAG.card_key), uid, new Uint8Array(bytes)), issuer));
    expect(withVersion([1, 0, 0, 0])).toBe(live.get(laneBVersions.find((job) => job.version === 1)!.id)!.card_key);
    expect(withVersion([0, 0, 0, 0])).toBe(live.get(laneBVersions.find((job) => job.version === 0)!.id)!.card_key);
  });
});
