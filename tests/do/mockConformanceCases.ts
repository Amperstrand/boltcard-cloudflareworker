import { MAX_BALANCE } from "../../utils/constants.js";

export interface StepReq {
  method: "GET" | "POST";
  path: string;
  body?: unknown;
  rawBody?: string;
}

export interface Verdict {
  status: number;
  body: unknown;
}

export interface ContractCase {
  name: string;
  steps: Array<(ctx: unknown[]) => StepReq>;
  /**
   * PLATFORM DIVERGENCE (parked): on these cases the real-DO leg is
   * unobservable through the workerd DO stub. NO cases are currently
   * parked. The two historical families, both since un-parked:
   * - The malformed-JSON family (ops#27) was un-parked by the ops#35
   *   safe-parse decision: DO handlers parse bodies via
   *   `await request.text()` + JSON.parse
   *   (durableObjects/cardReplay/bodyParse.ts), keeping the parse
   *   failure inside the DO as a catchable JS SyntaxError.
   * - The /import-state SQLITE_MISMATCH family (ops#37 wave 3) was
   *   un-parked by the ops#42 pre-validate decision:
   *   stateExportHandlers validates rowid-alias binds (taps.counter,
   *   transactions.id/.counter) before the DELETE phase and answers
   *   with a dispatcher-controlled 400, so the SqlStorage bind error
   *   never fires on this route.
   */
  platformDivergence?: { expected: Verdict[] };
}

const post = (path: string, body: unknown = {}): StepReq => ({ method: "POST", path, body });
const get = (path: string): StepReq => ({ method: "GET", path });
const rawPost = (path: string, rawBody: string): StepReq => ({ method: "POST", path, rawBody });

function k1From(prior: unknown): string {
  if (typeof prior === "object" && prior !== null && "k1" in prior) {
    const k1 = (prior as Record<string, unknown>).k1;
    if (typeof k1 === "string") return k1;
  }
  throw new Error("contract step ctx: expected an issued k1");
}

export const LIFECYCLE_PATHS = new Set(["/activate", "/terminate", "/request-wipe"]);
const TAP_PATHS = new Set(["/check", "/record-tap", "/record-read"]);

/**
 * True when a case reads `/list-taps` after a lifecycle row was written behind a tap or
 * behind another lifecycle row. `/list-taps` orders by whole seconds (created_at DESC, then
 * counter DESC), so the order of those two rows depends on whether a second boundary fell
 * between their writes: both orders are correct behaviour, and the two legs of the test can
 * land on different sides of it on a slow runner. Such a case is compared with its rows in
 * a canonical order; the order itself is pinned against fixed timestamps in
 * cardReplayDO.real.test.ts and by the seeded cases below. Steps are request builders: one
 * that needs an earlier answer is handed a placeholder, and a step that cannot be built at
 * all marks the case sensitive.
 */
export function clockOrderSensitive(contractCase: ContractCase): boolean {
  const prior = new Proxy({}, { get: (_target, key) => (key === "k1" ? "0".repeat(32) : 1) });
  let rowsBefore = 0;
  let lifecycleBehindRows = false;
  for (const step of contractCase.steps) {
    let req: StepReq;
    try {
      req = step([prior]);
    } catch {
      return true;
    }
    if (req.method === "POST" && LIFECYCLE_PATHS.has(req.path)) {
      if (rowsBefore > 0) lifecycleBehindRows = true;
      rowsBefore += 1;
    } else if (req.method === "POST" && TAP_PATHS.has(req.path)) {
      rowsBefore += 1;
    } else if (req.method === "GET" && req.path === "/list-taps" && lifecycleBehindRows) {
      return true;
    }
  }
  return false;
}

export function normalizeVerdict(body: unknown): unknown {
  if (Array.isArray(body)) return body.map(normalizeVerdict);
  if (typeof body === "object" && body !== null) {
    const out: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(body)) {
      if (/_at$/.test(key)) {
        out[key] = "<ts>";
      } else if (typeof value === "string" && /^[0-9a-f]{32}$/.test(value)) {
        out[key] = "<k1hex>";
      } else {
        out[key] = normalizeVerdict(value);
      }
    }
    return out;
  }
  return body;
}

