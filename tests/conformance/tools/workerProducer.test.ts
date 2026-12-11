/**
 * Generator hook for tests/conformance/generators/regenerate.py.
 *
 * Skipped in every normal run. With BCW_EMIT=1 it prints the Worker-side
 * outputs for every case in fixtures/cases.json between two markers so the
 * Python driver can record them next to the independent producers.
 */
import { describe, expect, it } from "vitest";
import cases from "../fixtures/cases.json";
import { workerOutputs } from "../helpers/workerProducer.js";

const EMIT = import.meta.env.BCW_EMIT === "1";

describe.skipIf(!EMIT)("worker-side fixture producer (emit mode only)", () => {
  it("prints the Worker-side outputs for every case", () => {
    const out = workerOutputs();
    expect(Object.keys(out.taps)).toEqual([...cases.taps, ...cases.no_uid_taps].map((tap) => tap.id));
    console.log(`@@BCW_WORKER@@${JSON.stringify(out)}@@END@@`);
  });
});
