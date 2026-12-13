// The ports a journey runner drives, and a reader for the journeys' text.
// (The journeys' JSON import lives in journeysData.ts: a module loader that
// does not import JSON can take this file and read the text itself.)

import * as v from "valibot";
import { journeysSchema, type JourneysFile, type Json } from "./schema.js";
import type { HttpPort } from "./runner.js";

/** The journeys as declared, read from the file's text. */
export function parseJourneys(text: string): JourneysFile {
  return v.parse(journeysSchema, JSON.parse(text));
}

/**
 * Reach the Worker through a function that takes a Request and returns a
 * Response: the Worker's own fetch handler, directly or through miniflare.
 * Redirects are not followed, so that a redirect is an answer like any other.
 */
export function workerFetchPort(
  fetchWorker: (request: Request) => Promise<Response>,
  origin: string,
  capabilities: readonly string[] = ["http", "http.operator"],
): HttpPort {
  return {
    capabilities,
    async request(path, init) {
      const request = new Request(`${origin}${path}`, {
        method: init.method,
        headers: init.json === undefined ? {} : { "content-type": "application/json" },
        body: init.json === undefined ? undefined : JSON.stringify(init.json),
        redirect: "manual",
      });
      const response = await fetchWorker(request);
      return { status: response.status, text: await response.text() };
    },
  };
}

/** The JSON answer of one request, or null when the Worker answered none. */
export function parseJsonAnswer(text: string): Json {
  const trimmed = text.trim();
  if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) return null;
  try {
    return JSON.parse(trimmed) as Json;
  } catch {
    return null;
  }
}