export const CONTRACT_CASES: ContractCase[] = [
  // /check
  {
    name: "/check: first counter accepted",
    steps: [() => post("/check", { counterValue: 5 })],
  },
  {
    name: "/check: replay of same counter rejected 409",
    steps: [() => post("/check", { counterValue: 5 }), () => post("/check", { counterValue: 5 })],
  },
  {
    name: "/check: lower counter rejected 409",
    steps: [() => post("/check", { counterValue: 5 }), () => post("/check", { counterValue: 3 })],
  },
  {
    name: "/check: higher counter after previous accepted",
    steps: [() => post("/check", { counterValue: 5 }), () => post("/check", { counterValue: 6 })],
  },
  {
    name: "/check: non-integer counter 3.5 rejected 400",
    steps: [() => post("/check", { counterValue: 3.5 })],
  },
  {
    name: "/check: negative counter rejected 400",
    steps: [() => post("/check", { counterValue: -2 })],
  },
  {
    name: "/check: invalid counter on fresh state rejected 400",
    steps: [() => post("/check", { counterValue: -1 })],
  },
  {
    name: "/check: mixed sequence of replays and advances",
    steps: [
      () => post("/check", { counterValue: 10 }),
      () => post("/check", { counterValue: 7 }),
      () => post("/check", { counterValue: 10 }),
      () => post("/check", { counterValue: 11 }),
      () => post("/check", { counterValue: 3 }),
    ],
  },

  // /check-readonly
  {
    name: "/check-readonly: fresh state accepted with null lastCounter",
    steps: [() => post("/check-readonly", { counterValue: 1 })],
  },
  {
    name: "/check-readonly: equal counter after check 5 rejected 409",
    steps: [
      () => post("/check", { counterValue: 5 }),
      () => post("/check-readonly", { counterValue: 5 }),
    ],
  },
  {
    name: "/check-readonly: lower counter after check 5 rejected 409",
    steps: [
      () => post("/check", { counterValue: 5 }),
      () => post("/check-readonly", { counterValue: 3 }),
    ],
  },
  {
    name: "/check-readonly: does not advance counter (check 5, ro 10, check 6)",
    steps: [
      () => post("/check", { counterValue: 5 }),
      () => post("/check-readonly", { counterValue: 10 }),
      () => post("/check", { counterValue: 6 }),
    ],
  },
  {
    name: "/check-readonly: invalid counter rejected 400",
    steps: [() => post("/check-readonly", { counterValue: -4 })],
  },

  // /record-read
  {
    name: "/record-read: valid counter recorded",
    steps: [
      () => post("/record-read", { counterValue: 4, userAgent: "vitest", requestUrl: "http://tap" }),
    ],
  },
  {
    name: "/record-read: repeat same counter idempotent",
    steps: [
      () => post("/record-read", { counterValue: 4 }),
      () => post("/record-read", { counterValue: 4 }),
    ],
  },
  {
    name: "/record-read: null counterValue falls back to timestamp",
    steps: [() => post("/record-read", { counterValue: null })],
  },

  // /record-tap
  {
    name: "/record-tap: fresh counter accepted and recorded",
    steps: [() => post("/record-tap", { counterValue: 6, bolt11: "lnbc6", amountMsat: 6000 })],
  },
  {
    name: "/record-tap: higher counter after check 5 accepted",
    steps: [() => post("/check", { counterValue: 5 }), () => post("/record-tap", { counterValue: 6 })],
  },
  {
    // Step-1 invariant: /check already advanced the counter, so the callback's
    // /record-tap at the same counter must 409 — the tap rides /claim-tap's
    // read-row path instead (durableObjects/cardReplay/tapHandlers.ts).
    name: "/record-tap: step-1 shape (check 5, record-read 5) rejected 409",
    steps: [
      () => post("/check", { counterValue: 5 }),
      () => post("/record-read", { counterValue: 5 }),
      () => post("/record-tap", { counterValue: 5 }),
    ],
  },
  {
    name: "/record-tap: lower counter after check 5 rejected 409",
    steps: [
      () => post("/check", { counterValue: 5 }),
      () => post("/record-tap", { counterValue: 3 }),
    ],
  },
  {
    name: "/record-tap: invalid counter rejected 400",
    steps: [() => post("/record-tap", { counterValue: -1 })],
  },
  {
    name: "/record-tap: double tap same fresh counter accepted then 409",
    steps: [
      () => post("/record-tap", { counterValue: 6 }),
      () => post("/record-tap", { counterValue: 6 }),
    ],
  },

  // /mark-transmitted (FAULT-FINDING-3, PAYMENT-INTENTS.md §2): written by the
  // Worker before it hands a payment request to the backend.
  {
    name: "/mark-transmitted: marks the tap paying + transmitted in one write",
    steps: [
      () => post("/record-tap", { counterValue: 6, bolt11: "lnbc6", amountMsat: 6000 }),
      () => post("/update-tap-status", { counter: 6, status: "paying" }),
      () => post("/mark-transmitted", { counter: 6 }),
      () => get("/export-state"),
      () => post("/update-tap-status", { counter: 6, status: "unknown" }),
      () => get("/export-state"),
    ],
  },
  {
    // A tap that was never recorded is not created by the marker, and fails closed (404).
    name: "/mark-transmitted: unknown tap answers 404 updated:false, creates nothing",
    steps: [() => post("/mark-transmitted", { counter: 6 }), () => get("/export-state")],
  },
  {
    name: "/mark-transmitted: invalid counter rejected 400",
    steps: [() => post("/mark-transmitted", { counter: 2.5 }), () => post("/mark-transmitted", {})],
  },
  {
    name: "/update-tap-status: `unknown` is a valid non-terminal status; invalid one still 400",
    steps: [
      () => post("/record-tap", { counterValue: 6 }),
      () => post("/update-tap-status", { counter: 6, status: "unknown" }),
      () => post("/update-tap-status", { counter: 6, status: "settled-externally" }),
    ],
  },
  // /find-settled-invoice (B3 duplicate debit): consulted by the Worker before
  // it sends a CLN payment request. Only a `completed` tap settles an invoice.
  {
    name: "/find-settled-invoice: earliest completed tap with this exact invoice, case-insensitive; failed/unknown/unsent taps do not count; empty bolt11 400",
    steps: [
      () => post("/record-tap", { counterValue: 2, bolt11: "lnbc10n1unsettled", amountMsat: 1000 }),
      () => post("/update-tap-status", { counter: 2, status: "failed" }),
      () => post("/record-tap", { counterValue: 3, bolt11: "lnbc10n1unsettled", amountMsat: 1000 }),
      () => post("/update-tap-status", { counter: 3, status: "unknown" }),
      () => post("/find-settled-invoice", { bolt11: "lnbc10n1unsettled" }),
      () => post("/record-tap", { counterValue: 4, bolt11: "lnbc10n1settled", amountMsat: 1000 }),
      () => post("/find-settled-invoice", { bolt11: "lnbc10n1settled" }),
      () => post("/update-tap-status", { counter: 4, status: "completed" }),
      () => post("/record-tap", { counterValue: 5, bolt11: "LNBC10N1SETTLED", amountMsat: 1000 }),
      () => post("/update-tap-status", { counter: 5, status: "completed" }),
      () => post("/find-settled-invoice", { bolt11: "lnbc10n1settled" }),
      () => post("/find-settled-invoice", { bolt11: "LNBC10N1Settled" }),
      () => post("/find-settled-invoice", { bolt11: "lnbc10n1other" }),
      () => post("/find-settled-invoice", { bolt11: "" }),
      () => post("/find-settled-invoice", {}),
    ],
  },

  // /claim-tap
  {
    name: "/claim-tap: no-row claim with bolt11 inserts and claims",
    steps: [() => post("/claim-tap", { counter: 5, bolt11: "lnbc50", amountMsat: 50000 })],
  },
  {
    name: "/claim-tap: read-row claim after check and record-read claims",
    steps: [
      () => post("/check", { counterValue: 7 }),
      () => post("/record-read", { counterValue: 7 }),
      () => post("/claim-tap", { counter: 7, bolt11: "lnbc100" }),
    ],
  },
  {
    name: "/claim-tap: pr-path replay of bolt11 row 409 carries bolt11",
    steps: [
      () => post("/claim-tap", { counter: 5, bolt11: "lnbc1" }),
      () => post("/claim-tap", { counter: 5, bolt11: "lnbc2" }),
    ],
  },
  {
    // #85 first-callback-wins: an amount-only callback (bolt11 null) still
    // consumes the tap — the inserted 'pending' row is a callback attempt,
    // never claimable again.
    name: "/claim-tap: amount-only first claim (#85 guard) claims",
    steps: [() => post("/claim-tap", { counter: 8, amountMsat: 8000 })],
  },
  {
    name: "/claim-tap: amount-only replay rejected 409 (#85 guard)",
    steps: [
      () => post("/claim-tap", { counter: 8, amountMsat: 8000 }),
      () => post("/claim-tap", { counter: 8, amountMsat: 8000 }),
    ],
  },
  {
    name: "/claim-tap: read-row amount-only claim (bolt11 null) claims",
    steps: [
      () => post("/record-read", { counterValue: 7 }),
      () => post("/claim-tap", { counter: 7, amountMsat: 7000 }),
    ],
  },
  {
    // Only a 'read' row (the withdraw REQUEST) is claimable; every status a
    // callback attempt can leave behind must 409 on replay (#85 guard).
    name: "/claim-tap: status taxonomy — read claims, callback statuses 409",
    steps: [
      () => post("/record-read", { counterValue: 10 }),
      () => post("/record-tap", { counterValue: 11 }),
      () => post("/claim-tap", { counter: 12, amountMsat: 1200 }),
      () => post("/update-tap-status", { counter: 12, status: "paying" }),
      () => post("/record-tap", { counterValue: 13 }),
      () => post("/update-tap-status", { counter: 13, status: "completed" }),
      () => post("/record-tap", { counterValue: 14 }),
      () => post("/update-tap-status", { counter: 14, status: "failed" }),
      () => post("/record-tap", { counterValue: 15 }),
      () => post("/update-tap-status", { counter: 15, status: "expired" }),
      () => post("/record-tap", { counterValue: 16 }),
      () => post("/update-tap-status", { counter: 16, status: "unknown" }),
      () => post("/claim-tap", { counter: 10 }),
      () => post("/claim-tap", { counter: 11 }),
      () => post("/claim-tap", { counter: 12 }),
      () => post("/claim-tap", { counter: 13 }),
      () => post("/claim-tap", { counter: 14 }),
      () => post("/claim-tap", { counter: 15 }),
      () => post("/claim-tap", { counter: 16 }),
    ],
  },
  {
    name: "/claim-tap: negative counter rejected 400",
    steps: [() => post("/claim-tap", { counter: -1 })],
  },
  {
    name: "/claim-tap: non-integer counter 2.5 rejected 400",
    steps: [() => post("/claim-tap", { counter: 2.5 })],
  },
  {
    name: "/claim-tap: end-to-end production shape (step1, read, tap 409, claim, reclaim 409)",
    steps: [
      () => post("/check", { counterValue: 9 }),
      () => post("/record-read", { counterValue: 9 }),
      () => post("/record-tap", { counterValue: 9 }),
      () => post("/claim-tap", { counter: 9, bolt11: "lnbc9" }),
      () => post("/claim-tap", { counter: 9 }),
    ],
  },

  // /update-tap-status
  {
    name: "/update-tap-status: completed after record-tap updates",
    steps: [
      () => post("/record-tap", { counterValue: 5, bolt11: "lnbc1" }),
      () => post("/update-tap-status", { counter: 5, status: "completed" }),
    ],
  },
  {
    name: "/update-tap-status: missing row returns updated false",
    steps: [() => post("/update-tap-status", { counter: 999, status: "completed" })],
  },
  {
    name: "/update-tap-status: missing status rejected 400",
    steps: [
      () => post("/record-tap", { counterValue: 5 }),
      () => post("/update-tap-status", { counter: 5 }),
    ],
  },
  {
    name: "/update-tap-status: invalid status rejected 400",
    steps: [() => post("/update-tap-status", { counter: 5, status: "bogus" })],
  },
  {
    name: "/update-tap-status: counter 0 missing row returns updated false",
    steps: [() => post("/update-tap-status", { counter: 0, status: "completed" })],
  },
  {
    // bolt11 COALESCE: a provided bolt11 overwrites; a null bolt11 keeps the
    // stored one — proven by the 409 claim body carrying the NEW bolt11.
    name: "/update-tap-status: bolt11 coalesce keeps stored value on null",
    steps: [
      () => post("/record-tap", { counterValue: 5 }),
      () => post("/update-tap-status", { counter: 5, status: "completed", bolt11: "lnbc-new" }),
      () => post("/update-tap-status", { counter: 5, status: "failed" }),
      () => post("/claim-tap", { counter: 5, bolt11: "lnbc-other" }),
    ],
  },

  // /k1-issue + /k1-verify
  {
    name: "/k1-verify: right counter with ttl 60 valid",
    steps: [
      () => post("/k1-issue", { counterValue: 8, maxAgeSec: 60 }),
      (ctx) => post("/k1-verify", { k1: k1From(ctx[0]), counterValue: 8, ttlSeconds: 60 }),
    ],
  },
  {
    name: "/k1-verify: single-use — re-verify same k1 unknown-or-used",
    steps: [
      () => post("/k1-issue", { counterValue: 8, maxAgeSec: 60 }),
      (ctx) => post("/k1-verify", { k1: k1From(ctx[0]), counterValue: 8, ttlSeconds: 60 }),
      (ctx) => post("/k1-verify", { k1: k1From(ctx[0]), counterValue: 8, ttlSeconds: 60 }),
    ],
  },
  {
    // Counter mismatch belongs to a different outstanding tap of the same
    // card: the challenge is kept for its rightful counter.
    name: "/k1-verify: counter mismatch keeps challenge, right counter then valid",
    steps: [
      () => post("/k1-issue", { counterValue: 9, maxAgeSec: 60 }),
      (ctx) => post("/k1-verify", { k1: k1From(ctx[0]), counterValue: 10, ttlSeconds: 60 }),
      (ctx) => post("/k1-verify", { k1: k1From(ctx[0]), counterValue: 9, ttlSeconds: 60 }),
    ],
  },
  {
    name: "/k1-verify: unknown k1 unknown-or-used",
    steps: [
      () =>
        post("/k1-verify", { k1: "deadbeefdeadbeefdeadbeefdeadbeef", counterValue: 1, ttlSeconds: 60 }),
    ],
  },
  {
    name: "/k1-verify: empty k1 rejected 400",
    steps: [() => post("/k1-verify", { k1: "", counterValue: 1, ttlSeconds: 60 })],
  },
  {
    name: "/k1-verify: missing counterValue rejected 400",
    steps: [
      () => post("/k1-verify", { k1: "ffeeddccbbaa99887766554433221100", ttlSeconds: 60 }),
    ],
  },
  {
    name: "/k1-issue: negative counterValue rejected 400",
    steps: [() => post("/k1-issue", { counterValue: -1 })],
  },
  {
    name: "/k1-issue: non-integer counterValue rejected 400",
    steps: [() => post("/k1-issue", { counterValue: 1.5 })],
  },
  {
    // TTL determinism trick: created_at + 0 <= now always holds, so a 0 TTL
    // is an unconditional expiry without any sleep.
    name: "/k1-verify: ttl 0 always expired",
    steps: [
      () => post("/k1-issue", { counterValue: 11 }),
      (ctx) => post("/k1-verify", { k1: k1From(ctx[0]), counterValue: 11, ttlSeconds: 0 }),
    ],
  },
  {
    name: "/k1-verify: two outstanding challenges independently valid",
    steps: [
      () => post("/k1-issue", { counterValue: 21 }),
      () => post("/k1-issue", { counterValue: 22 }),
      (ctx) => post("/k1-verify", { k1: k1From(ctx[1]), counterValue: 22, ttlSeconds: 60 }),
      (ctx) => post("/k1-verify", { k1: k1From(ctx[0]), counterValue: 21, ttlSeconds: 60 }),
    ],
  },

  // /reset was retired (C3e,
  // docs/engineering-campaign/evidence/C/CLAIMS-LIFECYCLE.md): no operation
  // deletes a claim or a counter mark. The route is gone, and what it used to
  // clear stands.
  {
    name: "/reset: retired — the route is gone, and the counter and the claim stand",
    steps: [
      () => post("/check", { counterValue: 5 }),
      () => post("/claim-tap", { counter: 6, bolt11: "lnbc1" }),
      () => post("/reset"),
      () => post("/check", { counterValue: 5 }),
      () => post("/claim-tap", { counter: 6, bolt11: "lnbc2" }),
    ],
  },

  // malformed JSON — PARITY (ops#35 safe-parse): the DO handlers parse
  // bodies via text()+JSON.parse (durableObjects/cardReplay/bodyParse.ts),
  // so the documented 400 {error:"Invalid JSON body"} is observable on the
  // real-DO leg too. Both legs must agree.
  {
    name: "/check: malformed JSON body rejected 400",
    steps: [() => rawPost("/check", "{not json")],
  },
  {
    name: "/record-tap: malformed JSON body rejected 400",
    steps: [() => rawPost("/record-tap", "{not json")],
  },
  {
    name: "/claim-tap: malformed JSON body rejected 400",
    steps: [() => rawPost("/claim-tap", "{not json")],
  },
  {
    name: "/k1-issue: malformed JSON body rejected 400",
    steps: [() => rawPost("/k1-issue", "{not json")],
  },
  {
    // ops#35: the safe-parse wrapper covers EVERY body-parsing DO route;
    // these pin the remaining routes to the same mock-vs-real parity.
    name: "/check-readonly: malformed JSON body rejected 400",
    steps: [() => rawPost("/check-readonly", "{not json")],
  },
  {
    name: "/record-read: malformed JSON body rejected 400",
    steps: [() => rawPost("/record-read", "{not json")],
  },
  {
    name: "/update-tap-status: malformed JSON body rejected 400",
    steps: [() => rawPost("/update-tap-status", "{not json")],
  },
  {
    name: "/k1-verify: malformed JSON body rejected 400",
    steps: [() => rawPost("/k1-verify", "{not json")],
  },
  {
    name: "/credit: malformed JSON body rejected 400",
    steps: [() => rawPost("/credit", "{not json")],
  },
  {
    name: "/void: malformed JSON body rejected 400",
    steps: [() => rawPost("/void", "{not json")],
  },
  {
    name: "/set-config: malformed JSON body rejected 400",
    steps: [() => rawPost("/set-config", "{not json")],
  },
  {
    name: "/set-k2: malformed JSON body rejected 400",
    steps: [() => rawPost("/set-k2", "{not json")],
  },
  {
    name: "/mark-pending: malformed JSON body rejected 400",
    steps: [() => rawPost("/mark-pending", "{not json")],
  },
  {
    name: "/discover: malformed JSON body rejected 400",
    steps: [() => rawPost("/discover", "{not json")],
  },
  {
    name: "/import-state: malformed JSON body rejected 400",
    steps: [() => rawPost("/import-state", "{not json")],
  },

  // unknown route
  {
    name: "/nope: unknown path GET returns 404",
    steps: [() => get("/nope")],
  },

  // -------------------------------------------------------------------------
  // wave-2 contract cases (ops#36) — list-taps / analytics / balance /
  // transactions / debit / credit / void / lifecycle / config / export+import.
  //
  // Determinism doctrine (both legs run real clocks): every case creates tap
  // rows with counters that INCREASE with creation time, so the merged
  // created_at-DESC / counter-DESC comparator is boundary-independent; a
  // pseudo-row created BEFORE all taps always sorts after them (equal-second
  // falls through to the counter tie-break, which taps win). Multi-pseudo-row
  // orderings are seeded via /import-state with FIXED timestamps.
  //
  // The one dependence the comparator cannot remove: a pseudo-row created AFTER a tap
  // (or after another pseudo-row) and then listed. `clockOrderSensitive` marks such a
  // case; the test then compares its rows in a canonical order and leaves the order to
  // the fixed-timestamp cases.
  // -------------------------------------------------------------------------

  // /list-taps
  {
    name: "/list-taps: fresh state returns empty array",
    steps: [() => get("/list-taps")],
  },
  {
    name: "/list-taps: taps only in counter DESC order",
    steps: [
      () => post("/record-tap", { counterValue: 5 }),
      () => post("/record-tap", { counterValue: 6 }),
      () => post("/record-tap", { counterValue: 7 }),
      () => get("/list-taps"),
    ],
  },
  {
    name: "/list-taps: limit=2 with 3 taps returns newest two",
    steps: [
      () => post("/record-read", { counterValue: 3 }),
      () => post("/record-read", { counterValue: 4 }),
      () => post("/record-read", { counterValue: 5 }),
      () => get("/list-taps?limit=2"),
    ],
  },
  {
    name: "/list-taps: limit=0 clamps to 1 row",
    steps: [
      () => post("/record-read", { counterValue: 3 }),
      () => post("/record-read", { counterValue: 4 }),
      () => post("/record-read", { counterValue: 5 }),
      () => get("/list-taps?limit=0"),
    ],
  },
  {
    // 51 read rows: the NaN limit falls back to the default 50, so exactly
    // counters 51..2 come back (a clamp to 1/200 or "all rows" would differ).
    name: "/list-taps: limit=abc (NaN) falls back to default 50",
    steps: [
      ...Array.from({ length: 51 }, (_, i) => () => post("/record-read", { counterValue: i + 1 })),
      () => get("/list-taps?limit=abc"),
    ],
  },
  {
    // provisioned pseudo-row created BEFORE the taps: taps always sort ahead
    // of it regardless of where second boundaries fall (tap counter beats the
    // pseudo-row's null counter in the tie-break).
    name: "/list-taps: provisioned pseudo-row merged after taps created later",
    steps: [
      () => post("/deliver-keys"),
      () => post("/record-read", { counterValue: 5 }),
      () => post("/record-tap", { counterValue: 6, bolt11: "lnbc6" }),
      () => get("/list-taps"),
    ],
  },
  {
    // Full four-pseudo-row merge with FIXED seeded timestamps — pins the
    // version field semantics: provisioned → latest_issued_version,
    // activated/wipe_requested → active_version, terminated → null; and the
    // created_at DESC / counter DESC interleave of taps vs lifecycle rows.
    name: "/list-taps: seeded lifecycle pseudo-rows merge by created_at DESC",
    steps: [
      () =>
        post("/import-state", {
          version: 1,
          card_state: {
            state: "wipe_requested",
            latest_issued_version: 4,
            active_version: 3,
            activated_at: 200,
            terminated_at: 300,
            keys_delivered_at: 100,
            wipe_keys_fetched_at: 400,
            balance: 0,
            key_provenance: "env_issuer",
            key_fingerprint: "ff",
            key_label: "lab",
            first_seen_at: 50,
          },
          taps: [
            { counter: 5, bolt11: null, status: "read", payment_hash: null, amount_msat: null, user_agent: null, request_url: null, created_at: 250, updated_at: 250 },
            { counter: 6, bolt11: "lnbc6", status: "completed", payment_hash: null, amount_msat: 6000, user_agent: null, request_url: null, created_at: 450, updated_at: 460 },
          ],
        }),
      () => get("/list-taps"),
    ],
  },
  {
    name: "/list-taps: merged list sliced to limit=3",
    steps: [
      () =>
        post("/import-state", {
          version: 1,
          card_state: {
            state: "wipe_requested",
            latest_issued_version: 4,
            active_version: 3,
            activated_at: 200,
            terminated_at: 300,
            keys_delivered_at: 100,
            wipe_keys_fetched_at: 400,
            balance: 0,
            key_provenance: "env_issuer",
            key_fingerprint: "ff",
            key_label: "lab",
            first_seen_at: 50,
          },
          taps: [
            { counter: 5, bolt11: null, status: "read", payment_hash: null, amount_msat: null, user_agent: null, request_url: null, created_at: 250, updated_at: 250 },
            { counter: 6, bolt11: "lnbc6", status: "completed", payment_hash: null, amount_msat: 6000, user_agent: null, request_url: null, created_at: 450, updated_at: 460 },
          ],
        }),
      () => get("/list-taps?limit=3"),
    ],
  },

  // /analytics
  {
    // DO oracle: on an EMPTY table the bare SUM(CASE...) counts are SQL NULL
    // (only the COALESCE-wrapped *Msat sums and COUNT(*) come back as 0).
    name: "/analytics: empty table → null tap-count buckets, zero Msat sums",
    steps: [() => get("/analytics")],
  },
  {
    name: "/analytics: mixed completed/failed/pending plus unbucketed read",
    steps: [
      () => post("/record-read", { counterValue: 5 }),
      () => post("/record-tap", { counterValue: 6, amountMsat: 1000 }),
      () => post("/update-tap-status", { counter: 6, status: "completed" }),
      () => post("/record-tap", { counterValue: 7, amountMsat: 2000 }),
      () => post("/update-tap-status", { counter: 7, status: "failed" }),
      () => post("/claim-tap", { counter: 8, amountMsat: 4000 }),
      () => get("/analytics"),
    ],
  },
  {
    // 'paying' and 'expired' rows count ONLY in totalTaps/totalMsat; with
    // rows present the empty buckets are 0, not SQL NULL.
    name: "/analytics: paying/expired rows count only in totals, buckets 0",
    steps: [
      () => post("/record-read", { counterValue: 5 }),
      () => post("/claim-tap", { counter: 5, amountMsat: 600 }),
      () => post("/record-tap", { counterValue: 6, amountMsat: 700 }),
      () => post("/update-tap-status", { counter: 6, status: "expired" }),
      () => get("/analytics"),
    ],
  },
  {
    name: "/analytics: single completed tap",
    steps: [
      () => post("/record-tap", { counterValue: 5, amountMsat: 1000 }),
      () => post("/update-tap-status", { counter: 5, status: "completed" }),
      () => get("/analytics"),
    ],
  },

  // /balance
  {
    name: "/balance: fresh card returns 0",
    steps: [() => get("/balance")],
  },
  {
    name: "/balance: reflects credit then debit",
    steps: [
      () => post("/credit", { amount: 500 }),
      () => post("/debit", { amount: 200 }),
      () => get("/balance"),
    ],
  },

  // /transactions
  {
    name: "/transactions: fresh card returns empty array",
    steps: [() => get("/transactions")],
  },
  {
    name: "/transactions: id DESC ordering across credit/debit/credit",
    steps: [
      () => post("/credit", { amount: 10 }),
      () => post("/debit", { amount: 3 }),
      () => post("/credit", { amount: 5 }),
      () => get("/transactions"),
    ],
  },
  {
    name: "/transactions: row shape carries voided_at null and note null",
    steps: [
      () => post("/credit", { amount: 100 }),
      () => get("/transactions"),
    ],
  },
  {
    name: "/transactions: limit=2 returns newest two",
    steps: [
      () => post("/credit", { amount: 10 }),
      () => post("/debit", { amount: 3 }),
      () => post("/credit", { amount: 5 }),
      () => get("/transactions?limit=2"),
    ],
  },
  {
    name: "/transactions: limit=0 clamps to 1 row",
    steps: [
      () => post("/credit", { amount: 10 }),
      () => post("/debit", { amount: 3 }),
      () => post("/credit", { amount: 5 }),
      () => get("/transactions?limit=0"),
    ],
  },

  // /debit
  {
    // DO oracle: the transaction payload carries ONLY the RETURNING columns
    // (id, amount, balance_after, created_at) — no counter, no note.
    name: "/debit: happy path returns 4-column transaction",
    steps: [
      () => post("/credit", { amount: 1000 }),
      () => post("/debit", { counter: 9, amount: 200 }),
    ],
  },
  {
    name: "/debit: insufficient balance rejected 400 with current balance",
    steps: [
      () => post("/credit", { amount: 100 }),
      () => post("/debit", { amount: 150 }),
    ],
  },
  {
    name: "/debit: zero and negative amounts rejected 400",
    steps: [
      () => post("/credit", { amount: 100 }),
      () => post("/debit", { amount: 0 }),
      () => post("/debit", { amount: -5 }),
    ],
  },
  {
    name: "/debit: non-integer amount 2.5 rejected 400",
    steps: [
      () => post("/credit", { amount: 100 }),
      () => post("/debit", { amount: 2.5 }),
    ],
  },
  {
    // counter is stored when an integer, NULL when absent — visible through
    // the SELECT * projection of /transactions.
    name: "/debit: counter null vs integer visible via /transactions",
    steps: [
      () => post("/credit", { amount: 1000 }),
      () => post("/debit", { counter: 9, amount: 200 }),
      () => post("/debit", { amount: 300 }),
      () => get("/transactions"),
    ],
  },

  // /credit
  {
    name: "/credit: happy path persists note",
    steps: [
      () => post("/credit", { amount: 100, note: "pos-topup" }),
      () => get("/transactions"),
    ],
  },
  {
    name: "/credit: amount over MAX_BALANCE rejected 400 overflow",
    steps: [() => post("/credit", { amount: 2147483648 })],
  },
  {
    // Exactly MAX_BALANCE fits; the next sat is the overflow boundary.
    name: "/credit: MAX_BALANCE accepted then +1 rejected 400",
    steps: [
      () => post("/credit", { amount: MAX_BALANCE }),
      () => post("/credit", { amount: 1 }),
    ],
  },
  {
    name: "/credit: zero, negative and non-integer amounts rejected 400",
    steps: [
      () => post("/credit", { amount: 0 }),
      () => post("/credit", { amount: -5 }),
      () => post("/credit", { amount: 2.5 }),
    ],
  },

  // /credit + /debit: lifecycle gate (FAULT-FINDING-6a) — the allow-list is
  // enforced where the balance is written, so a card terminated between the
  // handler's /card-state check and the write is still refused.
  {
    name: "/debit: terminated card refused 403, balance and journal untouched",
    steps: [
      () => post("/credit", { amount: 1000 }),
      () => post("/terminate"),
      () => post("/debit", { counter: 1, amount: 400, note: "pos-1" }),
      () => get("/balance"),
      () => get("/transactions"),
    ],
  },
  {
    name: "/credit: terminated card refused 403, balance and journal untouched",
    steps: [
      () => post("/credit", { amount: 1000 }),
      () => post("/terminate"),
      () => post("/credit", { amount: 500 }),
      () => get("/balance"),
      () => get("/transactions"),
    ],
  },
  {
    name: "/debit: wipe-requested card refused 403",
    steps: [
      () => post("/activate", { active_version: 1 }),
      () => post("/credit", { amount: 1000 }),
      () => post("/request-wipe"),
      () => post("/debit", { counter: 1, amount: 400 }),
      () => get("/balance"),
    ],
  },
  {
    name: "/credit: re-activated after terminate is served again",
    steps: [
      () => post("/credit", { amount: 1000 }),
      () => post("/terminate"),
      () => post("/activate", { active_version: 1 }),
      () => post("/credit", { amount: 100 }),
      () => get("/balance"),
    ],
  },
  {
    // An allow-list: a state string planted through a state import is refused
    // like the two documented blocked states, with a reason that does not echo it.
    name: "/debit: planted unknown lifecycle state refused 403 (allow-list)",
    steps: [
      () => post("/import-state", { version: 1, card_state: { state: "archived", latest_issued_version: 1, active_version: 1, balance: 1000 } }),
      () => post("/debit", { counter: 1, amount: 400 }),
      () => get("/balance"),
    ],
  },

  // /credit + /debit: idempotency key (FAULT-FINDING-2, PAYMENT-INTENTS.md
  // §1) — one applied operation per key; a repeat of the key is answered with
  // the original result; a refused operation records no key.
  {
    name: "/credit: same idempotency key twice returns the original transaction, one row",
    steps: [
      () => post("/credit", { amount: 1000, note: "topup", idempotencyKey: "key-credit-1" }),
      () => post("/credit", { amount: 1000, note: "topup", idempotencyKey: "key-credit-1" }),
      () => get("/balance"),
      () => get("/transactions"),
    ],
  },
  {
    name: "/credit: different idempotency keys are two operations",
    steps: [
      () => post("/credit", { amount: 1000, idempotencyKey: "key-credit-2" }),
      () => post("/credit", { amount: 1000, idempotencyKey: "key-credit-3" }),
      () => get("/balance"),
      () => get("/transactions"),
    ],
  },
  {
    name: "/credit: key reused for a different amount refused 409, nothing applied",
    steps: [
      () => post("/credit", { amount: 1000, idempotencyKey: "key-credit-4" }),
      () => post("/credit", { amount: 500, idempotencyKey: "key-credit-4" }),
      () => get("/balance"),
    ],
  },
  {
    name: "/debit: same idempotency key twice debits once and returns the original transaction",
    steps: [
      () => post("/credit", { amount: 2000 }),
      () => post("/debit", { counter: 3, amount: 400, note: "pos-1", idempotencyKey: "key-debit-1" }),
      () => post("/debit", { counter: 3, amount: 400, note: "pos-1", idempotencyKey: "key-debit-1" }),
      () => get("/balance"),
      () => get("/transactions"),
    ],
  },
  {
    // After the first debit the balance is 100: an unkeyed repeat would be
    // "Insufficient balance"; the replay is still the original success.
    name: "/debit: replay of an applied key is answered even when the balance has dropped",
    steps: [
      () => post("/credit", { amount: 500 }),
      () => post("/debit", { counter: 3, amount: 400, idempotencyKey: "key-debit-2" }),
      () => post("/debit", { counter: 3, amount: 400, idempotencyKey: "key-debit-2" }),
      () => post("/debit", { counter: 3, amount: 400 }),
    ],
  },
  {
    name: "/debit: a key shared with a credit names another operation (409)",
    steps: [
      () => post("/credit", { amount: 1000, idempotencyKey: "key-shared" }),
      () => post("/debit", { counter: 3, amount: 1000, idempotencyKey: "key-shared" }),
      () => get("/balance"),
    ],
  },
  {
    name: "/debit: a refused operation records no key — the retry is re-evaluated",
    steps: [
      () => post("/credit", { amount: 100 }),
      () => post("/debit", { counter: 3, amount: 150, idempotencyKey: "key-retry" }),
      () => post("/credit", { amount: 1000 }),
      () => post("/debit", { counter: 3, amount: 150, idempotencyKey: "key-retry" }),
      () => get("/balance"),
    ],
  },
  {
    name: "/credit + /debit: malformed idempotency key refused 400, nothing applied",
    steps: [
      () => post("/credit", { amount: 100, idempotencyKey: "" }),
      () => post("/credit", { amount: 100, idempotencyKey: 42 }),
      () => post("/credit", { amount: 100, idempotencyKey: "x".repeat(129) }),
      () => get("/balance"),
    ],
  },
  {
    // The replay reports an operation that is already done: it is answered
    // even once the card is terminated. An unrecorded key meets the gate.
    name: "/credit: replay is answered before the lifecycle gate; an unrecorded key meets it",
    steps: [
      () => post("/credit", { amount: 1000, idempotencyKey: "key-before-gate" }),
      () => post("/terminate"),
      () => post("/credit", { amount: 1000, idempotencyKey: "key-before-gate" }),
      () => post("/credit", { amount: 1000, idempotencyKey: "key-after-gate" }),
      () => get("/balance"),
    ],
  },

  // /void
  // Since C3h the Durable Object enforces the void rule itself (a POS charge
  // only: negative amount and the `pos:` note prefix; the reversal keeps the
  // balance at or below MAX_BALANCE). The mock mirrors it by hand, so these
  // cases are what pins the two together.
  {
    name: "/void: unknown transaction id 404",
    steps: [() => post("/void", { transactionId: 999 })],
  },
  {
    name: "/void: debit-then-void restores balance and writes void txn",
    steps: [
      () => post("/credit", { amount: 100, note: "topup" }),
      () => post("/debit", { counter: 9, amount: 40, note: "pos:1" }),
      () => post("/void", { transactionId: 2 }),
      () => get("/transactions"),
    ],
  },
  {
    name: "/void: double void rejected 400",
    steps: [
      () => post("/credit", { amount: 100 }),
      () => post("/debit", { amount: 40, note: "pos:1" }),
      () => post("/void", { transactionId: 2 }),
      () => post("/void", { transactionId: 2 }),
    ],
  },
  {
    name: "/void: voiding a credit (positive amount) rejected 400",
    steps: [
      () => post("/credit", { amount: 100 }),
      () => post("/void", { transactionId: 1 }),
    ],
  },
  {
    // A settled LNURL withdrawal carries the note `Payment: <n> units`.
    name: "/void: a settled withdrawal is refused 400 and nothing is written",
    steps: [
      () => post("/credit", { amount: 100 }),
      () => post("/debit", { counter: 3, amount: 40, note: "Payment: 40 units" }),
      () => post("/void", { transactionId: 2 }),
      () => get("/balance"),
      () => get("/transactions"),
    ],
  },
  {
    name: "/void: a debit without the pos: note prefix is refused 400",
    steps: [
      () => post("/credit", { amount: 100 }),
      () => post("/debit", { amount: 40 }),
      () => post("/void", { transactionId: 2 }),
      () => get("/balance"),
    ],
  },
  {
    // The C2b review's sequence, with operator routes only: charge 500 on a
    // funded card, top up to the cap, void the charge.
    name: "/void: a reversal above MAX_BALANCE is refused 400 and nothing is written",
    steps: [
      () => post("/credit", { amount: 500 }),
      () => post("/debit", { counter: 3, amount: 500, note: "pos:1" }),
      () => post("/credit", { amount: MAX_BALANCE }),
      () => post("/void", { transactionId: 2 }),
      () => get("/balance"),
      () => get("/transactions"),
    ],
  },
  {
    name: "/void: a reversal that lands exactly on MAX_BALANCE is applied",
    steps: [
      () => post("/credit", { amount: 500 }),
      () => post("/debit", { counter: 3, amount: 500, note: "pos:1" }),
      () => post("/credit", { amount: 2147483147 }),
      () => post("/void", { transactionId: 2 }),
      () => get("/balance"),
    ],
  },

  // /deliver-keys
  {
    name: "/deliver-keys: fresh card → keys_delivered v1, first_seen_at set",
    steps: [() => post("/deliver-keys")],
  },
  {
    name: "/deliver-keys: repeat delivery increments version to 2",
    steps: [() => post("/deliver-keys"), () => post("/deliver-keys")],
  },
  {
    // Re-delivery after activation resets to keys_delivered: active_version
    // and activated_at are cleared, latest_issued_version keeps counting.
    name: "/deliver-keys: after activate clears activation, version 2",
    steps: [
      () => post("/deliver-keys"),
      () => post("/activate", { active_version: 1 }),
      () => post("/deliver-keys"),
    ],
  },
  {
    name: "/deliver-keys: preserves existing balance",
    steps: [
      () => post("/credit", { amount: 500 }),
      () => post("/deliver-keys"),
    ],
  },

  // /activate
  {
    name: "/activate: invalid active_version 0/-1/1.5/missing rejected 400",
    steps: [
      () => post("/activate", { active_version: 0 }),
      () => post("/activate", { active_version: -1 }),
      () => post("/activate", { active_version: 1.5 }),
      () => post("/activate", {}),
    ],
  },
  {
    // Fresh insert seeds latest_issued_version = active_version.
    name: "/activate: fresh activate sets latest_issued_version = active_version",
    steps: [() => post("/activate", { active_version: 3 })],
  },
  {
    // Conflict path leaves latest_issued_version at the delivered count.
    name: "/activate: after deliver-keys keeps latest_issued_version",
    steps: [
      () => post("/deliver-keys"),
      () => post("/activate", { active_version: 2 }),
    ],
  },
  {
    // C3e (docs/engineering-campaign/evidence/C/CLAIMS-LIFECYCLE.md): an
    // activation deletes no withdrawal claim and no counter mark — they are
    // filed per key version. The one deletion that remains is the K1_FRESH
    // challenges (single-use authorizations, not claims), and only when the
    // tap proved the newest issued keys.
    name: "/activate: proves_new_keys at the latest version above 1 keeps taps and marks, and clears k1 challenges",
    steps: [
      () => post("/deliver-keys"),
      () => post("/activate", { active_version: 1 }),
      () => post("/check", { counterValue: 5, keyVersion: 1 }),
      () => post("/claim-tap", { counter: 6, keyVersion: 1, bolt11: "lnbc1" }),
      () => post("/k1-issue", { counterValue: 7, maxAgeSec: 60 }),
      () => post("/deliver-keys"),
      () => post("/activate", { active_version: 2, proves_new_keys: true }),
      // The previous keys' counter and claim stay refused, under their own version.
      () => post("/check", { counterValue: 5, keyVersion: 1 }),
      () => post("/claim-tap", { counter: 6, keyVersion: 1, bolt11: "lnbc2" }),
      // The new version has a mark of its own: a re-programmed card may
      // start again below the old mark ...
      () => post("/check", { counterValue: 1, keyVersion: 2 }),
      // That check raised version 2's own mark: the same counter is refused
      // again under version 2, and the mock and the real object must agree.
      () => post("/check", { counterValue: 1, keyVersion: 2 }),
      // ... while the global mark — the highest counter under any version —
      // did not move down.
      () => post("/check-readonly", { counterValue: 4 }),
      (ctx) => post("/k1-verify", { k1: k1From(ctx[4]), counterValue: 7, ttlSeconds: 60 }),
    ],
  },
  {
    // A card on its first key version has no previous keys: its claims were
    // made with the keys it holds now and stay (issue #53: a callback
    // refused for balance still consumes the tap, across the first
    // activation). The k1 challenge stays too: there are no new keys to prove.
    name: "/activate: proves_new_keys on a card's first key version keeps everything",
    steps: [
      () => post("/deliver-keys"),
      () => post("/check", { counterValue: 5 }),
      () => post("/claim-tap", { counter: 6, bolt11: "lnbc1" }),
      () => post("/k1-issue", { counterValue: 7, maxAgeSec: 60 }),
      () => post("/activate", { active_version: 1, proves_new_keys: true }),
      () => post("/check", { counterValue: 5 }),
      () => post("/claim-tap", { counter: 6, bolt11: "lnbc2" }),
      (ctx) => post("/k1-verify", { k1: k1From(ctx[3]), counterValue: 7, ttlSeconds: 60 }),
    ],
  },
  {
    name: "/activate: proves_new_keys for a version below the latest keeps them",
    steps: [
      () => post("/deliver-keys"),
      () => post("/deliver-keys"),
      () => post("/check", { counterValue: 5 }),
      () => post("/claim-tap", { counter: 6, bolt11: "lnbc1" }),
      () => post("/activate", { active_version: 1, proves_new_keys: true }),
      () => post("/check", { counterValue: 5 }),
      () => post("/claim-tap", { counter: 6, bolt11: "lnbc2" }),
    ],
  },
  {
    // The batch activate action has no proof of the card's keys: it omits the flag.
    name: "/activate: without proves_new_keys (batch activate) keeps them",
    steps: [
      () => post("/deliver-keys"),
      () => post("/check", { counterValue: 5 }),
      () => post("/claim-tap", { counter: 6, bolt11: "lnbc1" }),
      () => post("/activate", { active_version: 1 }),
      () => post("/check", { counterValue: 5 }),
      () => post("/claim-tap", { counter: 6, bolt11: "lnbc2" }),
    ],
  },
  {
    // A late request that read the card before another activation finds it active.
    name: "/activate: proves_new_keys on an already-active card keeps the claims made after its activation",
    steps: [
      () => post("/deliver-keys"),
      () => post("/activate", { active_version: 1 }),
      () => post("/deliver-keys"),
      () => post("/activate", { active_version: 2, proves_new_keys: true }),
      () => post("/check", { counterValue: 5 }),
      () => post("/claim-tap", { counter: 6, bolt11: "lnbc1" }),
      () => post("/activate", { active_version: 2, proves_new_keys: true }),
      () => post("/check", { counterValue: 5 }),
      () => post("/claim-tap", { counter: 6, bolt11: "lnbc2" }),
    ],
  },
  {
    name: "/activate: proves_new_keys after terminate keeps the claims",
    steps: [
      () => post("/deliver-keys"),
      () => post("/deliver-keys"),
      () => post("/check", { counterValue: 5 }),
      () => post("/claim-tap", { counter: 6, bolt11: "lnbc1" }),
      () => post("/terminate"),
      () => post("/activate", { active_version: 2, proves_new_keys: true }),
      () => post("/check", { counterValue: 5 }),
      () => post("/claim-tap", { counter: 6, bolt11: "lnbc2" }),
    ],
  },
  {
    name: "/activate: proves_new_keys on a card without a row activates and clears nothing that exists",
    steps: [
      () => post("/activate", { active_version: 2, proves_new_keys: true }),
      () => post("/check", { counterValue: 5 }),
    ],
  },
  {
    name: "/activate: re-activate after terminate clears terminated_at",
    steps: [
      () => post("/activate", { active_version: 2 }),
      () => post("/terminate"),
      () => post("/activate", { active_version: 3 }),
    ],
  },

  // /terminate
  {
    // Terminate PRESERVES tap claims and replay_state (ledger FINDING-3): the
    // already-used counter stays refused after terminate, the next counter is
    // accepted, and /list-taps still shows the earlier rows.
    name: "/terminate: preserves taps + replay_state, emits only terminated event",
    steps: [
      () => post("/check", { counterValue: 5 }),
      () => post("/record-read", { counterValue: 5 }),
      () => post("/terminate"),
      () => post("/check", { counterValue: 5 }),
      () => post("/check", { counterValue: 6 }),
      () => get("/list-taps"),
    ],
  },
  {
    name: "/terminate: keeps balance and latest_issued_version",
    steps: [
      () => post("/activate", { active_version: 2 }),
      () => post("/credit", { amount: 100 }),
      () => post("/terminate"),
    ],
  },

  // /request-wipe
  {
    name: "/request-wipe: fresh card 404 {state:'new'}",
    steps: [() => post("/request-wipe")],
  },
  {
    name: "/request-wipe: after activate returns full wipe_requested row",
    steps: [
      () => post("/activate", { active_version: 1 }),
      () => post("/request-wipe"),
    ],
  },
  {
    // mark-pending creates a card_state row with no other lifecycle
    // timestamps, so the wipe_requested pseudo-row is the ONLY merged row.
    name: "/request-wipe: wipe_requested event in /list-taps (via mark-pending)",
    steps: [
      () => post("/mark-pending", { key_provenance: "public_issuer", key_fingerprint: "abc123", key_label: "Venue A" }),
      () => post("/request-wipe"),
      () => get("/list-taps"),
    ],
  },

  // /mark-pending
  {
    name: "/mark-pending: fresh with provenance trio",
    steps: [
      () =>
        post("/mark-pending", {
          key_provenance: "public_issuer",
          key_fingerprint: "abc123",
          key_label: "Venue A",
        }),
    ],
  },
  {
    name: "/mark-pending: empty body stores null provenance",
    steps: [() => post("/mark-pending", {})],
  },
  {
    name: "/mark-pending: second call already_exists",
    steps: [
      () => post("/mark-pending", { key_provenance: "public_issuer" }),
      () => post("/mark-pending", { key_provenance: "env_issuer" }),
    ],
  },
  {
    name: "/mark-pending: on activated card already_exists with current state",
    steps: [
      () => post("/activate", { active_version: 1 }),
      () => post("/mark-pending", { key_provenance: "public_issuer" }),
    ],
  },

  // /discover
  {
    name: "/discover: fresh card → discovered with explicit version + provenance",
    steps: [
      () =>
        post("/discover", {
          key_provenance: "env_issuer",
          key_fingerprint: "abc123",
          key_label: "Venue A",
          active_version: 2,
        }),
    ],
  },
  {
    name: "/discover: fresh card without active_version defaults to 1",
    steps: [
      () => post("/discover", { key_provenance: "public_issuer", key_fingerprint: "abc123", key_label: "Venue A" }),
    ],
  },
  {
    // COALESCE overwrite direction: a non-null incoming provenance wins.
    name: "/discover: from pending upgrades with new provenance + already_exists",
    steps: [
      () => post("/mark-pending", { key_provenance: "public_issuer", key_fingerprint: "abc123", key_label: "Venue A" }),
      () =>
        post("/discover", {
          key_provenance: "env_issuer",
          key_fingerprint: "def456",
          key_label: "Venue B",
          active_version: 2,
        }),
    ],
  },
  {
    name: "/discover: from active leaves state unchanged, already_exists",
    steps: [
      () => post("/activate", { active_version: 1 }),
      () => post("/discover", { key_provenance: "env_issuer", active_version: 5 }),
    ],
  },
  {
    // COALESCE keep direction: null/absent incoming provenance preserves the
    // stored trio.
    name: "/discover: absent provenance keeps existing trio (COALESCE)",
    steps: [
      () => post("/mark-pending", { key_provenance: "public_issuer", key_fingerprint: "abc123", key_label: "Venue A" }),
      () => post("/discover", { active_version: 3 }),
    ],
  },

  // /get-config /set-config /set-k2
  {
    name: "/get-config: fresh card returns null",
    steps: [() => get("/get-config")],
  },
  {
    name: "/set-config: empty object → get returns fakewallet default",
    steps: [() => post("/set-config", {}), () => get("/get-config")],
  },
  {
    name: "/set-config: K2 null omitted from get",
    steps: [
      () => post("/set-config", { K2: null }),
      () => get("/get-config"),
    ],
  },
  {
    name: "/set-config: K2 + pull_payment_id + extras round-trip via get",
    steps: [
      () => post("/set-config", { K2: "aabbcc", pull_payment_id: "pp1", extra: "x" }),
      () => get("/get-config"),
    ],
  },
  {
    name: "/set-k2: on fresh card creates fakewallet config row",
    steps: [
      () => post("/set-k2", { K2: "ddee" }),
      () => get("/get-config"),
    ],
  },
  {
    name: "/set-k2: preserves existing payment_method",
    steps: [
      () => post("/set-config", { payment_method: "clnrest" }),
      () => post("/set-k2", { K2: "ddee" }),
      () => get("/get-config"),
    ],
  },
  {
    // The upsert replaces the whole row: an unset K2 is excluded.K2 = NULL.
    name: "/set-config: overwrite without K2 clears prior K2",
    steps: [
      () => post("/set-config", { K2: "aabbcc" }),
      () => post("/set-config", { payment_method: "proxy" }),
      () => get("/get-config"),
    ],
  },

  // /export-state + /import-state
  {
    name: "/export-state: fresh card exports nulls and empty arrays",
    steps: [() => get("/export-state")],
  },
  {
    name: "/export-state: mixed activity shape incl. singleton rows",
    steps: [
      () => post("/check", { counterValue: 5 }),
      () => post("/record-read", { counterValue: 6 }),
      () => post("/credit", { amount: 500, note: "topup" }),
      () => post("/set-config", { K2: "aabbcc", payment_method: "clnrest" }),
      () => get("/export-state"),
    ],
  },
  {
    // Full round-trip in ONE instance: the export body from step 4 is fed
    // verbatim to /import-state on the same DO, and the re-export must
    // normalize identically (only masked _at fields and config_json key
    // order — stable for normal keys — could vary).
    name: "/export-state + /import-state: full round-trip re-exports equal body",
    steps: [
      () => post("/check", { counterValue: 4 }),
      () => post("/credit", { amount: 500, note: "topup" }),
      () => post("/set-config", { K2: "aabbcc", payment_method: "clnrest", pull_payment_id: "pp1", extra: "x" }),
      () => post("/record-read", { counterValue: 3 }),
      () => get("/export-state"),
      (ctx) => post("/import-state", ctx[4]),
      () => get("/export-state"),
    ],
  },
  {
    // Import DELETEs every table BEFORE re-inserting: a body with no
    // sections leaves the card factory-fresh.
    name: "/import-state: version-1-only body deletes all prior state",
    steps: [
      () => post("/check", { counterValue: 5 }),
      () => post("/credit", { amount: 100 }),
      () => post("/import-state", { version: 1 }),
      () => post("/check", { counterValue: 5 }),
      () => get("/balance"),
    ],
  },
  {
    name: "/import-state: version 2 rejected 400",
    steps: [() => post("/import-state", { version: 2 })],
  },
  {
    // AUTOINCREMENT parity: sqlite_sequence only grows — a /credit after the
    // import continues beyond the largest restored id.
    name: "/import-state: credit after import continues txn ids past max",
    steps: [
      () =>
        post("/import-state", {
          version: 1,
          card_state: { state: "active", latest_issued_version: 1, balance: 100 },
          transactions: [
            { id: 7, counter: null, amount: 100, balance_after: 100, created_at: 1000, note: "seed", voided_at: null },
          ],
        }),
      () => post("/credit", { amount: 50 }),
    ],
  },
  {
    name: "/import-state: restores replay_state counter for /check",
    steps: [
      () => post("/import-state", { version: 1, replay_state: { singleton: 1, last_counter: 9 } }),
      () => post("/check", { counterValue: 9 }),
      () => post("/check", { counterValue: 10 }),
    ],
  },

  // malformed JSON — PARITY (ops#35 safe-parse, ops#36 wave-2 routes): the
  // DO handlers' text()+JSON.parse wrapper keeps the documented 400
  // observable on the real-DO leg. Both legs must agree.
  {
    name: "/debit: malformed JSON body rejected 400",
    steps: [() => rawPost("/debit", "{not json")],
  },
  {
    name: "/activate: malformed JSON body rejected 400",
    steps: [() => rawPost("/activate", "{not json")],
  },

  // -------------------------------------------------------------------------
  // wave-3 contract cases (ops#37) — /list-taps + /transactions upper clamps,
  // /card-state full-row lifecycle chains, get-config reserved-key edges
  // (re-oracled by ops#43: /import-state formerly the only path that could
  // plant reserved keys in config_json, now rejects them 400 pre-DELETE),
  // /import-state rowid-alias datatype edges, and /analytics NULL
  // amount_msat aggregation semantics.
  // -------------------------------------------------------------------------

  // upper clamps
  {
    // 201 read rows + limit=999: the clamp keeps 200 — counters 201..2 in
    // counter-DESC order (record-read never creates a card_state row, so
    // no lifecycle pseudo-rows compete for the slice).
    name: "/list-taps: 201 rows + limit=999 clamps to 200 (oldest dropped)",
    steps: [
      ...Array.from({ length: 201 }, (_, i) => () => post("/record-read", { counterValue: i + 1 })),
      () => get("/list-taps?limit=999"),
    ],
  },
  {
    name: "/transactions: import 201 txns + limit=999 clamps to 200",
    steps: [
      () =>
        post("/import-state", {
          version: 1,
          transactions: Array.from({ length: 201 }, (_, i) => ({
            id: i + 1,
            counter: null,
            amount: 1,
            balance_after: 1,
            created_at: 1000 + (i + 1),
            note: null,
            voided_at: null,
          })),
        }),
      () => get("/transactions?limit=999"),
    ],
  },
  {
    // Pins that the clamp is not off-by-one downward: limit exactly 200
    // over 201 rows still returns 200.
    name: "/list-taps: 201 rows + limit=200 exact returns 200",
    steps: [
      ...Array.from({ length: 201 }, (_, i) => () => post("/record-read", { counterValue: i + 1 })),
      () => get("/list-taps?limit=200"),
    ],
  },

  // /card-state full-row chains
  {
    // DO oracle (cardStateHandlers.handleGetCardState): no row → the full
    // 12-field default object (no singleton column) — pins every field.
    name: "/card-state: fresh card returns full default row",
    steps: [() => get("/card-state")],
  },
  {
    // discover's pending→discovered UPDATE touches state / active_version /
    // provenance trio only — latest_issued_version keeps the pending row's
    // default 0 (only the fresh-INSERT path seeds liv = version).
    name: "/card-state: mark-pending → discover full row (trio, liv stays 0)",
    steps: [
      () => post("/mark-pending", { key_provenance: "public_issuer", key_fingerprint: "abc123", key_label: "Venue A" }),
      () => post("/discover", { key_provenance: "env_issuer", key_fingerprint: "def456", key_label: "Venue B", active_version: 2 }),
      () => get("/card-state"),
    ],
  },
  {
    // activate's conflict UPDATE leaves keys_delivered_at alone (only the
    // fresh-INSERT column list NULLs it).
    name: "/card-state: deliver-keys → activate keeps keys_delivered_at",
    steps: [
      () => post("/deliver-keys"),
      () => post("/activate", { active_version: 1 }),
      () => get("/card-state"),
    ],
  },
  {
    // terminate's UPDATE only sets state + terminated_at — active_version
    // and activated_at survive it; a later activate clears terminated_at.
    name: "/card-state: terminate keeps active_version, re-activate clears terminated_at",
    steps: [
      () => post("/activate", { active_version: 2 }),
      () => post("/terminate"),
      () => get("/card-state"),
      () => post("/activate", { active_version: 3 }),
      () => get("/card-state"),
    ],
  },
  {
    // Every field of the card_state row after a full provision → wipe
    // chain: liv from deliver-keys, trio from mark-pending, all four
    // lifecycle timestamps except terminated_at set.
    name: "/card-state: request-wipe full row after provision chain (every field)",
    steps: [
      () => post("/mark-pending", { key_provenance: "percard", key_fingerprint: "ff11", key_label: "L" }),
      () => post("/deliver-keys"),
      () => post("/activate", { active_version: 1 }),
      () => post("/request-wipe"),
      () => get("/card-state"),
    ],
  },

  // get-config reserved-key guard edges (ops#43, owner disposition
  // validate/strip: /import-state — formerly the only path that could
  // plant reserved keys in config_json — now rejects them with a 400
  // BEFORE its DELETEs, so a refused import leaves state untouched)
  {
    // set-config's destructure strips the reserved keys before stringifying
    // rest, so the get-config extras spread can never see (or double-apply)
    // them.
    name: "/set-config: reserved keys never leak into extras",
    steps: [
      () => post("/set-config", { K2: "aabb", payment_method: "clnrest", pull_payment_id: "pp1", custom: "x" }),
      () => get("/get-config"),
    ],
  },
  {
    // ops#43: config_json planting all three reserved keys is rejected
    // 400 (reserved_keys lists them) before any table DELETE — on a fresh
    // DO the refused import leaves no card_config row (get-config null).
    name: "config: import rejects reserved keys in config_json (400, state untouched)",
    steps: [
      () =>
        post("/import-state", {
          version: 1,
          card_config: {
            K2: "col-k2",
            payment_method: "clnrest",
            pull_payment_id: "col-pp",
            config_json: "{\"K2\":\"json-k2\",\"payment_method\":\"proxy\",\"pull_payment_id\":\"json-pp\"}",
          },
        }),
      () => get("/get-config"),
    ],
  },
  {
    name: "config: import extras without reserved keys keep typed columns",
    steps: [
      () =>
        post("/import-state", {
          version: 1,
          card_config: {
            K2: "col-k2",
            payment_method: "clnrest",
            pull_payment_id: "col-pp",
            config_json: "{\"custom\":1}",
          },
        }),
      () => get("/get-config"),
    ],
  },
  {
    // The guard counts OWN properties: a null-valued reserved key is still
    // planted (the falsy value is what made the old override pernicious —
    // the get-config spread kept the key present with null).
    name: "config: import rejects falsy reserved extra (K2 null)",
    steps: [
      () =>
        post("/import-state", {
          version: 1,
          card_config: {
            K2: "col-k2",
            payment_method: "clnrest",
            config_json: "{\"K2\":null}",
          },
        }),
      () => get("/get-config"),
    ],
  },
  {
    // Same hasOwnProperty rule for payment_method: the empty string is
    // rejected instead of surviving the spread as "" in place of the
    // typed column / fakewallet default.
    name: "config: import rejects falsy reserved extra (payment_method empty string)",
    steps: [
      () =>
        post("/import-state", {
          version: 1,
          card_config: {
            K2: "col-k2",
            payment_method: "clnrest",
            config_json: "{\"payment_method\":\"\"}",
          },
        }),
      () => get("/get-config"),
    ],
  },
  {
    // With the planting path closed, set-k2's typed-K2 UPDATE/INSERT is
    // the whole truth: the rejected import created no row, so set-k2
    // INSERTs with the fakewallet default and get-config projects the
    // typed K2 — no extras override possible.
    name: "config: set-k2 after rejected import lands typed K2 un-overridden",
    steps: [
      () =>
        post("/import-state", {
          version: 1,
          card_config: {
            K2: "col-k2",
            payment_method: "clnrest",
            config_json: "{\"K2\":\"json-k2\"}",
          },
        }),
      () => post("/set-k2", { K2: "new-k2" }),
      () => get("/get-config"),
    ],
  },
  {
    // Invalid config_json: the ops#43 guard only inspects PARSEABLE
    // objects, so the raw unparseable string still imports verbatim;
    // get-config warns and drops the extras entirely (typed columns
    // survive); export-state round-trips the raw string (updated_at is
    // masked by the normalizer on both legs).
    name: "config: import invalid config_json → get drops extras, export round-trips raw",
    steps: [
      () =>
        post("/import-state", {
          version: 1,
          card_config: {
            K2: "col-k2",
            payment_method: "clnrest",
            config_json: "{not json",
          },
        }),
      () => get("/get-config"),
      () => get("/export-state"),
    ],
  },

  // /import-state rowid-alias datatype edges
  {
    // counter is INTEGER PRIMARY KEY (a rowid alias): a non-numeric
    // bind is a datatype mismatch the real workerd stub surfaces as an
    // UNCATCHABLE jsg error (ops#37 wave 3 parked family). Per the
    // ops#42 pre-validate decision the handler validates rowid-alias
    // binds BEFORE the DELETE phase and answers with a
    // dispatcher-controlled 400 — observable on both legs, so this
    // case asserts full cross-implementation parity again. The seeded
    // tap row must SURVIVE the rejected import (the old 500 oracle
    // emptied the tables; the 400 runs before any DELETE).
    name: "/import-state: non-numeric tap counter → 400, existing rows survive",
    steps: [
      () => post("/record-read", { counterValue: 5 }),
      () =>
        post("/import-state", {
          version: 1,
          taps: [
            { counter: "abc", bolt11: null, status: "read", payment_hash: null, amount_msat: null, user_agent: null, request_url: null, created_at: 100, updated_at: 100 },
          ],
        }),
      () => get("/list-taps"),
    ],
  },
  {
    // Same rowid-alias mismatch for a fractional REAL bind, now a
    // controlled 400 on both legs (ops#42 pre-validate; see the case
    // above for the mechanism and the survival oracle).
    name: "/import-state: float tap counter 5.5 → 400, existing rows survive",
    steps: [
      () => post("/record-read", { counterValue: 5 }),
      () =>
        post("/import-state", {
          version: 1,
          taps: [
            { counter: 5.5, bolt11: null, status: "read", payment_hash: null, amount_msat: null, user_agent: null, request_url: null, created_at: 100, updated_at: 100 },
          ],
        }),
      () => get("/list-taps"),
    ],
  },
  {
    // Hex literals are the one numeric-looking class where Number()
    // and SQLite affinity disagree: JS parses "0x10" as 16, SQLite
    // keeps it TEXT → the escaped rowid-alias mismatch (verified
    // against the real stub in the ops#42 session). The shared
    // predicate rejects them, so both legs answer the controlled 400.
    // (Decimal-integer forms all agree: " 123 "→123, "1e2"→100,
    // "+7"→7, "5.0"→5 coerce identically on both legs.)
    name: "/import-state: hex-literal tap counter → 400 (Number/affinity divergence closed)",
    steps: [
      () => post("/record-read", { counterValue: 5 }),
      () =>
        post("/import-state", {
          version: 1,
          taps: [
            { counter: "0x10", bolt11: null, status: "read", payment_hash: null, amount_msat: null, user_agent: null, request_url: null, created_at: 100, updated_at: 100 },
          ],
        }),
      () => get("/list-taps"),
    ],
  },

  // /import-state NOT NULL required-field edges (ops#65 pre-validate).
  // Verified on the real stub: a NOT NULL violation here is another
  // ESCAPED jsg class (`SQLITE_CONSTRAINT_NOTNULL` rejects the stub RPC
  // outside the dispatcher's catch), same observable as the SQLITE_MISMATCH
  // family — so the pre-DELETE 400 is the only dispatcher-controlled
  // surface, and every case carries the rows-survive oracle.
  {
    // A tap missing created_at (bound verbatim into a NOT NULL column)
    // is rejected before the DELETE phase; the seeded tap survives.
    name: "/import-state: tap missing created_at → 400, existing rows survive",
    steps: [
      () => post("/record-read", { counterValue: 5 }),
      () =>
        post("/import-state", {
          version: 1,
          taps: [
            { counter: 9, bolt11: null, status: "read", payment_hash: null, amount_msat: null, user_agent: null, request_url: null, updated_at: 100 },
          ],
        }),
      () => get("/list-taps"),
    ],
  },
  {
    // Same family for transactions[].amount; the seeded /credit txn
    // (id 1) survives the refused import.
    name: "/import-state: transaction missing amount → 400, existing rows survive",
    steps: [
      () => post("/credit", { amount: 10, note: "seed" }),
      () =>
        post("/import-state", {
          version: 1,
          transactions: [
            { id: 7, counter: null, balance_after: 5, created_at: 100, note: null, voided_at: null },
          ],
        }),
      () => get("/transactions"),
    ],
  },
  {
    // replay_state.last_counter is the only NOT NULL bind on that table;
    // the seeded counter survives (check-readonly still reports 5).
    name: "/import-state: null replay_state.last_counter → 400, seeded counter survives",
    steps: [
      () => post("/check", { counterValue: 5 }),
      () => post("/import-state", { version: 1, replay_state: { singleton: 1, last_counter: null } }),
      () => post("/check-readonly", { counterValue: 6 }),
    ],
  },
  {
    // card_state.state / .latest_issued_version are bound verbatim
    // (NOT NULL); .balance is NOT in this family — the handler defaults
    // it ?? 0, so a null balance is a valid 200 (pinned in the real-stub
    // suite). The seeded pending row survives the refused import.
    name: "/import-state: null card_state.state → 400, seeded card state survives",
    steps: [
      () => post("/mark-pending", { key_provenance: null, key_fingerprint: null, key_label: null }),
      () => post("/import-state", { version: 1, card_state: { singleton: 1, state: null, latest_issued_version: 0, balance: 0 } }),
      () => get("/card-state"),
    ],
  },

  // /import-state duplicate-rowid binds (ops#71 pre-validate). Verified
  // on the real stub: a repeated effective rowid key fails the second
  // INSERT with an ESCAPED `SQLITE_CONSTRAINT_PRIMARYKEY` and the import
  // lands PARTIALLY applied; the mock used to 200 with silent
  // last-write-wins. Every case carries the rows-survive oracle.
  {
    name: "/import-state: duplicate tap counters → 400, existing rows survive",
    steps: [
      () => post("/record-read", { counterValue: 5 }),
      () =>
        post("/import-state", {
          version: 1,
          taps: [
            { counter: 5, bolt11: null, status: "read", payment_hash: null, amount_msat: null, user_agent: null, request_url: null, created_at: 100, updated_at: 100 },
            { counter: 5, bolt11: null, status: "read", payment_hash: null, amount_msat: null, user_agent: null, request_url: null, created_at: 110, updated_at: 110 },
          ],
        }),
      () => get("/list-taps"),
    ],
  },
  {
    // "123" and 123 coerce to the SAME rowid — the duplicate pass
    // compares coerced integer keys, not raw values.
    name: "/import-state: coercion-equal counters (\"123\" and 123) → 400",
    steps: [
      () =>
        post("/import-state", {
          version: 1,
          taps: [
            { counter: "123", bolt11: null, status: "read", payment_hash: null, amount_msat: null, user_agent: null, request_url: null, created_at: 100, updated_at: 100 },
            { counter: 123, bolt11: null, status: "read", payment_hash: null, amount_msat: null, user_agent: null, request_url: null, created_at: 110, updated_at: 110 },
          ],
        }),
      () => get("/list-taps"),
    ],
  },
  {
    // The taps table is cleared before the inserts, so auto-assignment
    // is body-deterministic: [null, 1] lands the null on rowid 1 and the
    // later explicit 1 collides — caught pre-DELETE.
    name: "/import-state: null counter colliding with later explicit 1 → 400",
    steps: [
      () =>
        post("/import-state", {
          version: 1,
          taps: [
            { counter: null, bolt11: null, status: "read", payment_hash: null, amount_msat: null, user_agent: null, request_url: null, created_at: 100, updated_at: 100 },
            { counter: 1, bolt11: null, status: "read", payment_hash: null, amount_msat: null, user_agent: null, request_url: null, created_at: 110, updated_at: 110 },
          ],
        }),
      () => get("/list-taps"),
    ],
  },
  {
    name: "/import-state: duplicate transaction ids → 400, seeded txn survives",
    steps: [
      () => post("/credit", { amount: 10, note: "seed" }),
      () =>
        post("/import-state", {
          version: 1,
          transactions: [
            { id: 7, counter: null, amount: 5, balance_after: 5, created_at: 100, note: null, voided_at: null },
            { id: 7, counter: null, amount: 6, balance_after: 6, created_at: 110, note: null, voided_at: null },
          ],
        }),
      () => get("/transactions"),
    ],
  },
  {
    // No-false-positive guard: mixed batches that do NOT collide must
    // keep importing. SQLite auto-assigns largest-so-far + 1 per insert:
    // -5 first pulls the null down to -4 (not 1), then 9 lands plainly.
    name: "/import-state: mixed non-colliding counters (negative, null, explicit) import cleanly",
    steps: [
      () =>
        post("/import-state", {
          version: 1,
          taps: [
            { counter: -5, bolt11: null, status: "read", payment_hash: null, amount_msat: null, user_agent: null, request_url: null, created_at: 100, updated_at: 100 },
            { counter: null, bolt11: null, status: "read", payment_hash: null, amount_msat: null, user_agent: null, request_url: null, created_at: 110, updated_at: 110 },
            { counter: 9, bolt11: null, status: "read", payment_hash: null, amount_msat: null, user_agent: null, request_url: null, created_at: 120, updated_at: 120 },
          ],
        }),
      () => get("/list-taps"),
    ],
  },
  {
    // Column affinity converts a numeric string before the rowid-alias
    // integer check — the row lands with counter 123.
    name: "/import-state: numeric-string counter coerced to integer",
    steps: [
      () =>
        post("/import-state", {
          version: 1,
          taps: [
            { counter: "123", bolt11: null, status: "read", payment_hash: null, amount_msat: null, user_agent: null, request_url: null, created_at: 100, updated_at: 100 },
          ],
        }),
      () => get("/list-taps"),
    ],
  },
  {
    // NULL into the rowid alias auto-assigns max(rowid)+1: the seeded 5 is
    // followed by 6 — counter-DESC shows 6 then 5.
    name: "/import-state: null counter auto-assigns max rowid + 1",
    steps: [
      () =>
        post("/import-state", {
          version: 1,
          taps: [
            { counter: 5, bolt11: null, status: "read", payment_hash: null, amount_msat: null, user_agent: null, request_url: null, created_at: 100, updated_at: 100 },
            { counter: null, bolt11: null, status: "read", payment_hash: null, amount_msat: null, user_agent: null, request_url: null, created_at: 110, updated_at: 110 },
          ],
        }),
      () => get("/list-taps"),
    ],
  },

  // /analytics NULL amount_msat
  {
    // SQL SUM ignores NULL amount_msat: the read row (amount NULL)
    // contributes to totalTaps only; the valued completed row feeds every
    // msat bucket.
    name: "/analytics: NULL-amount rows mixed with valued rows — SUM ignores NULLs",
    steps: [
      () => post("/record-read", { counterValue: 5 }),
      () => post("/record-tap", { counterValue: 6, amountMsat: 1000 }),
      () => post("/update-tap-status", { counter: 6, status: "completed" }),
      () => get("/analytics"),
    ],
  },
  {
    // A completed row with NULL amount counts in completedTaps but adds
    // nothing to completedMsat (SUM treats the NULL as absent).
    name: "/analytics: completed row with NULL amount counted in taps, not msat",
    steps: [
      () => post("/record-tap", { counterValue: 5 }),
      () => post("/update-tap-status", { counter: 5, status: "completed" }),
      () => post("/record-tap", { counterValue: 6, amountMsat: 700 }),
      () => post("/update-tap-status", { counter: 6, status: "completed" }),
      () => get("/analytics"),
    ],
  },
];
