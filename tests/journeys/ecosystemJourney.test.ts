// The first cross-project journey on the node tier: the Worker's own fetch
// handler with the in-memory Durable Object, the NTAG 424 model programmed
// over APDUs, and the adapter fakes as the Cashu backend and the Lightning
// node. The integration tier replays the same legs through the real pipeline
// and must print the same verdict.

import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { writeFileSync } from "node:fs";
import path from "node:path";
import { handleRequest } from "../../index.js";
import { buildCardTestEnv, type TestEnv } from "../testHelpers.js";
import { corruptHex, modelCardFor, type JourneyCard } from "./cards.js";
import { ECOSYSTEM_GOLDEN, ECOSYSTEM_GOLDEN_SEED } from "./ecosystemGolden.js";
import {
  ecosystemUid,
  formatEcosystemTranscript,
  formatEcosystemVerdict,
  loadEcosystem,
  makeStubbedBackends,
  runEcosystemJourney,
  type EcosystemPorts,
  type EcosystemTranscript,
} from "./ecosystem.js";
import { workerFetchPort } from "./ports.js";

/**
 * ECOSYSTEM_RECORD=1 rewrites ./ecosystemGolden.ts from this tier's verdict
 * instead of comparing with it. A recording is a decision: read the diff.
 */
const RECORD = process.env.ECOSYSTEM_RECORD === "1";
const SEED = ECOSYSTEM_GOLDEN_SEED;
const ORIGIN = "https://boltcard.test";
const realFetch = globalThis.fetch;

afterAll(() => {
  if (!RECORD) return;
  const lines = [
    "// The recorded verdict of the first cross-project journey (./ecosystem.json),",
    "// printed by the node tier and compared with by every executor.",
    `// Recorded by: ECOSYSTEM_RECORD=1 npx vitest run tests/journeys/ecosystemJourney.test.ts (seed ${SEED}).`,
    "// A change here is a change in what reaches the Worker, in what the Worker",
    "// answers, or in what it asks of a settlement backend: read it before accepting it.",
    `export const ECOSYSTEM_GOLDEN_SEED = ${JSON.stringify(SEED)};`,
    `export const ECOSYSTEM_GOLDEN = ${JSON.stringify(recorded)};`,
    "",
  ];
  writeFileSync(path.join(import.meta.dirname, "ecosystemGolden.ts"), lines.join("\n"));
});

let recorded = "";

