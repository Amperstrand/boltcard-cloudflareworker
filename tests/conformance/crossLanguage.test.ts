/**
 * Cross-language conformance.
 *
 * fixtures/cross-language.json records what independent implementations
 * produced for every case in fixtures/cases.json (see generators/regenerate.py):
 * a Python `cryptography` oracle, boltcard-rig/sun.py, the real bolty-core Rust
 * crate and the Go boltcard reference. These tests hold the live Worker against
 * those recordings.
 */
import { sha256 } from "@noble/hashes/sha2.js";
import { describe, expect, it } from "vitest";
import { virtualTap } from "../testHelpers.js";
import cases from "./fixtures/cases.json";
import cross from "./fixtures/cross-language.json";
import published from "./fixtures/published.json";
import { aesjsCmac } from "./helpers/aesjsCmac.js";
import { browserSimTap } from "./helpers/browserSim.js";
import {
  derive,
  resolveTap,
  utf8,
  workerSun,
  workerVerify,
  type DerivationKeys,
  type SunValues,
  type VerifyJob,
} from "./helpers/workerProducer.js";
import { bytesToHex, computeAesCmac, hexToBytes } from "../../cryptoutils.js";

interface RecordedVerdict {
  ok: boolean | null;
  stage: string;
  uid: string | null;
  ctr: number | null;
}

interface Producer {
  status: string;
  reason?: string;
}

interface CrossLanguageFixture {
  provenance: Record<string, Producer | string> & { cases_sha256: string; published_sha256: string };
  disagreements: unknown[];
  cmacs: Array<{
    id: string;
    key: string;
    message?: string;
    published: string | Record<string, string> | null;
    results: Record<string, string | Record<string, string> | null>;
  }>;
  derivations: Array<{ id: string; published: DerivationKeys | null; results: Record<string, DerivationKeys | null> }>;
  taps: Array<{
    id: string;
    uid: string | null;
    published_c: string | null;
    results: Record<string, (SunValues & { c: string | null }) | null>;
  }>;
  verdicts: VerdictRow[];
}

interface VerdictRow {
  id: string;
  uid: string | null;
  counter: number;
  k1: string;
  k2: string;
  p: string;
  c: string;
  window_hex: string;
  kind: string;
  mutation: string | null;
  expected: Record<string, boolean | null>;
  results: Record<string, RecordedVerdict | null>;
}

const fixture = cross as unknown as CrossLanguageFixture;
const INDEPENDENT = ["python", "sunpy", "bolty", "go"] as const;
const caseById = new Map([...cases.taps, ...cases.no_uid_taps].map((tap) => [tap.id, tap] as const));
const fileDigest = (value: unknown): string => bytesToHex(sha256(utf8(`${JSON.stringify(value, null, 2)}\n`)));

describe("cross-language fixture integrity", () => {
  it("was generated with no disagreement between any producers", () => {
    expect(fixture.disagreements).toEqual([]);
  });

  it("was generated with the Worker side and all four independent producers executed", () => {
    expect((fixture.provenance.worker as Producer).status).toBe("executed");
    const statusOf = (name: string): string => (fixture.provenance[name] as Producer).status;
    const executed = INDEPENDENT.filter((name) => statusOf(name) === "executed");
    expect(executed).toEqual([...INDEPENDENT]);
  });

  it("matches the checked-in case list and published constants (a stale fixture fails)", () => {
    expect(fixture.provenance.cases_sha256).toBe(fileDigest(cases));
    expect(fixture.provenance.published_sha256).toBe(fileDigest(published));
  });
});

describe("AES-CMAC known answers across producers", () => {
  it.each(fixture.cmacs.filter((row) => typeof row.published === "string"))("$id", (row) => {
    const message = row.message ? hexToBytes(row.message) : new Uint8Array(0);
    const live = bytesToHex(computeAesCmac(message, hexToBytes(row.key)));
    for (const name of [...INDEPENDENT, "worker", "worker_aesjs"] as const) {
      expect(live, `${name}`).toBe(row.results[name]);
    }
    expect(bytesToHex(aesjsCmac(message, hexToBytes(row.key)))).toBe(row.results.worker_aesjs);
    if (row.published) expect(live).toBe(row.published);
  });

  it("RFC 4493 subkeys", () => {
    const row = fixture.cmacs.find((entry) => typeof entry.published !== "string");
    if (!row) throw new Error("subkey row missing from fixture");
    expect(row.results.python).toEqual(row.results.worker);
    expect(row.results.python).toEqual(row.published);
  });
});

