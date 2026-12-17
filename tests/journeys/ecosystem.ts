// The first cross-project journey. A card is programmed the way the reference
// programmer programs it, taps, is verified by the Worker, and is then settled
// twice: once against a stub Cashu backend and once against a stub Lightning
// node. Every project the journey crosses outside this repository is a
// stand-in here; which one is written into the verdict.
//
// The legs (./ecosystem.json) are ordinary journeys: ./runner.ts replays their
// steps on ONE card. Between two legs the card's settlement backend is
// switched the way an operator's tool switches it (the card's Durable Object
// answers /get-config and /set-config). What the stubs were asked, and what
// they hold afterwards, is observed and enters the verdict as checks.
//
// Nothing in this file reaches a network. The Worker's outbound calls go to a
// stub layer that answers for two hosts and refuses every other one.

import * as v from "valibot";
import { makeFakeCashu, makeFakeClnRest, type FakeClnRestService, type FakeFetchService, type RecordedRequest } from "../adapters/fakes/index.js";
import type { JourneyCard } from "./cards.js";
import { corruptHex } from "./cards.js";
import { runJourney, sha256Hex, uidFor, type Check, type HttpPort, type StepRecord } from "./runner.js";
import { journeySchema, stepSchema, type Journey, type Json } from "./schema.js";
import ecosystemJson from "./ecosystem.json" with { type: "json" };

/** Which project stands on the other side of each settlement leg, and under what name the stub answers. */
export const STUB_HOSTS = { cashu: "cashu.example.com", lightning: "cln.example.com" } as const;

const legSchema = v.object({
  ...journeySchema.entries,
  /** The repositories this leg crosses, by name. */
  crosses: v.array(v.string()),
  /** The card's settlement backend during this leg. */
  settlement: v.picklist(["fakewallet", "cashu", "lightning"]),
});

export const ecosystemSchema = v.object({
  pullPaymentId: v.string(),
  backends: v.object({
    cashu: v.object({ backend_url: v.string() }),
    lightning: v.object({ host: v.string(), rune: v.string() }),
  }),
  legs: v.array(legSchema),
});

export type Leg = v.InferOutput<typeof legSchema>;
export type EcosystemFile = v.InferOutput<typeof ecosystemSchema>;
export { stepSchema };

/** The legs as declared, validated against the journey schema. */
export function parseEcosystem(text: string): EcosystemFile {
  return v.parse(ecosystemSchema, JSON.parse(text));
}

export function loadEcosystem(overrides: Partial<EcosystemFile["backends"]> = {}): EcosystemFile {
  const file = parseEcosystem(JSON.stringify(ecosystemJson));
  return { ...file, backends: { ...file.backends, ...overrides } };
}

/** The one card the journey runs on: its identifier is exact for the seed. */
export async function ecosystemUid(seed: string): Promise<string> {
  return uidFor(seed, "ecosystem", "model");
}

// ── The stub layer ──────────────────────────────────────────────────────────

export interface StubbedBackends {
  fetch: typeof globalThis.fetch;
  readonly cashuRequests: readonly RecordedRequest[];
  readonly lightningRequests: readonly RecordedRequest[];
  readonly lightning: FakeClnRestService;
  /** Hosts the Worker asked for that no stub answers. Empty in a passing run. */
  readonly refused: readonly string[];
  reset(): void;
}

/**
 * One `fetch` for the Worker's outbound calls: the Cashu stand-in answers on
 * its host, the Lightning stand-in on its own, and anything else is refused
 * before a packet leaves. Both stand-ins are the adapter fakes of
 * tests/adapters/fakes, which the adapter contract tests hold to the real
 * backends' shapes.
 */
export function makeStubbedBackends(): StubbedBackends {
  const cashu: FakeFetchService = makeFakeCashu({ behaviour: "success" });
  const lightning = makeFakeClnRest({ behaviour: "success" });
  const refused: string[] = [];

  const guarded = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const raw = input instanceof Request ? input.url : String(input);
    let host = raw;
    try {
      host = new URL(raw).host;
    } catch {
      // Not a URL: refused by its raw text below.
    }
    if (host === STUB_HOSTS.cashu) return cashu.fetch(input, init);
    if (host === STUB_HOSTS.lightning) return lightning.fetch(input, init);
    refused.push(host);
    throw new TypeError(`no stub answers ${host || "<nothing>"}: the journey makes no real network call`);
  };

  return {
    fetch: guarded as typeof globalThis.fetch,
    get cashuRequests() {
      return cashu.requests;
    },
    get lightningRequests() {
      return lightning.requests;
    },
    lightning,
    get refused() {
      return refused;
    },
    reset() {
      cashu.reset();
      lightning.reset();
      refused.length = 0;
    },
  };
}