/** A fresh Worker, the card `cardFor` makes, and the stubs. Nothing is sent until `run` installs the stubs as `fetch`. */
function world(uid: string, cardFor: (uid: string) => JourneyCard = (uid) => modelCardFor(uid, SEED)): { env: TestEnv; ports: EcosystemPorts } {
  const env = buildCardTestEnv({ operatorAuth: true });
  const stubs = makeStubbedBackends();
  const ports: EcosystemPorts = {
    executor: "worker-fetch/model",
    card: cardFor(uid),
    http: workerFetchPort((request) => handleRequest(request, env), ORIGIN),
    async cardObject(uid, route, init) {
      const stub = env.CARD_REPLAY.get(env.CARD_REPLAY.idFromName(uid.toLowerCase()));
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
  return { env, ports };
}

/** The journey once, in a fresh world whose stubs are the Worker's `fetch`. */
async function run(overrides: Parameters<typeof loadEcosystem>[0] = {}, cardFor?: (uid: string) => JourneyCard): Promise<{ transcript: EcosystemTranscript; ports: EcosystemPorts }> {
  const { ports } = world(await ecosystemUid(SEED), cardFor);
  globalThis.fetch = ports.stubs.fetch;
  const transcript = await runEcosystemJourney(loadEcosystem(overrides), SEED, ports);
  return { transcript, ports };
}

beforeEach(() => {
  globalThis.fetch = realFetch;
});

afterEach(() => {
  globalThis.fetch = realFetch;
});

describe("the ecosystem journey is declared", () => {
  it("three legs on one card: programmer and verification, Cashu, Lightning", () => {
    const file = loadEcosystem();
    expect(file.legs.map((leg) => leg.id)).toEqual(["ecosystem-program-and-verify", "ecosystem-cashu-withdraw", "ecosystem-lightning-withdraw"]);
    expect(file.legs.map((leg) => leg.settlement)).toEqual(["fakewallet", "cashu", "lightning"]);
    expect(file.pullPaymentId).toMatch(/^[a-zA-Z0-9]{20,}$/);
    expect(file.backends.cashu.backend_url).not.toMatch(/psbt\.me/);
  });

  it("a leg that needs a capability it does not declare is reported failed before anything is sent", async () => {
    const file = loadEcosystem();
    const source = file.legs[0]!;
    const undeclared = { ...file, legs: [{ ...source, steps: source.steps.slice(0, 1) }, ...file.legs.slice(1)] };
    undeclared.legs[0]!.needs = ["card.tap", "http"];
    const { ports } = world(await ecosystemUid(SEED));
    globalThis.fetch = ports.stubs.fetch;
    const transcript = await runEcosystemJourney(undeclared, SEED, ports);
    expect(transcript.result).toBe("failed");
    expect(transcript.legs[0]).toMatchObject({ outcome: "failed", steps: [] });
    expect(transcript.legs[0]?.reason).toMatch(/needs card\.provision, which the journey does not declare/);
    expect(transcript.legs[1]?.outcome).toBe("skipped");
  });
});

describe("the first cross-project journey", () => {
  it("passes its three legs on the model card and the verdict reads as recorded", async () => {
    const { transcript, ports } = await run();
    const text = formatEcosystemTranscript(transcript);
    console.log(text);
    expect(ports.stubs.refused).toEqual([]);
    expect(transcript.result, text).toBe("passed");
    expect(transcript.legs.map((leg) => leg.outcome)).toEqual(["passed", "passed", "passed"]);
    expect(transcript.legs.map((leg) => leg.observations.length)).toEqual([2, 8, 7]);
    const verdict = formatEcosystemVerdict(transcript);
    if (RECORD) {
      recorded = verdict;
      return;
    }
    expect(verdict, "the verdict differs from ecosystemGolden.ts").toBe(ECOSYSTEM_GOLDEN);
  });

  it("two runs in fresh storage print the same verdict and carry the same digest", async () => {
    const first = (await run()).transcript;
    const second = (await run()).transcript;
    expect(formatEcosystemTranscript(second)).toBe(formatEcosystemTranscript(first));
    expect(second.digest).toBe(first.digest);
  });

  it("leg 1: the card is programmed over APDUs as the reference programmer does, and the Worker refuses a flipped CMAC", async () => {
    const { transcript } = await run();
    const leg = transcript.legs[0]!;
    expect(leg.steps[0]?.how).toBe("apdu-write");
    expect(leg.observations).toEqual([
      { field: "programmed-by", expected: "apdu-write", actual: "apdu-write", ok: true },
      { field: "tampered-cmac-refused", expected: "403", actual: "403", ok: true },
    ]);
  });

  it("leg 2: the Worker hands the tap's bytes and its CMAC verdict to the Cashu backend, and keeps no balance", async () => {
    const { transcript, ports } = await run();
    const leg = transcript.legs[1]!;
    const tap = leg.steps[0]!.tap!;
    const asked = ports.stubs.cashuRequests;
    expect(asked).toHaveLength(1);
    const url = new URL(asked[0]!.url);
    expect(`${url.origin}${url.pathname}`).toBe("https://cashu.example.com/boltcard");
    expect(url.searchParams.get("p")).toBe(tap.p);
    expect(url.searchParams.get("c")).toBe(tap.c);
    expect(asked[0]!.headers["x-boltcard-cmac-validated"]).toBe("true");
    expect(asked[0]!.headers["x-boltcard-uid"]).toBe(transcript.uid.toLowerCase());
    expect(leg.observations.every((entry) => entry.ok)).toBe(true);
    // The Cashu leg asks nothing of the Lightning node.
    expect(leg.observations).toContainEqual({ field: "lightning-node-untouched", expected: "0", actual: "0", ok: true });
    expect(leg.observations).toContainEqual({ field: "worker-ledger-balance", expected: "0", actual: "0", ok: true });
  });

  it("leg 3: the callback pays the wallet's invoice through the Lightning node exactly once", async () => {
    const { transcript, ports } = await run();
    const leg = transcript.legs[2]!;
    expect(leg.steps.map((step) => [step.id, step.status])).toEqual([
      ["tap-asks-the-worker", 200],
      ["wallet-holds-an-invoice", 200],
      ["callback-pays-through-the-node", 200],
      ["same-callback-again-is-refused", 409],
    ]);
    const asked = ports.stubs.lightningRequests;
    expect(asked).toHaveLength(1);
    expect(asked[0]!.method).toBe("POST");
    expect(new URL(asked[0]!.url).pathname).toBe("/v1/pay");
    expect(asked[0]!.headers.rune).toBe(loadEcosystem().backends.lightning.rune);
    const sent = JSON.parse(asked[0]!.body ?? "{}") as { bolt11?: string };
    expect(sent.bolt11).toMatch(/^ln[a-z0-9]{20,}$/i);
    expect(ports.stubs.lightning.paidInvoices.has(sent.bolt11!)).toBe(true);
    // The Cashu leg's one request to the mint; the Lightning leg added none.
    expect(ports.stubs.cashuRequests).toHaveLength(1);
    expect(leg.observations).toContainEqual({ field: "worker-ledger-balance", expected: "0", actual: "0", ok: true });
    // The verdict carries the invoice as its shape only.
    expect(formatEcosystemVerdict(transcript)).toContain("pr=<redacted:invoice.pr>");
    expect(formatEcosystemVerdict(transcript)).not.toMatch(/lnbc/);
  });
});

describe("a leg is reported, never passed", () => {
  it("a card that holds another CMAC key fails the verification leg; the legs after it are skipped", async () => {
    const wrongKey = (uid: string): JourneyCard => {
      const inner = modelCardFor(uid, SEED);
      return Object.create(inner, {
        loadKeys: {
          value: async (keys: Parameters<JourneyCard["loadKeys"]>[0]) => inner.loadKeys({ ...keys, k2: corruptHex(keys.k2) }),
        },
      }) as JourneyCard;
    };
    const { transcript, ports } = await run({}, wrongKey);
    const text = formatEcosystemTranscript(transcript);
    expect(transcript.result, text).toBe("failed");
    const [first, second, third] = transcript.legs as [EcosystemTranscript["legs"][number], EcosystemTranscript["legs"][number], EcosystemTranscript["legs"][number]];
    expect(first.outcome).toBe("failed");
    expect(first.reason).toMatch(/^tap-is-verified: status: Worker answered 403/);
    expect([second.outcome, third.outcome]).toEqual(["skipped", "skipped"]);
    expect(ports.stubs.cashuRequests).toHaveLength(0);
    expect(ports.stubs.lightningRequests).toHaveLength(0);
  });

  it("a Lightning node that refuses the payment fails the leg and names the step", async () => {
    const { ports } = world(await ecosystemUid(SEED));
    ports.stubs.lightning.setBehaviour({ kind: "payment_failure" });
    globalThis.fetch = ports.stubs.fetch;
    const transcript = await runEcosystemJourney(loadEcosystem(), SEED, ports);
    expect(transcript.result).toBe("failed");
    expect(transcript.legs[2]).toMatchObject({ outcome: "failed" });
    expect(transcript.legs[2]?.reason).toMatch(/^callback-pays-through-the-node: status: Worker answered 500/);
    expect(transcript.legs[2]?.steps.at(-1)).toMatchObject({ outcome: "skipped" });
    expect(transcript.legs[0]?.outcome).toBe("passed");
    expect(transcript.legs[1]?.outcome).toBe("passed");
  });

  it("a Cashu backend on a host no stub answers: the call is refused before it leaves, the leg fails", async () => {
    const { transcript, ports } = await run({ cashu: { backend_url: "https://mint.example.org/boltcard" } });
    expect(transcript.result).toBe("failed");
    expect(transcript.legs[1]).toMatchObject({ outcome: "failed" });
    expect(ports.stubs.refused).toEqual(["mint.example.org"]);
    expect(ports.stubs.cashuRequests).toHaveLength(0);
    // The Worker answered its own refusal; the verdict says which step.
    expect(transcript.legs[1]?.reason).toMatch(/^tap-is-relayed-to-the-mint: status: Worker answered 5\d\d/);
  });

  it("a missing rune is refused by the Worker before anything is sent to the node", async () => {
    const { transcript, ports } = await run({ lightning: { host: "https://cln.example.com", rune: "" } });
    expect(transcript.legs[2]).toMatchObject({ outcome: "failed" });
    expect(ports.stubs.lightningRequests).toHaveLength(0);
    expect(transcript.legs[2]?.reason).toMatch(/^callback-pays-through-the-node: status: Worker answered 400/);
  });

  it("the stub layer answers only its two hosts", async () => {
    const stubs = makeStubbedBackends();
    await expect(stubs.fetch("https://wallet.example.org/x")).rejects.toThrow(/no stub answers wallet\.example\.org/);
    expect(stubs.refused).toEqual(["wallet.example.org"]);
    const answer = stubs.fetch(
      new Request("https://cln.example.com/v1/pay", { method: "POST", headers: { Rune: "r" }, body: JSON.stringify({ bolt11: "lnbc1" }) }),
    );
    await expect(answer).resolves.toMatchObject({ status: 201 });
    expect(stubs.lightningRequests).toHaveLength(1);
    expect(stubs.refused).toEqual(["wallet.example.org"]);
  });
});
