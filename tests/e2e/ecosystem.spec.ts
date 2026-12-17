// The ecosystem journey (ECO-03, ECO-04, ECO-05) in the browser tier, on
// wrangler's createTestHarness() — the third software executor of
// docs/engineering-campaign/ecosystem/E2E-MATRIX.md, the one that was
// "missing" there.
//
// Why this was impossible before (E2E-MATRIX.md point 3): the browser tier's
// Worker was a detached `wrangler dev` process; nothing on the page's side
// could answer that process's outbound calls to cashu.example.com and
// cln.example.com. The test harness runs the Worker in THIS process and
// routes every outbound fetch through the harness's outboundService hook —
// the Node process's globalThis.fetch — which is exactly where the journey's
// own stub layer (tests/journeys/ecosystem.ts makeStubbedBackends, the same
// adapter fakes the node and pipeline tiers use) answers. One stub layer now
// serves every executor tier.
//
// Isolation, in order:
//   - the harness binds 127.0.0.1 with an ephemeral port and throwaway
//     storage (persist:false inside the harness);
//   - while the harness is up, globalThis.fetch IS the journey's stub layer:
//     it answers the two stub hosts and refuses every other host before a
//     packet leaves the process — the same guard the node tier installs;
//   - the browser context is the suite's loopback-only one when the run came
//     through the standard config (this spec additionally never navigates
//     anywhere but the harness URL).
//
// ECO-05 needs "one verdict on every executor": this spec asserts the browser
// tier prints the SAME golden verdict the node and pipeline tiers print,
// digest for digest (the transcript normalises the origin to <origin>).
//
// Run: node scripts/dev/ecosystem-browser.mjs
// (a thin runner that sets PLAYWRIGHT_BASE_URL to the harness and runs only
// this spec; skips itself when the campaign flag is absent)

import { expect, test } from "@playwright/test";
import { createTestHarness, type TestHarness } from "wrangler";
import { modelCardFor, type JourneyCard } from "../journeys/cards.js";
import { ECOSYSTEM_GOLDEN, ECOSYSTEM_GOLDEN_SEED } from "../journeys/ecosystemGolden.js";
import {
  ecosystemUid,
  formatEcosystemTranscript,
  formatEcosystemVerdict,
  loadEcosystem,
  makeStubbedBackends,
  runEcosystemJourney,
  type EcosystemPorts,
  type EcosystemTranscript,
} from "../journeys/ecosystem.js";
import { browserHttpPort } from "../journeys/browser.js";

// The spec runs only when the campaign harness executor asked for it. The
// standard local/CI suites never set the flag, so there it skips — the
// ecosystem browser run is its own bounded campaign command.
const RUN = process.env.ECOSYSTEM_BROWSER === "1";
test.skip(!RUN, "the ecosystem browser executor runs through node scripts/dev/ecosystem-browser.mjs");

/** The harness server, the Worker's loopback URL, and the replaced fetch — module scope: one per test worker. */
let server: TestHarness | null = null;
let harnessUrl = "";
let realFetch: typeof globalThis.fetch | null = null;
const stubs = RUN ? makeStubbedBackends() : null;

test.beforeAll(async () => {
  // Start the Worker in this process. persist:false: throwaway storage; the
  // harness's proxy binds 127.0.0.1 on an ephemeral port.
  server = createTestHarness({ workers: [{ configPath: "./wrangler.toml" }] });
  const { url } = await server.listen();
  harnessUrl = url.href;
  // From here until afterAll, every outbound fetch of the Worker goes through
  // the journey's stub layer. Nothing else can leave this process.
  realFetch = globalThis.fetch;
  globalThis.fetch = stubs!.fetch;
});

test.afterAll(async () => {
  if (realFetch) globalThis.fetch = realFetch;
  if (server) await server.close();
});

test.describe("the ecosystem journey in the browser tier", () => {
  test("prints the verdict every software executor prints (ECO-03, ECO-04, ECO-05)", async ({ page }) => {
    test.setTimeout(180_000);

    // The browser page reaches the Worker on the harness's loopback URL; the
    // page's own fetch is the HTTP port — the same port the other browser
    // journeys use (operator session and CSRF cookie included).
    await page.goto(`${harnessUrl}login`, { waitUntil: "domcontentloaded" });
    const http = await browserHttpPort(page);
    expect(http.capabilities).toContain("http");

    // The card: the NTAG 424 model programmed over APDUs in this process —
    // the same card the node tier's executor uses, so the taps are identical.
    const uid = await ecosystemUid(ECOSYSTEM_GOLDEN_SEED);
    const card: JourneyCard = modelCardFor(uid, ECOSYSTEM_GOLDEN_SEED);

    // The card's Durable Object as an operator's tool reaches it, through the
    // harness's own binding (in-process, no network).
    const env = await server!.getWorker().getEnv();
    const cardObject: EcosystemPorts["cardObject"] = async (cardUid, route, init) => {
      const stub = env.CARD_REPLAY.get(env.CARD_REPLAY.idFromName(cardUid.toLowerCase()));
      const response = await stub.fetch(
        new Request(`https://card-replay.internal${route}`, {
          method: init.method,
          headers: init.json === undefined ? {} : { "content-type": "application/json" },
          body: init.json === undefined ? undefined : JSON.stringify(init.json),
        }),
      );
      return { status: response.status, text: await response.text() };
    };

    const ports: EcosystemPorts = {
      executor: "browser/harness+model",
      card,
      http,
      cardObject,
      stubs: stubs!,
    };

    const transcript: EcosystemTranscript = await runEcosystemJourney(loadEcosystem(), ECOSYSTEM_GOLDEN_SEED, ports);
    const text = formatEcosystemTranscript(transcript);
    console.log(text);

    // ECO-05: the same verdict, digest for digest, as the node and pipeline tiers.
    expect(transcript.result, text).toBe("passed");
    expect(formatEcosystemVerdict(transcript), "the browser tier must print the verdict the node tier recorded").toBe(ECOSYSTEM_GOLDEN);
    // And no outbound call left the process for a host the stubs do not answer.
    expect(stubs!.refused, "every outbound call was answered by a stub").toEqual([]);
  });
});
