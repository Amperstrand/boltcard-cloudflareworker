// Preload for the tests of scripts/live-smoke-test.mjs (issue #198). Loaded with
//   node --import ./tests/ci/liveSmokePreload.mjs scripts/live-smoke-test.mjs <BASE_URL>
// It answers the script's fetch calls from a list, records every call, and makes a real network call
// impossible: a script under test cannot reach any host, production included.
//
//   SMOKE_HARNESS_RESPONSES  JSON array of { status, headers?, body?, hang? }, consumed in order, the
//                            last one repeating when the script asks for more
//   SMOKE_HARNESS_CALLS      a file that receives one JSON line per call: url, method, headers, redirect
//   SMOKE_HARNESS_NO_GUARD   "1" leaves the network modules unguarded, for the test that proves the
//                            guard is what stands between the script and a real host

import { appendFileSync, writeFileSync } from "node:fs";
import net from "node:net";
import dns from "node:dns";
import http from "node:http";
import https from "node:https";

export const GUARD_MESSAGE = "live-smoke harness: a real network call was attempted";

const responses = JSON.parse(process.env.SMOKE_HARNESS_RESPONSES ?? "[]");
const callsFile = process.env.SMOKE_HARNESS_CALLS ?? "";
let cursor = 0;

if (callsFile) writeFileSync(callsFile, "");

globalThis.fetch = async (input, init = {}) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  const method = init.method ?? (typeof input === "object" && input !== null && "method" in input ? input.method : "GET") ?? "GET";
  const headers = {};
  const given = init.headers ?? {};
  const entries = given instanceof Headers ? [...given.entries()] : Array.isArray(given) ? given : Object.entries(given);
  for (const [name, value] of entries) headers[name] = Array.isArray(value) ? value.join(", ") : String(value);
  if (callsFile) {
    appendFileSync(callsFile, `${JSON.stringify({ url, method, headers, redirect: init.redirect ?? null })}\n`);
  }

  const answer = responses.length === 0 ? { status: 0 } : responses[Math.min(cursor, responses.length - 1)];
  cursor++;
  if (answer.hang) {
    // Never answers, unless the caller abandons it: then it fails the way a real fetch does. While it
    // waits it holds the process, as a real pending request does, so that the script has to give up.
    return new Promise((_resolve, reject) => {
      const held = setInterval(() => {}, 2 ** 30);
      init.signal?.addEventListener("abort", () => {
        clearInterval(held);
        reject(init.signal.reason);
      }, { once: true });
    });
  }
  return new Response(answer.body ?? "", { status: answer.status, headers: answer.headers ?? {} });
};

if (process.env.SMOKE_HARNESS_NO_GUARD === "1") {
  console.log("live-smoke harness: the network guard is disabled by SMOKE_HARNESS_NO_GUARD");
} else {
  const refuse = (what) => () => {
    throw new Error(`${GUARD_MESSAGE} (${what})`);
  };
  net.Socket.prototype.connect = refuse("net.Socket.connect");
  for (const name of ["createConnection", "connect"]) net[name] = refuse(`net.${name}`);
  for (const name of ["lookup", "resolve", "resolve4", "resolve6", "resolveAny", "resolveCname", "resolveTxt", "reverse"]) {
    if (typeof dns[name] === "function") dns[name] = refuse(`dns.${name}`);
  }
  for (const name of ["request", "get"]) {
    http[name] = refuse(`http.${name}`);
    https[name] = refuse(`https.${name}`);
  }
}
