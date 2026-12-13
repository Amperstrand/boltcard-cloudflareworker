// The journey runner. It reads a journey (data, ./schema.ts) and drives two
// ports with it: a card (./cards.ts) that taps, and an HTTP port that reaches
// the Worker. It knows nothing about where either runs.
//
// Everything it observed is written to a transcript whose digest is exact for
// a seed: the tap bytes, the requests, the Worker's answers to the fields the
// journey asks about. Fields the journey marks as volatile (a signed invoice)
// enter it as their shape only.

import type { DeliveredKeys, JourneyCard, Tap } from "./cards.js";
import { deliveredKeysFrom } from "./cards.js";
import type { Expectation, HttpStep, Journey, Json, Step } from "./schema.js";
import { stepAction, stepBinds, stepNeeds, stepReferences } from "./schema.js";

export const CAPABILITIES = {
  provision: "card.provision",
  tap: "card.tap",
  http: "http",
  operator: "http.operator",
} as const;

export const DEFAULT_STEP_NEEDS: Record<"provision" | "tap" | "http", string[]> = {
  provision: [CAPABILITIES.provision, CAPABILITIES.http],
  tap: [CAPABILITIES.tap],
  http: [CAPABILITIES.http],
};

export interface HttpPort {
  readonly capabilities: readonly string[];
  /** Why this port cannot do something, for the transcript; nothing when it can. */
  absent?(capability: string): string | undefined;
  /** Send one request to the Worker. Operator session and CSRF are the port's business. */
  request(path: string, init: { method: "GET" | "POST"; json?: Json }): Promise<{ status: number; text: string }>;
}

export class JourneyError extends Error {}

export interface Check {
  field: string;
  expected: string;
  actual: string;
  ok: boolean;
}

export interface StepRecord {
  id: string;
  action: "provision" | "tap" | "http";
  outcome: "passed" | "failed" | "skipped";
  needs: string[];
  reason: string | null;
  method: string | null;
  path: string | null;
  status: number | null;
  tap: { p: string; c: string; reused: boolean } | null;
  /** For a provision step: how the card came to hold the keys. */
  how: string | null;
  checks: Check[];
}

export interface Transcript {
  seed: string;
  journey: string;
  title: string;
  executor: string;
  card: string;
  uid: string;
  posture: string | null;
  steps: StepRecord[];
  result: "passed" | "failed" | "skipped";
  digest: string;
}

export interface RunPorts {
  /** The executor's name, for the transcript. */
  executor: string;
  card: JourneyCard;
  http: HttpPort;
}

type Vars = Record<string, unknown>;

type ShapeName = "hex32" | "hex16" | "bolt11" | "url";

const SHAPES: Record<ShapeName, { test: (value: string) => boolean; name: string }> = {
  hex32: { test: (value) => /^[0-9a-fA-F]{32}$/.test(value), name: "<32 hex>" },
  hex16: { test: (value) => /^[0-9a-fA-F]{16}$/.test(value), name: "<16 hex>" },
  bolt11: { test: (value) => /^ln[a-z0-9]{20,}$/i.test(value), name: "<bolt11>" },
  url: {
    test: (value) => {
      try {
        return /^https?:$/.test(new URL(value).protocol);
      } catch {
        return false;
      }
    },
    name: "<url>",
  },
};

function lookup(vars: Vars, ref: string): unknown {
  if (ref === "uid.upper") return String(vars.uid).toUpperCase();
  const [head, ...rest] = ref.split(".");
  if (head === undefined) return undefined;
  let value: unknown = vars[head];
  for (const key of rest) {
    if (value === null || typeof value !== "object") return undefined;
    value = (value as Record<string, unknown>)[key];
  }
  return value;
}

function show(value: unknown): string {
  return typeof value === "string" ? value : JSON.stringify(value) ?? String(value);
}

