#!/usr/bin/env node
// Live flag-posture verification against a deployed worker (ops#26 lineage).
//
//   node scripts/live-flag-verify.mjs https://boltcardpoc.psbt.me            # default-off record
//   node scripts/live-flag-verify.mjs https://boltcard-staging.psbt.me      # armed-posture probes (needs flags set)
//   node scripts/live-flag-verify.mjs https://boltcardpoc.psbt.me --expect default-off
//        # K3 posture-watch mode: the default-off column becomes HARD
//        # assertions (k1===c, replay 200, :8443 200, /status 200) —
//        # exit 1 with the observed-vs-expected table on divergence.
//   The flag may also be written --expect=default-off, and may come before the base URL.
//
// Without --expect the script asserts what holds under every posture (/status 200, the
// fresh tap 200, /status on :8443 200) and holds three rows to the answers a flag can
// produce, off or on. It exits 0 when those assertions hold and each of the three rows
// shows an answer it names, and 1 otherwise: an answer that is no named posture is a
// failure, not a posture. With --expect default-off every row is an assertion.
//
// Exit codes: 0 every assertion met; 1 one failed, or a request that could not be made;
// 2 a usage error. An --expect it cannot assert, an --expect without a value, any other
// argument the script does not take, or a second base URL is a usage error, asked
// before anything is requested: nothing is recorded as if checked.
//
// Deterministic taps on the designed anonymous path (UID 04dead00c0ffee,
// public dev-01 issuer key), node:crypto AES + the repo's own
// @ntag424/crypto derivation — the scripts/live-adversarial-test.mjs lineage.
// All probes are bounded: no hardware, no funds at risk (fakewallet credits),
// fresh counters per request so REPLAY_ENFORCE never burns a probe.

import { createCipheriv } from "node:crypto";
import { deriveKeysFromHex } from "@ntag424/crypto";

/**
 * The command line: one base URL, and at most one `--expect`, written `--expect <value>`
 * or `--expect=<value>`. Anything else, any other argument that starts with a dash included,
 * is a usage error, named.
 * @param {string[]} argv
 * @returns {{ base: string | null, expect: string | null, error: string | null }}
 */
function parseArgs(argv) {
  const parsed = { base: null, expect: null, error: null };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--expect" || arg.startsWith("--expect=")) {
      if (parsed.expect !== null) return { ...parsed, error: "--expect given twice" };
      parsed.expect = arg === "--expect" ? (argv[i + 1] ?? "") : arg.slice("--expect=".length);
      if (arg === "--expect") i++;
    } else if (arg.startsWith("-")) {
      return { ...parsed, error: `unknown argument ${arg}` };
    } else if (parsed.base === null) {
      parsed.base = arg;
    } else {
      return { ...parsed, error: `more than one base URL: ${arg}` };
    }
  }
  return parsed;
}

const { base: BASE, expect: EXPECT, error: ARGUMENT_ERROR } = parseArgs(process.argv.slice(2));
// Only the default-off column is assertable today (ops#26 live-proved it);
// an armed-staging assert would fight ops#26's session-scoped arming.
const STRICT = EXPECT === "default-off";

/** Why the command line cannot run, or null when it can. */
function usageError() {
  if (ARGUMENT_ERROR) return ARGUMENT_ERROR;
  if (!BASE || BASE.trim() === "") return "no base URL";
  if (EXPECT === null || STRICT) return null;
  return EXPECT === "" ? "--expect without a value" : `--expect names a posture this script cannot assert: ${EXPECT}`;
}
const REASON = usageError();
if (REASON !== null) {
  console.error("usage: node scripts/live-flag-verify.mjs <base-url> [--expect default-off]");
  console.error(`error: ${REASON}`);
  process.exit(2);
}
const UID = "04dead00c0ffee";
const ISSUER = "00000000000000000000000000000001"; // public dev-01 (generatedKeyData.js)

const ts = () => new Date().toISOString();
const log = (m) => console.log(`[${ts()}] ${m}`);
const results = [];

function hexToBytes(hex) {
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < hex.length; i += 2) bytes[i / 2] = parseInt(hex.substring(i, i + 2), 16);
  return bytes;
}
function bytesToHex(bytes) {
  return Array.from(bytes).map((b) => b.toString(16).padStart(2, "0")).join("");
}
function aesEcbEncrypt(key, plaintext) {
  const cipher = createCipheriv("aes-128-ecb", key, null);
  cipher.setAutoPadding(false);
  return new Uint8Array(cipher.update(plaintext));
}
function xorArrays(a, b) {
  return new Uint8Array(a.map((v, i) => v ^ b[i]));
}
function shiftLeft(src) {
  const shifted = new Uint8Array(src.length);
  let carry = 0;
  for (let i = src.length - 1; i >= 0; i--) {
    const msb = src[i] >> 7;
    shifted[i] = ((src[i] << 1) & 0xff) | carry;
    carry = msb;
  }
  return { shifted, carry };
}
function generateSubkey(input) {
  const { shifted, carry } = shiftLeft(input);
  const subkey = new Uint8Array(shifted);
  if (carry) subkey[subkey.length - 1] ^= 0x87;
  return subkey;
}
function computeAesCmac(message, key) {
  if (message.length > 16) throw new Error("Only single-block CMAC implemented");
  const L = aesEcbEncrypt(key, new Uint8Array(16));
  const K1 = generateSubkey(L);
  let M_last;
  if (message.length === 16) {
    M_last = xorArrays(message, K1);
  } else {
    const padded = new Uint8Array(16);
    padded.set(message);
    padded[message.length] = 0x80;
    const K2 = generateSubkey(K1);
    M_last = xorArrays(padded, K2);
  }
  return aesEcbEncrypt(key, M_last);
}

