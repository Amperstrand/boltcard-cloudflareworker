// Preload for the tests of scripts/live-flag-verify.mjs (issue #241). Loaded with
//   node --import ./tests/ci/liveFlagVerifyPreload.mjs scripts/live-flag-verify.mjs <BASE_URL> [--expect default-off]
// It answers the script's fetch calls from a list, records every call, and refuses the entry points to
// the network (tests/ci/harnessNetworkGuard.mjs, the guard the smoke harness uses too): a script under
// test cannot reach any host, production included.
//
//   FLAG_HARNESS_ANSWERS   JSON array of answers, consumed in order, the last one repeating when the
//                          script asks for more. An answer is one of
//                            { status?, k1? }               what the deployment answers: the status (200 unless
//                                                           given) and a JSON body, `{ tag: "withdrawRequest", k1,
//                                                           callback }`. `k1` is "$c" for the request's own `c`, any
//                                                           other text as it is, and an empty string when not given
//                            { fetchFailed: "ECONNREFUSED …" }  what `fetch` reports when it cannot connect
//   FLAG_HARNESS_CALLS     a file that receives one JSON line per call: url, method. Read when the preload
//                          loads, so it must be set for the whole run; `method` is `init.method`, or GET
//   FLAG_HARNESS_NO_GUARD  "1" leaves the entry points unguarded, for the test that proves the guard

import { appendFileSync, writeFileSync } from "node:fs";
import { guardNetwork } from "./harnessNetworkGuard.mjs";

const LABEL = "live-flag harness";

const answers = JSON.parse(process.env.FLAG_HARNESS_ANSWERS ?? "[]");
const callsFile = process.env.FLAG_HARNESS_CALLS ?? "";
let cursor = 0;

if (callsFile) writeFileSync(callsFile, "");

globalThis.fetch = async (input, init = {}) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  const method = init.method ?? "GET";
  if (callsFile) {
    appendFileSync(callsFile, `${JSON.stringify({ url, method })}\n`);
  }

  const answer = answers.length === 0 ? null : answers[Math.min(cursor, answers.length - 1)];
  cursor++;
  if (answer === null) {
    return Promise.reject(
      new Error(`${LABEL}: no answer for ${method} ${url}; FLAG_HARNESS_ANSWERS holds ${answers.length}`)
    );
  }
  if (answer.fetchFailed) {
    const cause = Object.assign(new Error(answer.fetchFailed), { code: String(answer.fetchFailed).split(" ")[0] });
    return Promise.reject(new TypeError("fetch failed", { cause }));
  }
  const c = new URL(url).searchParams.get("c") ?? "";
  const k1 = answer.k1 === "$c" ? c : answer.k1 ?? "";
  return new Response(JSON.stringify({ tag: "withdrawRequest", k1, callback: "https://callback.invalid/cb" }), {
    status: answer.status ?? 200,
    headers: { "content-type": "application/json" },
  });
};

if (process.env.FLAG_HARNESS_NO_GUARD === "1") {
  console.log(`${LABEL}: the network guard is disabled by FLAG_HARNESS_NO_GUARD`);
} else {
  guardNetwork(LABEL);
}
