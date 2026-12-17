// The ecosystem journey (ECO-03, ECO-04, ECO-05) in the browser tier, on
// wrangler's createTestHarness(): the third software executor of
// docs/engineering-campaign/ecosystem/E2E-MATRIX.md, the one that was "missing"
// there (DECISIONS.md M-001, ADR-M1).
//
// Why this could not run before (E2E-MATRIX.md point 3): the browser tier's
// Worker was a detached `wrangler dev` process; nothing on the page's side could
// answer that process's outbound calls to cashu.example.com and
// cln.example.com. The test harness runs the Worker in THIS process and routes
// every outbound fetch through the Node process's globalThis.fetch — which is
// where the journey's own stub layer (tests/journeys/ecosystem.ts
// makeStubbedBackends, the same adapter fakes the node and pipeline tiers use)
// answers. One stub layer serves every executor tier. That the harness reads the
// process fetch when each call is made is held by scripts/dev/harness-outbound-probe.mjs.
//
// Isolation, in order:
//   - the harness binds 127.0.0.1 with an ephemeral port and throwaway storage;
//   - from before the Worker exists until after it is closed, this process's
//     fetch IS the journey's stub layer: it answers the two stub hosts and
//     records and refuses every other host before a packet leaves the process
//     (the same guard the node tier installs). A refusal is not a network
//     failure as the Worker sees it: under the harness it arrives as a 500
//     response carrying the error's text. What the run holds to is the stub
//     layer's own record, asserted here and again after teardown;
//   - the page asks nothing of any origin but the harness: a request to another
//     origin is refused before it is sent and fails the run.
//
// ECO-05 needs "one verdict on every executor": this spec asserts the browser
// tier prints the SAME golden verdict the node and pipeline tiers print, digest
// for digest (the transcript normalises the origin to <origin>).
//
// Run: node scripts/dev/ecosystem-browser.mjs (npm run test:e2e:ecosystem), the
// runner that sets ECOSYSTEM_BROWSER=1 and checks the report. The SPEC skips
// itself when that flag is absent, so the standard suites never run it.

import { expect, test, type Page } from "@playwright/test";
import path from "node:path";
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
import { browserHttpPort, hasOperatorSession } from "../journeys/browser.js";
import { OPERATOR_PIN } from "./helpers.js";

// The spec runs only when the ecosystem browser executor asked for it. The
// standard local and CI suites never set the flag, so there it skips.
const RUN = process.env.ECOSYSTEM_BROWSER === "1";
test.skip(!RUN, "the ecosystem browser executor runs through node scripts/dev/ecosystem-browser.mjs");

/** With root: this repository's Worker, wherever the test worker's cwd is. */
const REPO_ROOT = path.resolve(import.meta.dirname, "..", "..");
/** Starting and stopping the harness is part of the run. */
const HARNESS_TIMEOUT_MS = 180_000;

/** One harness per test worker, up from beforeAll to afterAll. */
let server: TestHarness | null = null;
let harnessOrigin = "";
let realFetch: typeof globalThis.fetch | null = null;
const stubs = RUN ? makeStubbedBackends() : null;

test.beforeAll(async () => {
  test.setTimeout(HARNESS_TIMEOUT_MS);
  if (!stubs) return;
  // Before the Worker exists, so no outbound call of its life can bypass the stubs.
  realFetch = globalThis.fetch;
  globalThis.fetch = stubs.fetch;
  server = createTestHarness({ root: REPO_ROOT, workers: [{ configPath: "./wrangler.toml" }] });
  const { url } = await server.listen();
  harnessOrigin = url.origin;
});

test.afterAll(async () => {
  test.setTimeout(HARNESS_TIMEOUT_MS);
  if (!server || !stubs) return;
  try {
    // Closed before the fetch is restored: a call the Worker still makes while
    // it shuts down meets the stub layer, not the network.
    await server.close();
  } finally {
    if (realFetch) globalThis.fetch = realFetch;
  }
  expect(stubs.refused, "an outbound call was refused during the run, teardown included").toEqual([]);
});

test.describe("the ecosystem journey in the browser tier", () => {
  test("prints the verdict every software executor prints (ECO-03, ECO-04, ECO-05)", async ({ page }) => {
    test.setTimeout(HARNESS_TIMEOUT_MS);
    const harness = server;
    const backends = stubs;
    if (!harness || !backends) throw new Error("the harness did not start");

    // The page reaches the Worker on the harness's origin and nowhere else: a
    // request to another origin is refused here, before it is sent, and fails
    // the run.
    const elsewhere: string[] = [];
    await page.route("**/*", (route) => {
      const target = new URL(route.request().url());
      if ((target.protocol !== "http:" && target.protocol !== "https:") || target.origin === harnessOrigin) {
        return route.continue();
      }
      elsewhere.push(target.href);
      return route.abort("blockedbyclient");
    });

    await page.goto(`${harnessOrigin}/login`, { waitUntil: "domcontentloaded" });
    expect(new URL(page.url()).origin).toBe(harnessOrigin);

    // The operator session the journey uses is minted by the Worker under test.
    // The suite's saved login (globalSetup) was minted by the runner's harness;
    // when its cookie does not carry over, the page logs in here.
    if (!(await hasOperatorSession(page))) {
      await loginAsOperator(page);
    }
    // The page's own fetch is the HTTP port: the same port the other browser
    // journeys use, operator session and CSRF cookie included.
    const http = await browserHttpPort(page);
    expect(http.capabilities).toEqual(["http", "http.operator"]);

    // The card: the NTAG 424 model programmed over APDUs in this process, the
    // same card the node tier's executor uses, so the taps are identical.
    const uid = await ecosystemUid(ECOSYSTEM_GOLDEN_SEED);
    const card: JourneyCard = modelCardFor(uid, ECOSYSTEM_GOLDEN_SEED);

    // The card's Durable Object as an operator's tool reaches it, through the
    // harness's own binding (in process, no network).
    const env = await harness.getWorker().getEnv();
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
      stubs: backends,
    };

    const transcript: EcosystemTranscript = await runEcosystemJourney(loadEcosystem(), ECOSYSTEM_GOLDEN_SEED, ports);
    const text = formatEcosystemTranscript(transcript);
    console.log(text);

    // ECO-05: the same verdict, digest for digest, as the node and pipeline tiers.
    expect(transcript.result, text).toBe("passed");
    expect(formatEcosystemVerdict(transcript), "the browser tier must print the verdict the node tier recorded").toBe(ECOSYSTEM_GOLDEN);

    // The isolation claims, each by what the run observed.
    // Positive: the Worker's settlement calls were answered by the stubs, which
    // they could only be through the process fetch the harness routes them to.
    expect(backends.cashuRequests.length, "the Cashu stand-in served the Worker").toBeGreaterThan(0);
    expect(backends.lightningRequests.length, "the Lightning stand-in served the Worker").toBeGreaterThan(0);
    // Negative: nothing was asked of a host the stubs do not answer, and the
    // page asked nothing of another origin.
    expect(backends.refused, "every outbound call was answered by a stub").toEqual([]);
    expect(elsewhere, "every request of the page stayed on the harness").toEqual([]);
  });
});

async function loginAsOperator(page: Page): Promise<void> {
  await page.goto(`${harnessOrigin}/operator/login`, { waitUntil: "domcontentloaded" });
  await page.locator('input[name="pin"]').fill(OPERATOR_PIN);
  await page.locator('button[type="submit"]').click();
  await page.waitForURL("**/operator/pos**", { timeout: 15_000 });
  await page.goto(`${harnessOrigin}/login`, { waitUntil: "domcontentloaded" });
}