// ── Ports and verdicts ──────────────────────────────────────────────────────

export interface EcosystemPorts {
  /** The executor's name, for the verdict. */
  executor: string;
  card: JourneyCard;
  http: HttpPort;
  /** The card's Durable Object as an operator's tool reaches it: one request to one of its routes. */
  cardObject(uid: string, route: string, init: { method: "GET" | "POST"; json?: Json }): Promise<{ status: number; text: string }>;
  /** The stubs the Worker's settlement adapters talk to. */
  stubs: StubbedBackends;
}

export interface LegVerdict {
  id: string;
  title: string;
  crosses: readonly string[];
  settlement: Leg["settlement"];
  outcome: "passed" | "failed" | "skipped";
  reason: string | null;
  steps: StepRecord[];
  /** What the stubs and the card's object were asked and hold: one check per observation. */
  observations: Check[];
}

export interface EcosystemTranscript {
  seed: string;
  executor: string;
  card: string;
  uid: string;
  legs: LegVerdict[];
  result: LegVerdict["outcome"];
  digest: string;
}

interface ObservationContext {
  uid: string;
  http: HttpPort;
  cardObject: EcosystemPorts["cardObject"];
  stubs: StubbedBackends;
  steps: StepRecord[];
}

const check = (field: string, expected: string, actual: string): Check => ({ field, expected, actual, ok: actual === expected });
const tapOf = (steps: StepRecord[], stepId: string) => {
  const step = steps.find((entry) => entry.id === stepId);
  if (!step?.tap) throw new Error(`step ${stepId} took no tap`);
  return step.tap;
};

/** The Worker's own ledger for the card: 0 unless this leg debited it. */
async function workerLedger(ctx: ObservationContext): Promise<Check> {
  const answer = await ctx.cardObject(ctx.uid, "/balance", { method: "GET" });
  const body = JSON.parse(answer.text) as { balance?: unknown };
  return check("worker-ledger-balance", "0", answer.status === 200 ? String(body.balance) : `<status ${answer.status}>`);
}

const OBSERVATIONS: Record<string, (ctx: ObservationContext) => Promise<Check[]> | Check[]> = {
  "ecosystem-program-and-verify": async (ctx) => {
    const tap = tapOf(ctx.steps, "tap-is-verified");
    // The same tap with one digit of its CMAC flipped: a 200 above proves the Worker answered; the 403 proves it verified.
    const tampered = await ctx.http.request(`/?p=${tap.p}&c=${corruptHex(tap.c)}`, { method: "GET" });
    return [
      check("programmed-by", "apdu-write", ctx.steps[0]?.how ?? "<nothing>"),
      check("tampered-cmac-refused", "403", String(tampered.status)),
    ];
  },

  "ecosystem-cashu-withdraw": async (ctx) => {
    const tap = tapOf(ctx.steps, "tap-is-relayed-to-the-mint");
    const asked = ctx.stubs.cashuRequests;
    const first = asked[0];
    const url = first ? new URL(first.url) : null;
    const header = (name: string): string => first?.headers[name] ?? "<absent>";
    const k1 = ctx.steps[0]?.checks.find((entry) => entry.field === "k1")?.actual ?? "<absent>";
    return [
      check("stub-mint-asked", "1", String(asked.length)),
      check("stub-mint-received-p", tap.p, url?.searchParams.get("p") ?? "<absent>"),
      check("stub-mint-received-c", tap.c, url?.searchParams.get("c") ?? "<absent>"),
      check("stub-mint-told-uid", ctx.uid.toLowerCase(), header("x-boltcard-uid")),
      check("stub-mint-told-cmac-validated", "true", header("x-boltcard-cmac-validated")),
      check("k1-is-the-mints-not-the-cards", "differs", k1 === tap.c ? "the card's CMAC" : "differs"),
      // The Cashu leg asks nothing of the Lightning node.
      check("lightning-node-untouched", "0", String(ctx.stubs.lightningRequests.length)),
      // The mint is the ledger: nothing is written to the Worker's own.
      await workerLedger(ctx),
    ];
  },

  "ecosystem-lightning-withdraw": async (ctx) => {
    const asked = ctx.stubs.lightningRequests;
    const first = asked[0];
    const url = first ? new URL(first.url) : null;
    let bolt11 = "<absent>";
    if (first?.body) {
      try {
        const body = JSON.parse(first.body) as { bolt11?: unknown };
        if (typeof body.bolt11 === "string") bolt11 = body.bolt11;
      } catch {
        // Left as <absent>: the check below reports it.
      }
    }
    const invoiceIsBolt11 = /^ln[a-z0-9]{20,}$/i.test(bolt11);
    const paid = ctx.stubs.lightning.paidInvoices;
    return [
      check("stub-node-asked", "1", String(asked.length)),
      check("stub-node-request", "POST /v1/pay", first ? `${first.method} ${url?.pathname ?? "<unparsed>"}` : "<nothing>"),
      check("stub-node-shown-the-rune", "present", first?.headers.rune ? "present" : "<absent>"),
      check("stub-node-got-the-invoice", "<bolt11>", invoiceIsBolt11 ? "<bolt11>" : bolt11.slice(0, 24)),
      check("stub-node-holds-one-paid-invoice", "1", String(paid.size)),
      check("stub-node-paid-invoice-is-the-one-sent", "same", paid.has(bolt11) ? "same" : "another"),
      // The node is the ledger: nothing is written to the Worker's own.
      await workerLedger(ctx),
    ];
  },
};