// scripts/live-adversarial-test.mjs virtualTap() lineage
function virtualTap(uidHex, counter, k1Hex, k2Hex) {
  const k1 = hexToBytes(k1Hex);
  const uid = hexToBytes(uidHex);
  const plaintext = new Uint8Array(16);
  plaintext[0] = 0xc7;
  plaintext.set(uid, 1);
  plaintext[8] = counter & 0xff;
  plaintext[9] = (counter >> 8) & 0xff;
  plaintext[10] = (counter >> 16) & 0xff;
  const pHex = bytesToHex(aesEcbEncrypt(k1, plaintext));

  const ctrBytes = new Uint8Array([(counter >> 16) & 0xff, (counter >> 8) & 0xff, counter & 0xff]);
  const k2 = hexToBytes(k2Hex);
  const sv2 = new Uint8Array(16);
  sv2.set([0x3c, 0xc3, 0x00, 0x01, 0x00, 0x80]);
  sv2.set(uid, 6);
  sv2[13] = ctrBytes[2];
  sv2[14] = ctrBytes[1];
  sv2[15] = ctrBytes[0];
  const ks = computeAesCmac(sv2, k2);
  const K1prime = generateSubkey(aesEcbEncrypt(ks, new Uint8Array(16)));
  const hashVal = new Uint8Array(generateSubkey(K1prime));
  hashVal[0] ^= 0x80;
  const cm = aesEcbEncrypt(ks, hashVal);
  const ct = new Uint8Array(8);
  for (let i = 0; i < 8; i++) ct[i] = cm[2 * i + 1];
  return { pHex, cHex: bytesToHex(ct) };
}

let ctr = 9000 + Math.floor(Math.random() * 500);
function tap() {
  ctr += 1;
  const keys = deriveKeysFromHex(UID, ISSUER, 1);
  return { ...virtualTap(UID, ctr, keys.k1, keys.k2), counter: ctr };
}

async function jsonOf(resp) {
  try {
    return await resp.json();
  } catch {
    return null;
  }
}

// A row holds what the deployment answered against what it must answer: a hard
// assertion. A row given `postures` stands where a flag may be off or on: an answer
// among them is an observation, never an assertion; any other answer is a failed
// assertion, as in every other row, because it is no posture a flag produces.
function record(name, expect, observed, detail, { postures = null } = {}) {
  const isPosture = postures !== null && postures.some((value) => String(value) === String(observed));
  const pass = isPosture || String(observed) === String(expect);
  const label = isPosture ? "POSTURE" : pass ? "PASS" : "DIFF";
  results.push({ t: ts(), name, expect, observed, pass: isPosture ? null : pass, detail });
  log(`${label} ${name}: expected ${expect}, observed ${observed}${detail ? " — " + detail : ""}`);
}

// ── posture probes ───────────────────────────────────────────────────────────
async function step1(t) {
  const r = await fetch(`${BASE}/?p=${t.pHex}&c=${t.cHex}`);
  return { http: r.status, body: await jsonOf(r), t };
}

async function main() {
  log(`flag-posture verification against ${BASE}${STRICT ? " (expect: default-off)" : ""}`);
  const st = await fetch(`${BASE}/status`);
  record("/status health", 200, st.status);

  // 1. fresh tap + k1 shape (k1=c default vs K1_FRESH random 32-hex)
  const s1 = await step1(tap());
  record("step-1 fresh tap", 200, s1.http);
  const k1 = s1.body?.k1 ?? "";
  if (STRICT) {
    record("k1 === c (default-off)", true, k1 === s1.t.cHex, `k1=${k1} c=${s1.t.cHex}`);
  } else {
    record(
      "k1 shape",
      "default-off: len=16 eqC=true / K1_FRESH: len=32 eqC=false",
      `len=${k1.length} eqC=${k1 === s1.t.cHex}`,
      `k1=${k1} c=${s1.t.cHex}`,
      { postures: ["len=16 eqC=true", "len=32 eqC=false"] }
    );
  }

  // 2. same-tap replay (idempotent default vs 409 under REPLAY_ENFORCE)
  const s2 = await fetch(`${BASE}/?p=${s1.t.pHex}&c=${s1.t.cHex}`).then((r) => r.status);
  if (STRICT) record("step-1 replay", 200, s2);
  else record("step-1 replay", "default-off: 200 / armed: 409", s2, undefined, { postures: [200, 409] });

  // 3. host pinning: port variant reaches the worker with url.host host:port
  const t3 = tap();
  const r8443 = await fetch(`${BASE}:8443/?p=${t3.pHex}&c=${t3.cHex}`).then((r) => r.status).catch((e) => String(e));
  if (STRICT) record("url.host port-variant (:8443)", 200, r8443);
  else record("url.host port-variant (:8443)", "default-off: 200 / armed: 400", r8443, undefined, { postures: [200, 400] });

  // 4. host pinning scope: /status is not on the pinned surface
  const rStat = await fetch(`${BASE}:8443/status`).then((r) => r.status).catch((e) => String(e));
  record("/status :8443 (unpinned surface)", 200, rStat);

  console.log(`\n${"-".repeat(60)}`);
  const hard = results.filter((r) => r.pass !== null);
  const failed = hard.filter((r) => !r.pass);
  console.log(`${hard.length - failed.length}/${hard.length} hard assertions met; ${results.length - hard.length} posture observations above.`);
  if (failed.length) {
    console.error(`\nPOSTURE DIVERGENCE — ${failed.length} assertion(s) failed (observed vs expected):`);
    for (const r of failed) {
      console.error(`  ${r.name}: expected ${r.expect}, observed ${r.observed}${r.detail ? " — " + r.detail : ""}`);
    }
    process.exitCode = 1;
  }
  console.log(JSON.stringify(results, null, 2));
}

await main();
