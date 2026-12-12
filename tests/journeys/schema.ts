// The shape of tests/journeys/journeys.json. A journey is data: steps that tap
// the card and talk to the Worker, each with the capability it needs and the
// answer the Worker must give. The runner (./runner.ts) only interprets them.

import * as v from "valibot";

export const REF_PATTERN = /^\{([a-zA-Z0-9_.]+)\}$/;

const ref = v.pipe(v.string(), v.regex(REF_PATTERN, "a reference is {name} or {name.field}"));

/** A field of a JSON answer: a literal, a reference, or one of a set of literals. */
export const expectationValueSchema = v.union([
  v.string(),
  v.number(),
  v.boolean(),
  v.null(),
  v.object({ ref }),
  v.object({ oneOf: v.array(v.union([v.string(), v.number()])) }),
  v.object({ contains: v.string() }),
]);

/** `shape` names a field whose value changes from run to run (a signed invoice). */
export const shapeSchema = v.picklist(["bolt11", "url", "hex32", "hex16"]);

export const jsonSchema: v.GenericSchema<Json> = v.union([
  v.null(),
  v.boolean(),
  v.number(),
  v.string(),
  v.array(v.lazy(() => jsonSchema)),
  v.record(v.string(), v.lazy(() => jsonSchema)),
]);

export const httpStepSchema = v.object({
  method: v.picklist(["GET", "POST"]),
  path: v.string(),
  json: v.optional(jsonSchema),
  /** Take a fresh tap and bind it to this name before the request. */
  tap: v.optional(v.string()),
  /** Present an earlier tap again, byte for byte, without the card. */
  reuse: v.optional(v.string()),
  /** Bind the JSON answer to this name for later references. */
  as: v.optional(v.string()),
});

export const expectationSchema = v.object({
  status: v.number(),
  json: v.optional(v.record(v.string(), v.union([expectationValueSchema, v.object({ shape: shapeSchema })]))),
  text: v.optional(v.string()),
});

export const stepSchema = v.union([
  v.object({
    id: v.string(),
    provision: v.literal(true),
    needs: v.optional(v.array(v.string())),
    expect: v.optional(expectationSchema),
  }),
  v.object({
    id: v.string(),
    tap: v.string(),
    needs: v.optional(v.array(v.string())),
  }),
  v.object({
    id: v.string(),
    http: httpStepSchema,
    needs: v.optional(v.array(v.string())),
    expect: expectationSchema,
  }),
]);

export const journeySchema = v.object({
  id: v.string(),
  title: v.string(),
  /** Every capability a step of this journey needs. The runner refuses a journey that declares less. */
  needs: v.array(v.string()),
  posture: v.optional(v.string()),
  steps: v.array(stepSchema),
});

export const journeysSchema = v.object({
  pullPaymentId: v.string(),
  journeys: v.array(journeySchema),
});

export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
export type Journey = v.InferOutput<typeof journeySchema>;
export type Step = v.InferOutput<typeof stepSchema>;
export type Expectation = v.InferOutput<typeof expectationSchema>;
export type HttpStep = v.InferOutput<typeof httpStepSchema>;
export type JourneysFile = v.InferOutput<typeof journeysSchema>;

export function stepNeeds(step: Step): string[] {
  return step.needs ?? [];
}

export function stepAction(step: Step): "provision" | "tap" | "http" {
  if ("provision" in step) return "provision";
  if ("tap" in step) return "tap";
  return "http";
}

/** Names a step binds: a tap, or an answer. Later steps refer to them as {name} and {name.field}. */
export function stepBinds(step: Step): string[] {
  if ("http" in step) {
    return [step.http.tap, step.http.as].filter((name): name is string => typeof name === "string");
  }
  if ("tap" in step) return [step.tap];
  return [];
}

/** Names a step refers to without binding them itself. */
export function stepReferences(step: Step): string[] {
  const names: string[] = [];
  const visit = (value: unknown): void => {
    if (typeof value === "string") {
      for (const match of value.matchAll(/\{([a-zA-Z0-9_]+)(?:\.[a-zA-Z0-9_]+)*\}/g)) {
        names.push(match[1] ?? "");
      }
    } else if (Array.isArray(value)) {
      value.forEach(visit);
    } else if (value && typeof value === "object") {
      Object.values(value).forEach(visit);
    }
  };
  if ("http" in step) {
    visit(step.http.path);
    visit(step.http.json);
    if (step.http.reuse) names.push(step.http.reuse);
    visit(step.expect);
  } else if ("provision" in step) {
    visit(step.expect);
  }
  return names.filter((name) => name !== "" && name !== "keys");
}
