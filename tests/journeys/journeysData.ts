// The journeys as declared in journeys.json, for module loaders that import JSON.

import journeysJson from "./journeys.json";
import { parseJourneys } from "./ports.js";
import type { JourneysFile } from "./schema.js";

export function loadJourneys(): JourneysFile {
  return parseJourneys(JSON.stringify(journeysJson));
}