describe("deterministic key derivation across producers", () => {
  const rowOf = (id: string) => {
    const job = cases.derivations.find((entry) => entry.id === id);
    if (!job) throw new Error(`unknown derivation case ${id}`);
    return { job, row: fixture.derivations.find((entry) => entry.id === id) };
  };

  it.each(cases.derivations.map((job) => job.id))("%s", (id) => {
    const { job, row } = rowOf(id);
    if (!row) throw new Error(`derivation ${id} missing from fixture`);
    const live = derive(id, job.issuer_key, job.uid, job.version);
    for (const name of ["python", "sunpy", "bolty", "worker"] as const) expect(live, `${name}`).toEqual(row.results[name]);
    if (row.published) expect(live).toEqual(row.published);
  });

  it("the Go reference derives no keys (it stores per-card keys)", () => {
    for (const row of fixture.derivations) expect(row.results.go).toBeUndefined();
  });
});

describe("SUN generation across producers", () => {
  it("records every tap case from cases.json with no missing producer rows", () => {
    expect(fixture.taps.map((row) => row.id)).toEqual([...cases.taps, ...cases.no_uid_taps].map((tap) => tap.id));
  });

  it.each(fixture.taps.filter((row) => row.uid !== null))("$id", (row) => {
    const input = resolveTap(caseById.get(row.id)!);
    const live = workerSun(input);
    const python = row.results.python;
    expect(python, "python row must be non-null").not.toBeNull();
    expect(live).toMatchObject({ p: python!.p, c: python!.c, sv2: python!.sv2, ks: python!.ks, cm: python!.cm });

    const sunpy = row.results.sunpy;
    expect(sunpy, "sunpy row must be non-null").not.toBeNull();
    expect(live.p, "sunpy p").toBe(sunpy!.p);
    expect(live.c, "sunpy c").toBe(sunpy!.c);

    const bolty = row.results.bolty;
    expect(bolty, "bolty row must be non-null").not.toBeNull();
    expect(live.p, "bolty p").toBe(bolty!.p);
    if (input.windowHex) {
      expect(bolty!.c, "bolty declares no MAC window").toBeNull();
    } else {
      expect(live.c, "bolty c").toBe(bolty!.c);
    }

    const go = row.results.go;
    expect(go, "go row must be non-null").not.toBeNull();
    expect(go!.p, "go declares no p builder").toBeUndefined();
    if (input.windowHex) {
      expect(go!.c, "go declares no MAC window").toBeNull();
    } else {
      expect(live.c, "go c").toBe(go!.c);
    }

    const worker = row.results.worker;
    expect(worker, "worker row must be non-null").not.toBeNull();
    expect(live).toMatchObject({ p: worker!.p, c: worker!.c, sv2: worker!.sv2, ks: worker!.ks, cm: worker!.cm });

    if (row.published_c) expect(live.c).toBe(row.published_c);
  });

  it.each(fixture.taps.filter((row) => row.results.worker_browser_sim))("$id: shipped browser simulator agrees with the oracle", (row) => {
    const input = resolveTap(caseById.get(row.id)!);
    const python = row.results.python!;
    expect(browserSimTap({ uid: input.uid!, k1: input.k1, k2: input.k2, counter: input.counter })).toEqual({
      p: python.p,
      c: python.c,
      counter: input.counter,
    });
  });

  it.each(fixture.taps.filter((row) => row.results.worker_test_helper))("$id: tests/testHelpers.ts virtualTap agrees with the oracle", (row) => {
    const input = resolveTap(caseById.get(row.id)!);
    const python = row.results.python!;
    expect(virtualTap(input.uid!, input.counter, input.k1, input.k2)).toMatchObject({ pHex: python.p, cHex: python.c });
  });
});

