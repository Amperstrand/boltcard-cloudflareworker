// Preload for the tests of scripts/live-smoke-test.mjs (issue #198). Loaded with
//   node --import ./tests/ci/liveSmokePreload.mjs scripts/live-smoke-test.mjs <BASE_URL>
// It answers the script's fetch calls from a list, records every call, and makes a real network call
// impossible from the main thread: a script under test cannot reach any host, production included.
//
//   SMOKE_HARNESS_RESPONSES  JSON array of answers, consumed in order, the last one repeating when the
//                            script asks for more. An answer is one of
//                              { status?, headers?, body? }   what the deployment answers
//                              { hang: true }                  a request that never gets headers
//                              { status?, headers?, bodyHang: true }  headers at once, a body that never ends
//                              { fetchFailed: "ECONNREFUSED …" } what `fetch` reports when it cannot connect
//   SMOKE_HARNESS_CALLS      a file that receives one JSON line per call: url, method, headers, redirect
//   SMOKE_HARNESS_NO_GUARD   "1" leaves the entry points unguarded, for the test that proves the guard
//                            is what stands between the script and a real host

import { appendFileSync, writeFileSync } from "node:fs";
import net from "node:net";
import tls from "node:tls";
import dns from "node:dns";
import dnsPromises from "node:dns/promises";
import http from "node:http";
import https from "node:https";
import childProcess from "node:child_process";
import workerThreads from "node:worker_threads";

export const GUARD_MESSAGE = "live-smoke harness: a real network call was attempted";
const HARNESS_ERROR = "live-smoke harness: ";

const responses = JSON.parse(process.env.SMOKE_HARNESS_RESPONSES ?? "[]");
const callsFile = process.env.SMOKE_HARNESS_CALLS ?? "";
let cursor = 0;

if (callsFile) writeFileSync(callsFile, "");

/** Hold the process while a request waits, as a real pending request does; let go when the caller abandons it. */
function holdUntilAbandoned(signal, reject) {
  const held = setInterval(() => {}, 2 ** 30);
  const letGo = () => {
    clearInterval(held);
    reject(signal.reason);
  };
  if (signal?.aborted) letGo();
  else signal?.addEventListener("abort", letGo, { once: true });
}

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
  const signal = init.signal ?? null;
  if (signal?.aborted) return Promise.reject(signal.reason);

  const answer = responses.length === 0 ? null : responses[Math.min(cursor, responses.length - 1)];
  cursor++;
  if (answer === null) {
    return Promise.reject(new Error(`${HARNESS_ERROR}no answer for ${method} ${url}; SMOKE_HARNESS_RESPONSES holds ${responses.length}`));
  }
  if (answer.hang) return new Promise((_resolve, reject) => holdUntilAbandoned(signal, reject));
  if (answer.fetchFailed) {
    const cause = Object.assign(new Error(answer.fetchFailed), { code: String(answer.fetchFailed).split(" ")[0] });
    return Promise.reject(new TypeError("fetch failed", { cause }));
  }
  const status = answer.status ?? 200;
  const answerHeaders = answer.headers ?? {};
  if (answer.bodyHang) {
    const body = new ReadableStream({
      pull() {
        return new Promise((_resolve, reject) => holdUntilAbandoned(signal, reject));
      },
    });
    return new Response(body, { status, headers: answerHeaders });
  }
  return new Response(answer.body ?? "", { status, headers: answerHeaders });
};

if (process.env.SMOKE_HARNESS_NO_GUARD === "1") {
  console.log("live-smoke harness: the network guard is disabled by SMOKE_HARNESS_NO_GUARD");
} else {
  // A plain function, so that it refuses under `new` as well.
  const refuse = (what) => function refused() {
    throw new Error(`${GUARD_MESSAGE} (${what})`);
  };
  // Sockets, in every module that opens one.
  net.Socket.prototype.connect = refuse("net.Socket.connect");
  for (const name of ["createConnection", "connect"]) net[name] = refuse(`net.${name}`);
  tls.connect = refuse("tls.connect");
  for (const name of ["request", "get"]) {
    http[name] = refuse(`http.${name}`);
    https[name] = refuse(`https.${name}`);
  }
  // Names.
  for (const name of ["lookup", "resolve", "resolve4", "resolve6", "resolveAny", "resolveCname", "resolveTxt", "reverse"]) {
    if (typeof dns[name] === "function") dns[name] = refuse(`dns.${name}`);
    if (typeof dnsPromises[name] === "function") dnsPromises[name] = refuse(`dns.promises.${name}`);
  }
  // Another thread or process would have the real modules.
  workerThreads.Worker = refuse("worker_threads.Worker");
  for (const name of ["spawn", "exec", "execFile", "fork", "spawnSync", "execSync", "execFileSync"]) {
    childProcess[name] = refuse(`child_process.${name}`);
  }
}
