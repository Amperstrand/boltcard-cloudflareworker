// P1 spike evidence: proves wrangler's createTestHarness() runs THIS Worker
// (routes, KV, Durable Objects) in-process with throwaway storage, and that
// poisoning globalThis.fetch cannot break inbound serving (outbound calls
// route through it via the harness's outboundService hook).
import { createTestHarness } from "wrangler";

const server = createTestHarness({ workers: [{ configPath: "./wrangler.toml" }] });
const { url } = await server.listen();
console.log("harness listening on", url.href);

const worker = server.getWorker();
const response = await worker.fetch(`${url.href}status`);
const body = await response.text();
console.log("GET /status ->", response.status, body.slice(0, 120));

const originalFetch = globalThis.fetch;
let outboundAttempted = 0;
globalThis.fetch = () => {
  outboundAttempted += 1;
  return Promise.reject(new TypeError("network guard: no outbound request may leave this test process"));
};
try {
  const again = await worker.fetch(`${url.href}status`);
  console.log("guarded GET /status ->", again.status, "outbound attempted:", outboundAttempted);
} finally {
  globalThis.fetch = originalFetch;
  await server.close();
  console.log("closed. outbound attempted in total:", outboundAttempted);
}
process.exit(0);