describe("SUN verdicts: the Worker against independent implementations", () => {
  // Rows where cases.json declares that the Worker deliberately differs
  // (a tap with an `expected_verdicts` key). Declared today:
  //   tap-an12196-t6 / tap-laneB-windowed /
  //   pres-laneB-windowed-c-upper           MAC-windowed SUN - the Worker accepts it
  //                                         (AN12196 Table 6 layout); the Go reference and
  //                                         bolty-rs implement no window and reject it.
  //   tap-null-picc                         all-zero PICC block - the Worker rejects it, every
  //                                         other implementation accepts it.
  //   nouid-0x40-ctr5                       UID-less 0x40 layout - only bolty-rs supports it.
  const DECLARED_DEVIATIONS = [...cases.taps, ...cases.no_uid_taps, ...cases.presentations]
    .filter((tap) => "expected_verdicts" in tap)
    .map((tap) => tap.id);
  const jobOf = (row: VerdictRow): VerifyJob => ({ id: row.id, k1: row.k1, k2: row.k2, p: row.p, c: row.c, window_hex: row.window_hex });

  it.each(fixture.verdicts)("$id", (row) => {
    const live = workerVerify(jobOf(row));
    expect(live.ok).toBe(row.expected.worker);
    if (row.expected.worker) {
      expect(live).toMatchObject({ stage: "cmac", uid: row.uid, ctr: row.counter });
    }
  });

  it("every recorded independent verdict equals its declared expectation", () => {
    for (const row of fixture.verdicts) {
      for (const name of INDEPENDENT) {
        if (row.expected[name] === null) expect(row.results[name], `${row.id}:${name}`).toBeNull();
        else expect(row.results[name]?.ok, `${row.id}:${name}`).toBe(row.expected[name]);
      }
    }
  });

  it("the Worker's verdict departs from an independent implementation only on the declared rows", () => {
    const departing = fixture.verdicts
      .filter((row) => INDEPENDENT.some((name) => row.expected[name] !== null && row.expected[name] !== row.expected.worker))
      .map((row) => row.id);
    expect(departing).toEqual(DECLARED_DEVIATIONS);
  });

  it("every negative is rejected by the Worker and by every producer that models the case", () => {
    const negatives = fixture.verdicts.filter((row) => row.kind === "negative");
    expect(negatives.map((row) => row.id)).toEqual(cases.negatives.map((neg) => neg.id));
    for (const row of negatives) {
      expect(row.expected.worker).toBe(false);
      for (const name of INDEPENDENT) if (row.expected[name] !== null) expect(row.expected[name], `${row.id}:${name}`).toBe(false);
    }
  });

  describe("hex letter case of p and c (cases.json `presentations`)", () => {
    const presentations = fixture.verdicts.filter((row) => row.kind === "presentation");
    const baseOf = (row: VerdictRow): VerdictRow => {
      const base = fixture.verdicts.find((entry) => entry.kind !== "presentation" && entry.id === cases.presentations.find((pres) => pres.id === row.id)!.base);
      if (!base) throw new Error(`base tap of ${row.id} missing from fixture`);
      return base;
    };

    it("every presentation is recorded exactly once and really differs from its base tap", () => {
      expect(presentations.map((row) => row.id)).toEqual(cases.presentations.map((pres) => pres.id));
      for (const row of presentations) {
        const base = baseOf(row);
        expect(row.p === base.p && row.c === base.c, row.id).toBe(false);
        expect(row.p.toLowerCase(), `${row.id} same p bytes`).toBe(base.p);
        expect(row.c.toLowerCase(), `${row.id} same c bytes`).toBe(base.c);
      }
    });

    it.each(cases.presentations.map((pres) => pres.id))("%s: same bytes, different case - the Worker gives the same verdict as for the base tap", (id) => {
      const row = fixture.verdicts.find((entry) => entry.id === id)!;
      const base = baseOf(row);
      expect(workerVerify(jobOf(row)).ok).toBe(true);
      expect(workerVerify(jobOf(row)).ok).toBe(workerVerify(jobOf(base)).ok);
      // And so does every producer that models the base tap.
      for (const name of INDEPENDENT) expect(row.results[name]?.ok, `${id}:${name}`).toBe(base.results[name]?.ok);
    });
  });

  it("neg-c-even-bytes carries the even-index bytes (not characters) of the base tap's full CMAC", () => {
    const negCase = cases.negatives.find((entry) => entry.id === "neg-c-even-bytes");
    if (!negCase) throw new Error("neg-c-even-bytes missing from cases.json");
    const baseTap = fixture.taps.find((entry) => entry.id === negCase.base);
    const negRow = fixture.verdicts.find((entry) => entry.id === "neg-c-even-bytes");
    if (!baseTap?.results.python?.cm || !negRow) throw new Error("neg-c-even-bytes fixture rows missing");
    const fullCmac = hexToBytes(baseTap.results.python.cm);
    const evenBytes = new Uint8Array(8);
    const oddBytes = new Uint8Array(8);
    for (let i = 0; i < 8; i++) {
      evenBytes[i] = fullCmac[i * 2]!;
      oddBytes[i] = fullCmac[i * 2 + 1]!;
    }
    expect(negRow.c).toBe(bytesToHex(evenBytes));
    expect(negRow.c).not.toBe(bytesToHex(oddBytes));
    expect(workerVerify(jobOf(negRow))).toMatchObject({ ok: false, stage: "cmac" });
  });

  it("a 16-character non-hex c= returns a clean refusal verdict without throwing", () => {
    const row = fixture.verdicts.find((entry) => entry.id === "neg-c-nonhex");
    if (!row) throw new Error("neg-c-nonhex missing from fixture");
    const verdict = workerVerify(jobOf(row));
    expect(verdict).toMatchObject({ ok: false, stage: "cmac" });
    expect(verdict.threw).toBeUndefined();
  });
});
