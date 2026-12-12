import { env } from "cloudflare:workers";
import { makeReplayNamespace } from "../replayNamespace.js";
import { CONTRACT_CASES, LIFECYCLE_PATHS, clockOrderSensitive, normalizeVerdict } from "./mockConformanceCases.js";
import type { ContractCase } from "./mockConformanceCases.js";

type DoFetch = (request: Request) => Promise<Response>;

/**
 * Rows of a `/list-taps` body in a canonical order (status, then counter). Only used for the
 * cases `clockOrderSensitive` marks: their live order depends on where a second boundary fell
 * between two writes, which is correct behaviour and can differ between the legs on a slow runner.
 */
function canonicalTapsOrder(body: unknown): unknown {
  if (Array.isArray(body)) return body.map(canonicalTapsOrder);
  if (typeof body === "object" && body !== null) {
    const out: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(body)) {
      out[key] =
        key === "taps" && Array.isArray(value)
          ? [...value].sort((a, b) => (rowKey(a) < rowKey(b) ? -1 : rowKey(a) > rowKey(b) ? 1 : 0))
          : canonicalTapsOrder(value);
    }
    return out;
  }
  return body;
}

function rowKey(row: unknown): string {
  const r = row as Record<string, unknown>;
  return `${String(r.status)}|${r.counter === null ? "null" : String(r.counter)}`;
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** Off only to demonstrate the order dependence the canonical order removes. */
const CANONICALIZE_CLOCK_ORDER_TAPS = true;
/**
 * Wait before each lifecycle write of the MOCK leg: a slow runner can put the lifecycle row
 * of a clock-order-sensitive case into the second after the tap. 1100 reproduces it always.
 * Committed as 0.
 */
const SLOW_MOCK_LIFECYCLE_MS = 0;

interface Verdict {
  status: number;
  body: unknown;
}

async function runCase(
  fetchFn: DoFetch,
  contractCase: ContractCase,
  slowLifecycleMs = 0,
): Promise<Verdict[]> {
  const verdicts: Verdict[] = [];
  const ctx: unknown[] = [];
  for (const step of contractCase.steps) {
    const req = step(ctx);
    if (slowLifecycleMs > 0 && LIFECYCLE_PATHS.has(req.path)) await sleep(slowLifecycleMs);
    const init: RequestInit = { method: req.method };
    if (req.method === "POST") {
      init.headers = { "Content-Type": "application/json" };
      init.body = req.rawBody !== undefined ? req.rawBody : JSON.stringify(req.body ?? {});
    }
    const res = await fetchFn(new Request(`http://do${req.path}`, init));
    let parsed: unknown = null;
    try {
      parsed = await res.json();
    } catch {
      parsed = null;
    }
    ctx.push(parsed);
    verdicts.push({ status: res.status, body: normalizeVerdict(parsed) });
  }
  return verdicts;
}

describe("mock conformance: mock vs real DO verdict parity", () => {
  CONTRACT_CASES.forEach((contractCase, index) => {
    it(contractCase.name, async () => {
      const ns = (env as Env & { CARD_REPLAY: DurableObjectNamespace }).CARD_REPLAY;
      const realStub = ns.get(ns.idFromName(`mockconf-real-${index}`));
      const mockStub = makeReplayNamespace().getByName(`mockconf-mock-${index}`);
      const clockOrder = clockOrderSensitive(contractCase);
      const mockVerdicts = await runCase(
        (request) => mockStub.fetch(request),
        contractCase,
        clockOrder ? SLOW_MOCK_LIFECYCLE_MS : 0,
      );

      if (contractCase.platformDivergence) {
        // PARKED: the real-DO leg rejects at the workerd stub RPC boundary
        // (uncatchable jsg SyntaxError) — assert the mock against the
        // dispatcher's documented oracle instead. See mockConformanceCases.ts.
        expect(mockVerdicts).toEqual(contractCase.platformDivergence.expected);
        return;
      }

      const realVerdicts = await runCase((request) => realStub.fetch(request), contractCase);
      if (clockOrder && CANONICALIZE_CLOCK_ORDER_TAPS) {
        expect(canonicalTapsOrder(mockVerdicts)).toEqual(canonicalTapsOrder(realVerdicts));
      } else {
        expect(mockVerdicts).toEqual(realVerdicts);
      }
    });
  });
});