/** A leg's settlement backend, as the Worker names the payment method. */
const PAYMENT_METHOD_OF = { fakewallet: "fakewallet", cashu: "cashu", lightning: "clnrest" } as const;

async function switchSettlement(ports: EcosystemPorts, uid: string, settlement: Leg["settlement"], backends: EcosystemFile["backends"]): Promise<void> {
  const current = await ports.cardObject(uid, "/get-config", { method: "GET" });
  if (current.status !== 200) throw new Error(`the card's configuration could not be read (${current.status})`);
  const config = JSON.parse(current.text) as Record<string, unknown>;
  if (!config || typeof config !== "object") throw new Error("the card has no configuration to switch");
  // The row is replaced whole, so a backend of an earlier leg must not survive into it.
  delete config.cashu;
  delete config.clnrest;
  delete config.proxy;
  config.payment_method = PAYMENT_METHOD_OF[settlement];
  if (settlement === "cashu") config.cashu = backends.cashu;
  if (settlement === "lightning") config.clnrest = backends.lightning;
  const set = await ports.cardObject(uid, "/set-config", { method: "POST", json: config as Json });
  if (set.status !== 200) throw new Error(`the card's configuration could not be written (${set.status})`);
}

export async function runEcosystemJourney(file: EcosystemFile, seed: string, ports: EcosystemPorts): Promise<EcosystemTranscript> {
  const uid = ports.card.uid;
  const legs: LegVerdict[] = [];
  let cascadingSkip: string | null = null;

  for (const leg of file.legs) {
    const verdict: LegVerdict = {
      id: leg.id,
      title: leg.title,
      crosses: leg.crosses,
      settlement: leg.settlement,
      outcome: "passed",
      reason: null,
      steps: [],
      observations: [],
    };
    legs.push(verdict);
    if (cascadingSkip) {
      verdict.outcome = "skipped";
      verdict.reason = `skipped: after ${cascadingSkip}`;
      continue;
    }

    try {
      if (leg.settlement !== "fakewallet") await switchSettlement(ports, uid, leg.settlement, file.backends);
      // The stubs are the caller's: an earlier leg's evidence stays, and a behaviour a test set stays.
      const refusedBefore = ports.stubs.refused.length;
      const transcript = await runJourney(leg as Journey, seed, { executor: ports.executor, card: ports.card, http: ports.http }, { pullPaymentId: file.pullPaymentId });
      verdict.steps = transcript.steps;

      const observe = OBSERVATIONS[leg.id];
      if (observe) verdict.observations = await observe({ uid, http: ports.http, cardObject: ports.cardObject, stubs: ports.stubs, steps: transcript.steps });

      const refused = ports.stubs.refused.slice(refusedBefore);
      if (refused.length > 0) {
        verdict.observations.push(check("outbound-call-refused", "none", refused.join(", ")));
      }

      const failedStep = verdict.steps.find((step) => step.outcome === "failed");
      const skippedStep = verdict.steps.find((step) => step.outcome === "skipped");
      const failedObservation = verdict.observations.find((entry) => !entry.ok);
      if (failedStep) {
        verdict.outcome = "failed";
        verdict.reason = `${failedStep.id}: ${failedStep.reason}`;
      } else if (failedObservation) {
        verdict.outcome = "failed";
        verdict.reason = `${failedObservation.field}: saw ${failedObservation.actual}, the journey expects ${failedObservation.expected}`;
      } else if (skippedStep) {
        verdict.outcome = "skipped";
        verdict.reason = `${skippedStep.id}: ${skippedStep.reason}`;
      }
    } catch (error: unknown) {
      verdict.outcome = "failed";
      verdict.reason = error instanceof Error ? error.message : String(error);
    }

    if (verdict.outcome !== "passed") cascadingSkip = `the ${verdict.outcome} leg ${leg.id}`;
  }

  const result: LegVerdict["outcome"] = legs.some((leg) => leg.outcome === "failed")
    ? "failed"
    : legs.some((leg) => leg.outcome === "skipped")
      ? "skipped"
      : "passed";
  const head = { seed, uid, result };
  return {
    seed,
    executor: ports.executor,
    card: ports.card.kind,
    uid,
    legs,
    result,
    // Over the verdict as it is printed, so that two verdicts that read the same are the same.
    digest: await sha256Hex(verdictLines(head, legs).join("\n")),
  };
}