function toPath(url: string): string {
  if (!/^https?:\/\//.test(url)) return url;
  const parsed = new URL(url);
  return `${parsed.pathname}${parsed.search}`;
}

function render(template: string, vars: Vars, volatile: ReadonlySet<string>): string {
  return template.replace(/\{([a-zA-Z0-9_.]+)\}/g, (whole, ref: string) => {
    const value = lookup(vars, ref);
    if (value === undefined) throw new JourneyError(`${whole} is not bound`);
    const text = toPath(show(value));
    return volatile.has(text) ? `<redacted:${ref}>` : text;
  });
}

function resolveJson(value: Json, vars: Vars): Json {
  if (typeof value === "string") {
    const match = value.match(/^\{([a-zA-Z0-9_.]+)\}$/);
    if (match) {
      const found = lookup(vars, match[1]!);
      if (found === undefined) throw new JourneyError(`${value} is not bound`);
      return (found as Json) ?? null;
    }
    return value;
  }
  if (Array.isArray(value)) return value.map((item) => resolveJson(item, vars));
  if (value && typeof value === "object") {
    const out: { [key: string]: Json } = {};
    for (const [key, item] of Object.entries(value)) out[key] = resolveJson(item, vars);
    return out;
  }
  return value;
}

function parseJson(text: string): Json {
  const trimmed = text.trim();
  if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) return null;
  try {
    return JSON.parse(trimmed) as Json;
  } catch {
    return null;
  }
}

/** The value as the transcript shows it, the Worker's origin left out: every executor must show the same. */
function shown(value: unknown): string {
  if (typeof value !== "string") return JSON.stringify(value) ?? String(value);
  return value.replace(/^https?:\/\/[^/]+/, "<origin>");
}

function fieldOf(body: Json, field: string): unknown {
  if (body === null || typeof body !== "object" || Array.isArray(body)) return undefined;
  return (body as Record<string, Json>)[field];
}

function checkExpectation(
  expectation: Expectation,
  status: number,
  text: string,
  body: Json,
  vars: Vars,
  volatile: Set<string>,
): Check[] {
  const checks: Check[] = [{ field: "status", expected: String(expectation.status), actual: String(status), ok: status === expectation.status }];
  for (const [field, rule] of Object.entries(expectation.json ?? {})) {
    const actual = fieldOf(body, field);
    const seen = actual === undefined ? "<absent>" : shown(actual);
    if (rule !== null && typeof rule === "object" && "shape" in rule) {
      const shape = SHAPES[rule.shape];
      const ok = typeof actual === "string" && shape.test(actual);
      if (ok) volatile.add(actual as string);
      checks.push({ field, expected: shape.name, actual: ok ? shape.name : seen, ok });
      continue;
    }
    let expected: string;
    let ok: boolean;
    if (rule !== null && typeof rule === "object" && "ref" in rule) {
      const found = lookup(vars, rule.ref);
      expected = found === undefined ? `<${rule.ref} is not bound>` : show(found);
      ok = found !== undefined && actual === found;
    } else if (rule !== null && typeof rule === "object" && "oneOf" in rule) {
      expected = rule.oneOf.map(show).join(" | ");
      ok = rule.oneOf.some((option) => option === actual);
    } else if (rule !== null && typeof rule === "object" && "contains" in rule) {
      expected = `contains ${render(rule.contains, vars, volatile)}`;
      ok = typeof actual === "string" && actual.includes(render(rule.contains, vars, volatile));
    } else if (typeof rule === "string") {
      expected = render(rule, vars, volatile);
      ok = seen === expected;
    } else {
      expected = show(rule);
      ok = actual === rule;
    }
    checks.push({ field, expected, actual: seen, ok });
  }
  if (expectation.text !== undefined) {
    const expected = render(expectation.text, vars, volatile);
    checks.push({ field: "body", expected: `contains ${expected}`, actual: shown(text).slice(0, 160), ok: text.includes(expected) });
  }
  return checks;
}

/**
 * A UID for the run: 04 and six bytes of the seed, the journey and a slot.
 * Executors whose cards tap with the same bytes for the same keys share a
 * slot, so that they print the same transcript.
 */
export async function uidFor(seed: string, journeyId: string, slot: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`${seed}|${journeyId}|${slot}`));
  const hex = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
  return `04${hex.slice(0, 12)}`;
}

