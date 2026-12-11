/**
 * Worker-side outputs for every case in fixtures/cases.json.
 *
 * Used twice by the suite: in emit mode (BCW_EMIT=1, see
 * tools/workerProducer.test.ts) it feeds the cross-language fixture generator,
 * and in the normal run it is the live side of tests/conformance/*.test.ts.
 * Nothing here re-implements crypto: every value comes out of the modules the
 * Worker ships (cryptoutils.ts = @ntag424/crypto, keygenerator.ts,
 * boltCardHelper.ts, tests/testHelpers.ts, static/js/virtual-card-sim.js).
 */
import { ecb } from "@noble/ciphers/aes.js";
import { bytesToHex, buildVerificationData, computeAesCmac, hexToBytes } from "../../../cryptoutils.js";
import { extractUIDAndCounter, validateCmac } from "../../../boltCardHelper.js";
import { getDeterministicKeys } from "../../../keygenerator.js";
import type { Env } from "../../../types/core.js";
import { virtualTap } from "../../testHelpers.js";
import cases from "../fixtures/cases.json";
import { aesjsCmac } from "./aesjsCmac.js";
import { browserSimTap } from "./browserSim.js";

export const ISSUER_KEY = cases.issuer_key;

export interface DerivationKeys {
  card_key: string;
  k0: string;
  k1: string;
  k2: string;
  k3: string;
  k4: string;
  card_id: string;
}

export interface SunValues {
  p: string;
  c: string;
  sv2: string;
  ks: string;
  cm: string;
}

export interface VerifyJob {
  id: string;
  k1: string;
  k2: string;
  p: string;
  c: string;
  /** MAC window the c value was computed over, as hex ("" or absent = the plain boltcard layout). */
  window_hex?: string;
}

export interface Verdict {
  ok: boolean;
  stage: "decrypt" | "cmac";
  uid: string | null;
  ctr: number | null;
  /** true when the Worker threw instead of returning a verdict (malformed c that passes the length check). */
  threw?: boolean;
}

export interface TapInput {
  id: string;
  uid: string | null;
  counter: number;
  issuerKey: string;
  version: number;
  k1: string;
  k2: string;
  /** MAC window as hex ("" = none). For the worker-url case it is derived from p. */
  windowHex: string;
}

export function ctrMsbFirst(counter: number): Uint8Array {
  return new Uint8Array([(counter >> 16) & 0xff, (counter >> 8) & 0xff, counter & 0xff]);
}

export function piccPlaintext(uidHex: string, counter: number): Uint8Array {
  const block = new Uint8Array(16);
  block[0] = 0xc7;
  block.set(hexToBytes(uidHex), 1);
  block[8] = counter & 0xff;
  block[9] = (counter >> 8) & 0xff;
  block[10] = (counter >> 16) & 0xff;
  return block;
}

