// The journeys' text, for a runner whose module loader does not import JSON.

import { readFileSync } from "node:fs";
import path from "node:path";

/**
 * journeys.json as written.
 * @returns {string}
 */
export function readJourneysText() {
  return readFileSync(path.join(import.meta.dirname, "journeys.json"), "utf8");
}