const STEP_WIDTH = 28;

/** The verdict as text, leg by leg. The executor's own affairs are left out, so every executor prints the same. */
function verdictLines(head: { seed: string; uid: string; result: LegVerdict["outcome"] }, legs: LegVerdict[]): string[] {
  const lines = [`journey=ecosystem seed=${head.seed} uid=${head.uid}`];
  for (const leg of legs) {
    lines.push(`leg=${leg.id} ${leg.outcome.toUpperCase()} crosses=${leg.crosses.join(",")} settlement=${leg.settlement}`);
    for (const step of leg.steps) {
      const tap = step.tap ? ` [tap ${step.tap.p}/${step.tap.c}${step.tap.reused ? ", again" : ""}]` : "";
      const where = step.path ?? "(nothing was sent)";
      const answer = step.status === null ? "" : ` -> ${step.status}`;
      lines.push(`  ${step.id.padEnd(STEP_WIDTH)} ${step.outcome.toUpperCase()}  ${step.method ?? "POST"} ${where}${step.action === "http" ? tap : ""}${answer}`);
      for (const entry of step.checks) {
        lines.push(`      ${entry.ok ? "ok  " : "FAIL"} ${entry.field}: ${entry.actual}${entry.ok ? "" : ` (expected ${entry.expected})`}`);
      }
      if (step.reason) lines.push(`      ${step.reason}`);
    }
    for (const entry of leg.observations) {
      lines.push(`      ${entry.ok ? "ok  " : "FAIL"} ${entry.field}: ${entry.actual}${entry.ok ? "" : ` (expected ${entry.expected})`}`);
    }
    if (leg.reason && leg.steps.every((step) => step.outcome !== "failed")) lines.push(`      ${leg.reason}`);
  }
  lines.push(`result=${head.result}`);
  return lines;
}

export function formatEcosystemVerdict(transcript: EcosystemTranscript): string {
  return `${verdictLines(transcript, transcript.legs).join("\n")}\ndigest=sha256:${transcript.digest}\n`;
}

/** For people: the verdict, under a line that names the executor and the card. */
export function formatEcosystemTranscript(transcript: EcosystemTranscript): string {
  const header = `executor=${transcript.executor} card=${transcript.card}`;
  return `${header}\n${formatEcosystemVerdict(transcript)}`;
}

export function ecosystemLegIds(file: EcosystemFile): string[] {
  return file.legs.map((leg) => leg.id);
}