export async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function validate(journey: Journey): void {
  if (journey.steps.length === 0) throw new JourneyError(`${journey.id} has no steps`);
  const bound = new Set(["uid", "pullPaymentId", "keys"]);
  const ids = new Set<string>();
  for (const step of journey.steps) {
    if (ids.has(step.id)) throw new JourneyError(`${journey.id}: step id ${step.id} twice`);
    ids.add(step.id);
    for (const need of stepNeeds(step)) {
      if (!journey.needs.includes(need)) {
        throw new JourneyError(`${journey.id}: step ${step.id} needs ${need}, which the journey does not declare`);
      }
    }
    // A step may use the tap it takes in the same breath.
    for (const name of stepBinds(step)) {
      if (bound.has(name)) throw new JourneyError(`${journey.id}: step ${step.id} binds ${name} a second time`);
      bound.add(name);
    }
    for (const reference of stepReferences(step)) {
      if (!bound.has(reference)) {
        throw new JourneyError(`${journey.id}: step ${step.id} refers to {${reference}} before anything binds it`);
      }
    }
  }
}

export const WIRE_STEP_WIDTH = 36;

function stepLine(step: StepRecord): string {
  const head = `  ${step.id.padEnd(WIRE_STEP_WIDTH)} ${step.outcome.toUpperCase()}`;
  const tap = step.tap ? ` [tap ${step.tap.p}/${step.tap.c}${step.tap.reused ? ", again" : ""}]` : "";
  if (step.action === "tap") return `${head}  tap ${step.tap ? `${step.tap.p}/${step.tap.c}` : ""}`;
  // A step that failed before anything reached the Worker has no path and no answer.
  const where = step.path ?? "(nothing was sent)";
  const answer = step.status === null ? "" : ` -> ${step.status}`;
  return `${head}  ${step.method ?? "POST"} ${where}${step.action === "http" ? tap : ""}${answer}`;
}

/**
 * What reached the Worker and what it answered, step by step. The executor's
 * own affairs (its name, how the card was programmed) are left out, so that
 * executors which tap with the same bytes print the same text.
 */
function wireLines(head: { journey: string; seed: string; uid: string; result: Transcript["result"] }, steps: StepRecord[]): string[] {
  const lines = [`journey=${head.journey} seed=${head.seed} uid=${head.uid}`];
  for (const step of steps) {
    lines.push(stepLine(step));
    for (const check of step.checks) {
      lines.push(`      ${check.ok ? "ok  " : "FAIL"} ${check.field}: ${check.actual}${check.ok ? "" : ` (expected ${check.expected})`}`);
    }
    if (step.reason) lines.push(`      ${step.reason}`);
  }
  lines.push(`result=${head.result}`);
  return lines;
}

export function formatWireTranscript(transcript: Transcript): string {
  return `${[...wireLines(transcript, transcript.steps), `digest=sha256:${transcript.digest}`].join("\n")}\n`;
}

/** For people: the wire transcript, under a line that names the executor and how the card was programmed. */
export function formatTranscript(transcript: Transcript): string {
  const programmed = transcript.steps.find((step) => step.action === "provision")?.how ?? "not-programmed";
  const header = [
    `executor=${transcript.executor} card=${transcript.card} programmed=${programmed}`,
    transcript.posture ? `posture: ${transcript.posture}` : null,
    transcript.title,
  ].filter((line): line is string => line !== null);
  return `${header.join("\n")}\n${formatWireTranscript(transcript)}`;
}

export interface RunContext {
  /** The pull payment whose keys endpoint programs the card. */
  pullPaymentId: string;
}

