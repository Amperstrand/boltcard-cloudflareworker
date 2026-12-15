// Integration test: the first cross-project journey through the real pipeline
// (router, handlers, Durable Object, KV). It replays the legs of
// tests/journeys/ecosystem.json on the NTAG 424 model programmed over APDUs,
// switches the card's settlement backend through the Durable Object's own
// routes, and must print the verdict the node tier recorded.
//
// One run per file: the storage is the file's, and the journey is the story
// of one card.

import { env, exports } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";
import { modelCardFor } from "../journeys/cards.js";
import { ECOSYSTEM_GOLDEN, ECOSYSTEM_GOLDEN_SEED } from "../journeys/ecosystemGolden.js";
import {
  ecosystemUid,
  formatEcosystemTranscript,
  formatEcosystemVerdict,
  loadEcosystem,
  makeStubbedBackends,
  runEcosystemJourney,
  type EcosystemPorts,
  type LegVerdict,
} from "../journeys/ecosystem.js";
import { workerFetchPort } from "../journeys/ports.js";

const SEED = ECOSYSTEM_GOLDEN_SEED;

afterEach(() => {
  vi.restoreAllMocks();
});

describe("the first cross-project journey through the real pipeline", () => {
  it("passes its three legs, prints the verdict the node tier recorded, and asks each stub what the verdict says", async () => {
    const uid = await ecosystemUid(SEED);
    const stubs = makeStubbedBackends();
    const ports: EcosystemPorts = {
      executor: "pipeline/model",
      card: modelCardFor(uid, SEED),
      http: workerFetchPort((request) => exports.default.fetch(request), "http://localhost", ["http"]),
      async cardObject(cardUid, route, init) {
        const stub = env.CARD_REPLAY.get(env.CARD_REPLAY.idFromName(cardUid.toLowerCase()));
        const response = await stub.fetch(
          new Request(`https://card-replay.internal${route}`, {
            method: init.method,
            headers: init.json === undefined ? {} : { "content-type": "application/json" },
            body: init.json === undefined ? undefined : JSON.stringify(init.json),
          }),
        );
        return { status: response.status, text: await response.text() };
      },
      stubs,
    };
    vi.spyOn(globalThis, "fetch").mockImplementation(stubs.fetch);

    const transcript = await runEcosystemJourney(loadEcosystem(), SEED, ports);
    const text = formatEcosystemTranscript(transcript);
    console.log(text);
    expect(stubs.refused).toEqual([]);
    expect(transcript.result, text).toBe("passed");
    expect(transcript.legs.map((leg) => leg.outcome)).toEqual(["passed", "passed", "passed"]);
    expect(formatEcosystemVerdict(transcript), "the pipeline's verdict differs from ecosystemGolden.ts").toBe(ECOSYSTEM_GOLDEN);

    // The stubs hold what the verdict says they hold.
    const [programmed, cashu, lightning] = transcript.legs as [EcosystemTranscriptLeg, EcosystemTranscriptLeg, EcosystemTranscriptLeg];
    expect(programmed.steps[0]?.how).toBe("apdu-write");
    expect(stubs.cashuRequests).toHaveLength(1);
    const relayed = new URL(stubs.cashuRequests[0]!.url);
    expect(`${relayed.origin}${relayed.pathname}`).toBe("https://cashu.example.com/boltcard");
    expect(relayed.searchParams.get("p")).toBe(cashu.steps[0]?.tap?.p);
    expect(relayed.searchParams.get("c")).toBe(cashu.steps[0]?.tap?.c);
    expect(stubs.cashuRequests[0]!.headers["x-boltcard-cmac-validated"]).toBe("true");
    expect(lightning.steps.map((step) => step.status)).toEqual([200, 200, 200, 409]);
    expect(stubs.lightningRequests).toHaveLength(1);
    expect(stubs.lightningRequests[0]!.method).toBe("POST");
    expect(new URL(stubs.lightningRequests[0]!.url).pathname).toBe("/v1/pay");
    expect(stubs.lightning.paidInvoices.size).toBe(1);
  });
});

type EcosystemTranscriptLeg = LegVerdict;