export function utf8(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

export function derive(_id: string, issuerKey: string, uid: string, version: number): DerivationKeys {
  const keys = getDeterministicKeys(uid, { ISSUER_KEY: issuerKey } as unknown as Env, version);
  return { card_key: keys.cardKey, k0: keys.k0, k1: keys.k1, k2: keys.k2, k3: keys.k3, k4: keys.k4, card_id: keys.id };
}

function encryptP(input: TapInput): string {
  return bytesToHex(ecb(hexToBytes(input.k1), { disablePadding: true }).encrypt(piccPlaintext(input.uid ?? "00000000000000", input.counter)));
}

/** The MAC window the Worker derives from a tap URL: scheme stripped, host through just before the c value. */
export function workerWindowText(pHex: string): string {
  return `example.com/?p=${pHex}&c=`;
}

/** Keys and MAC window of a tap case. Keys come from the case or from the deterministic scheme. */
export function resolveTap(tap: (typeof cases.taps)[number] | (typeof cases.no_uid_taps)[number]): TapInput {
  const version = "version" in tap && tap.version !== undefined ? tap.version : 1;
  const uid = "uid" in tap ? tap.uid : undefined;
  const derived = derive("resolve", ISSUER_KEY, uid ?? "00000000000000", version);
  const k1 = "k1" in tap && tap.k1 ? tap.k1 : derived.k1;
  const k2 = "k2" in tap && tap.k2 ? tap.k2 : derived.k2;
  const input: TapInput = { id: tap.id, uid: uid ?? null, counter: tap.counter, issuerKey: ISSUER_KEY, version, k1, k2, windowHex: "" };
  if ("window_hex" in tap && tap.window_hex) input.windowHex = tap.window_hex;
  else if ("window" in tap && tap.window === "worker-url") input.windowHex = bytesToHex(utf8(workerWindowText(encryptP(input))));
  return input;
}

/** SUN built with the Worker's own primitives (@ntag424/crypto via cryptoutils.ts). */
export function workerSun(input: TapInput, windowHex = input.windowHex): SunValues {
  const p = encryptP(input);
  const vd = buildVerificationData(
    hexToBytes(input.uid ?? "00000000000000"),
    ctrMsbFirst(input.counter),
    hexToBytes(input.k2),
    windowHex ? hexToBytes(windowHex) : undefined,
  );
  return { p, c: bytesToHex(vd.ct), sv2: bytesToHex(vd.sv2), ks: bytesToHex(vd.ks), cm: bytesToHex(vd.cm) };
}

/** The function-level verification the Worker's tap handler performs: decode p, then validate c against K2. */
export function workerVerify(job: VerifyJob): Verdict {
  const dec = extractUIDAndCounter(job.p, { BOLT_CARD_K1: job.k1 } as unknown as Env);
  if (!dec.success) return { ok: false, stage: "decrypt", uid: null, ctr: null };
  const ctr = parseInt(dec.ctr, 16);
  try {
    const v = validateCmac(
      hexToBytes(dec.uidHex),
      hexToBytes(dec.ctr),
      job.c,
      hexToBytes(job.k2),
      job.window_hex ? hexToBytes(job.window_hex) : undefined,
    );
    return { ok: v.cmac_validated, stage: "cmac", uid: dec.uidHex, ctr };
  } catch {
    // @ntag424/crypto hexToBytes throws on non-hex c; the Worker has no verdict for it.
    return { ok: false, stage: "cmac", uid: dec.uidHex, ctr, threw: true };
  }
}

function subkeysOf(key: Uint8Array): { l: string; k1: string; k2: string } {
  const block = (b: Uint8Array): Uint8Array => ecb(key, { disablePadding: true }).encrypt(b);
  const l = block(new Uint8Array(16));
  const k1 = doubleSubkey(l);
  return { l: bytesToHex(l), k1: bytesToHex(k1), k2: bytesToHex(doubleSubkey(k1)) };
}

/** RFC 4493 section 2.3 Generate_Subkey step 2/3 (left shift, then Rb when the MSB was set). */
export function doubleSubkey(b: Uint8Array): Uint8Array {
  const out = new Uint8Array(16);
  let carry = 0;
  for (let i = 15; i >= 0; i--) {
    const v = b[i]!;
    out[i] = ((v << 1) & 0xff) | carry;
    carry = v >> 7;
  }
  if (carry) out[15] = out[15]! ^ 0x87;
  return out;
}

export interface WorkerOutputs {
  cmac: Record<string, string>;
  subkeys: Record<string, { l: string; k1: string; k2: string }>;
  aesjs_cmac: Record<string, string>;
  derive: Record<string, DerivationKeys>;
  taps: Record<string, { lib: SunValues | null; browser_sim: { p: string; c: string } | null; test_helper: { p: string; c: string } | null }>;
}

/** Every Worker-side value for every case. `test_helper` = tests/testHelpers.ts virtualTap (aes-js ECB + lib CMAC). */
export function workerOutputs(): WorkerOutputs {
  const out: WorkerOutputs = { cmac: {}, subkeys: {}, aesjs_cmac: {}, derive: {}, taps: {} };
  for (const job of cases.cmacs) {
    if ("message" in job) {
      // hexToBytes("") throws in @ntag424/crypto, so the len=0 message is built directly.
      const message = job.message ? hexToBytes(job.message) : new Uint8Array(0);
      out.cmac[job.id] = bytesToHex(computeAesCmac(message, hexToBytes(job.key)));
      out.aesjs_cmac[job.id] = bytesToHex(aesjsCmac(message, hexToBytes(job.key)));
    }
  }
  out.subkeys[cases.cmacs[0]!.id] = subkeysOf(hexToBytes(cases.cmacs[0]!.key));
  for (const job of cases.derivations) out.derive[job.id] = derive(job.id, job.issuer_key, job.uid, job.version);
  for (const tap of cases.taps) {
    const input = resolveTap(tap);
    const helperTap = tap.uid !== null ? virtualTap(tap.uid, tap.counter, input.k1, input.k2) : { pHex: "", cHex: "" };
    // virtual-card-sim.js and testHelpers.virtualTap model the plain (empty-window) layout only.
    const plain = tap.uid !== null && input.windowHex === "";
    out.taps[tap.id] = {
      lib: workerSun(input),
      browser_sim: plain ? browserSimTap({ uid: tap.uid, k1: input.k1, k2: input.k2, counter: tap.counter }) : null,
      test_helper: plain ? { p: helperTap.pHex, c: helperTap.cHex } : null,
    };
  }
  for (const tap of cases.no_uid_taps) out.taps[tap.id] = { lib: null, browser_sim: null, test_helper: null };
  return out;
}