export async function runJourney(journey: Journey, seed: string, ports: RunPorts, context: RunContext): Promise<Transcript> {
  validate(journey);

  const vars: Vars = { uid: ports.card.uid, pullPaymentId: context.pullPaymentId };
  const taps = new Map<string, Tap>();
  const volatile = new Set<string>();
  const steps: StepRecord[] = [];
  let cascadingSkip: string | null = null;

  const has = (need: string): boolean => ports.card.capabilities.includes(need) || ports.http.capabilities.includes(need);

  const evaluate = (record: StepRecord, expectation: Expectation | undefined, status: number, text: string, body: Json): string | null => {
    if (!expectation) return null;
    const checks = checkExpectation(expectation, status, text, body, vars, volatile);
    record.checks = checks;
    const failed = checks.find((check) => !check.ok);
    return failed ? `${failed.field}: Worker answered ${failed.actual}, the journey expects ${failed.expected}` : null;
  };

  const send = async (path: string, init: { method: "GET" | "POST"; json?: Json }): Promise<{ status: number; text: string; body: Json }> => {
    const response = await ports.http.request(path, init);
    return { status: response.status, text: response.text, body: parseJson(response.text) };
  };

  for (const step of journey.steps) {
    const action = stepAction(step);
    const needs = stepNeeds(step).length ? stepNeeds(step) : DEFAULT_STEP_NEEDS[action];
    const record: StepRecord = {
      id: step.id,
      action,
      outcome: "passed",
      needs,
      reason: null,
      method: null,
      path: null,
      status: null,
      tap: null,
      how: null,
      checks: [],
    };
    steps.push(record);

    const absent = needs.filter((need) => !has(need));
    if (cascadingSkip) {
      record.outcome = "skipped";
      record.reason = `skipped: after ${cascadingSkip}`;
      continue;
    }
    if (absent.length) {
      // An executor may say why a capability is missing; the transcript carries it.
      const why = absent.map((need) => ports.card.absent?.(need) ?? ports.http.absent?.(need)).find((line) => line !== undefined);
      record.outcome = "skipped";
      record.reason = `skipped: capability absent (${absent.join(", ")})${why ? `: ${why}` : ""}`;
      cascadingSkip = `the skipped step ${step.id}`;
      continue;
    }

    try {
      const tapName = "tap" in step ? step.tap : "http" in step ? (step.http.tap ?? null) : null;
      if (tapName) {
        const tap = await ports.card.tap();
        taps.set(tapName, tap);
        vars[tapName] = tap;
        record.tap = { ...tap, reused: false };
      }
      if ("http" in step && step.http.reuse) {
        const tap = taps.get(step.http.reuse);
        if (!tap) throw new JourneyError(`{${step.http.reuse}} is not a tap this journey took`);
        record.tap = { ...tap, reused: true };
      }

      if ("provision" in step) {
        record.method = "POST";
        const path =
          (await ports.card.provisionPath?.()) ??
          `/api/v1/pull-payments/${String(vars.pullPaymentId)}/boltcards?onExisting=UpdateVersion`;
        record.path = path;
        const response = await send(path, { method: "POST", json: { UID: ports.card.uid } });
        record.status = response.status;
        if (response.status === 200) {
          const keys: DeliveredKeys = deliveredKeysFrom(response.body);
          record.how = await ports.card.loadKeys(keys);
          vars.keys = response.body;
        } else {
          record.how = "not-programmed";
        }
        record.reason = evaluate(record, step.expect, response.status, response.text, response.body);
      } else if ("http" in step) {
        const path = render(step.http.path, vars, new Set());
        record.method = step.http.method;
        record.path = render(step.http.path, vars, volatile);
        const json = step.http.json === undefined ? undefined : resolveJson(step.http.json, vars);
        const response = await send(path, { method: step.http.method, json });
        record.status = response.status;
        if (step.http.as) vars[step.http.as] = response.body;
        record.reason = evaluate(record, step.expect, response.status, response.text, response.body);
      }
    } catch (error: unknown) {
      record.reason = error instanceof Error ? error.message : String(error);
    }

    if (record.reason !== null) {
      record.outcome = "failed";
      cascadingSkip = `the failed step ${step.id}`;
    }
  }

  const result: Transcript["result"] = steps.some((step) => step.outcome === "failed")
    ? "failed"
    : steps.some((step) => step.outcome === "skipped")
      ? "skipped"
      : "passed";
  // The digest is taken over the transcript as it is printed, line by line, so
  // that two transcripts that read the same are the same.
  const digest = await sha256Hex(wireLines({ journey: journey.id, seed, uid: ports.card.uid, result }, steps).join("\n"));
  return {
    seed,
    journey: journey.id,
    title: journey.title,
    executor: ports.executor,
    card: ports.card.kind,
    uid: ports.card.uid,
    posture: journey.posture ?? null,
    steps,
    result,
    digest,
  };
}
