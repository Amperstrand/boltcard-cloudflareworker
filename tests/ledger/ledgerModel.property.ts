/**
 * Model-based tests of the boltcard ledger against the REAL Durable Object
 * (full Worker pipeline, real SQLite, vitest-pool-workers).
 *
 * Run:  bash tests/ledger/run-ledger-model.sh            (see LEDGER_* knobs there)
 * Also picked up by `npm run test:integration` through
 * tests/integration/ledger/ledgerModel.test.ts.
 */

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import fc from "fast-check";
import { AUTH_OK, CARD_RULE_FINDINGS, MAX_BALANCE_DOCS, ReferenceCardLedger, parseAmountDocumented, reconDeltaPossible, type FindingId } from "./referenceLedger.js";
import { LedgerWorker, financialSnapshot, ledgerUid, auditDelta, auditToString, quietWorkerLogs, reconTotals, type VirtualCard, type WResponse } from "./ledgerWorker.js";
import { AMOUNT_BOUNDARIES, commandsArb, LedgerWorld } from "./ledgerCommands.js";
import { LEDGER_ENV } from "./ledgerEnv.js";
import { MAX_BALANCE } from "../../utils/constants.js";

const LONG = { timeout: 900_000 };

function randomSeed(): number {
  const buf = new Uint32Array(1);
  crypto.getRandomValues(buf);
  return buf[0]! % 2147483647;
}

/**
 * ONE seed drives every randomized test of the run, so a run is replayed
 * with a single `LEDGER_SEED=<seed>`. It is part of every suite title: the
 * default reporter hides console output of passing tests, but the titles
 * are printed (`--reporter=verbose`).
 */
const SEED = LEDGER_ENV.seed ?? randomSeed();
const SUITE = `ledger model, seed ${SEED}${LEDGER_ENV.strict ? ", LEDGER_STRICT" : ""}`;

function withSeed(seed: number, e: unknown): Error {
  const message = e instanceof Error ? e.message : String(e);
  return new Error(`seed=${seed}  (replay: LEDGER_SEED=${seed} bash tests/ledger/run-ledger-model.sh)\n${message}`, { cause: e });
}

let w: LedgerWorker;
let restoreLogs: () => void;

beforeAll(async () => {
  restoreLogs = await quietWorkerLogs();
  w = new LedgerWorker();
  await w.login();
});

afterAll(() => {
  restoreLogs();
});

async function newWorld(seed: number, ack: readonly FindingId[] = CARD_RULE_FINDINGS): Promise<LedgerWorld> {
  const model = new ReferenceCardLedger({ version: 1, ack });
  const world = new LedgerWorld(w, ledgerUid(), model, String(seed));
  await world.setup();
  return world;
}

describe(`${SUITE}: model vs the real Durable Object`, () => {
  it("pins the constants the model duplicates from the documentation", () => {
    expect(MAX_BALANCE).toBe(MAX_BALANCE_DOCS);
  });

  it(
    `random command sequences keep every invariant (characterization: ${CARD_RULE_FINDINGS.join(" ")} acknowledged)`,
    LONG,
    async () => {
      const seed = SEED;
      try {
        await fc.assert(
          fc.asyncProperty(commandsArb, async (cmds) => {
            const world = await newWorld(seed);
            await world.runAll(cmds);
          }),
          { seed, numRuns: LEDGER_ENV.numRuns ?? 40, endOnFailure: true },
        );
      } catch (e) {
        throw withSeed(seed, e);
      }
    },
  );
});

// ---------------------------------------------------------------------------
// Amount boundaries — characterize accept / reject / round per input
// ---------------------------------------------------------------------------

interface AmountCase {
  input: unknown;
  /** Documented outcome: accept iff a positive integer the card can absorb. */
  documented: "accept" | "reject";
}

/**
 * Inputs whose as-implemented handling differs from the documented rule
 * (FINDING-5): parseInt truncation turns a non-integer notation into a
 * smaller positive integer instead of rejecting it.
 */
const F5_DIVERGENT_INPUTS: unknown[] = [5.5, 1.5, 1e21, "5.5", " 50 ", "+50", "1e3", "1E3", "1.0", "50.9", "1_000", "1,000"];

/** Documented outcome of an amount on a card holding 2000. */
function classify(raw: unknown, endpoint: "top-up" | "withdrawal callback"): "accept" | "reject" {
  const n = parseAmountDocumented(raw);
  if (n === null) return "reject";
  return n <= (endpoint === "top-up" ? MAX_BALANCE - 2000 : 2000) ? "accept" : "reject";
}

async function fundedCard(): Promise<VirtualCard> {
  const card = await w.provision(ledgerUid());
  const r = await w.topup(card, 1, 2000, "ok");
  if (r.status !== 200) throw new Error(`funding top-up failed: ${r.status}`);
  return card;
}

describe(`${SUITE}: amount boundaries`, () => {

  for (const endpoint of ["top-up", "withdrawal callback"] as const) {
    it(
      `${endpoint}: every boundary input is accepted or rejected exactly as pinned (documented rule, except FINDING-5 inputs)`,
      LONG,
      async () => {
        const cases: AmountCase[] = AMOUNT_BOUNDARIES.map((input) => ({ input, documented: classify(input, endpoint) }));
        const divergent: string[] = [];
        const agreed: string[] = [];
        for (const c of cases) {
          const card = await fundedCard();
          const r =
            endpoint === "top-up"
              ? await w.topup(card, 2, c.input, "ok")
              : await w.withdrawCallback(card, 2, typeof c.input === "object" && c.input !== null ? JSON.stringify(c.input) : String(c.input ?? "null"), null);
          const fin = financialSnapshot(await w.exportState(card.uid));
          const ok = r.status >= 200 && r.status < 300;
          const observed: "accept" | "reject" = ok ? "accept" : "reject";
          // An accepted amount must have moved the balance by a positive integer amount.
          if (ok) {
            const delta = Math.abs(fin.balance - 2000);
            expect(delta, `${endpoint} accepted ${JSON.stringify(c.input)} but the balance moved by ${delta}`).toBeGreaterThan(0);
            expect(Number.isInteger(delta), `${endpoint} accepted ${JSON.stringify(c.input)} and the balance moved by non-integer ${delta}`).toBe(true);
          } else {
            expect(fin.balance, `${endpoint} rejected ${JSON.stringify(c.input)} but the balance changed to ${fin.balance}`).toBe(2000);
            expect(fin.transactions.length, `${endpoint} rejected ${JSON.stringify(c.input)} but wrote a transaction row`).toBe(1);
          }
          const line = `${JSON.stringify(c.input)}:${observed}`;
          if (observed === c.documented) agreed.push(line);
          else divergent.push(line);
        }
        // Where the Worker agrees with the documented rule, that agreement is asserted.
        expect(agreed.length).toBeGreaterThan(0);
        // Where it does not, the divergence must be exactly the FINDING-5 set: a
        // non-integer / signed / whitespace / exponent notation accepted by truncation.
        const unexpected = divergent.filter((d) => !F5_DIVERGENT_INPUTS.some((i) => d.startsWith(`${JSON.stringify(i)}:`)));
        expect(unexpected, `amount inputs that diverge from the documented rule without a FINDING-5 entry:\n${unexpected.join("\n")}`).toEqual([]);
        expect(divergent.length, "FINDING-5 is fixed: remove the F5 acknowledgement and the pinned input list").toBe(F5_DIVERGENT_INPUTS.length);
      },
    );
  }

  it(
    "top-up boundary arithmetic: MAX_BALANCE, MAX_BALANCE+1, 2^31, 2^32, 2^53-1, 2^53, MAX_SAFE_INTEGER+1",
    LONG,
    async () => {
      const run = async (amounts: number[]): Promise<{ status: number; balance: number }[]> => {
        const card = await w.provision(ledgerUid());
        const out: { status: number; balance: number }[] = [];
        for (const a of amounts) {
          const r = await w.topup(card, 1, a, "ok");
          out.push({ status: r.status, balance: financialSnapshot(await w.exportState(card.uid)).balance });
        }
        return out;
      };
      // Fill to exactly MAX_BALANCE: the last top-up that would cross it is rejected, state untouched.
      expect(await run([1, MAX_BALANCE - 1])).toEqual([
        { status: 200, balance: 1 },
        { status: 200, balance: MAX_BALANCE },
      ]);
      expect(await run([MAX_BALANCE, MAX_BALANCE + 1, 2 ** 31, 2 ** 32, 2 ** 53 - 1, 2 ** 53, Number.MAX_SAFE_INTEGER + 1])).toEqual([
        { status: 200, balance: MAX_BALANCE },
        { status: 500, balance: MAX_BALANCE },
        { status: 500, balance: MAX_BALANCE },
        { status: 500, balance: MAX_BALANCE },
        { status: 500, balance: MAX_BALANCE },
        { status: 500, balance: MAX_BALANCE },
        { status: 500, balance: MAX_BALANCE },
      ]);
      // From an empty card every out-of-range amount is rejected without a row.
      const over = await run([MAX_BALANCE + 1, 2 ** 31, 2 ** 32, 2 ** 53 - 1, 2 ** 53, Number.MAX_SAFE_INTEGER + 1]);
      expect(over.every((o) => o.status === 500 && o.balance === 0)).toBe(true);
      expect(await run([0, -1, 0.5])).toEqual([
        { status: 400, balance: 0 },
        { status: 400, balance: 0 },
        { status: 400, balance: 0 },
      ]);
    },
  );

  it(
    "spending never makes the balance negative: charge and withdrawal of balance+1 are rejected untouched",
    LONG,
    async () => {
      for (const kind of ["charge", "withdrawal callback"] as const) {
        const card = await fundedCard();
        const r = kind === "charge" ? await w.charge(card, 1, 2001, undefined, "ok") : await w.withdrawCallback(card, 2, "2001", null);
        expect(r.status, kind).toBe(402);
        expect(financialSnapshot(await w.exportState(card.uid)).balance, kind).toBe(2000);
        // Exactly the balance is allowed and leaves zero.
        const exact = kind === "charge" ? await w.charge(card, 1, 2000, undefined, "ok") : await w.withdrawCallback(card, 3, "2000", null);
        expect(exact.status, kind).toBe(200);
        expect(financialSnapshot(await w.exportState(card.uid)).balance, kind).toBe(0);
      }
    },
  );
});

// ---------------------------------------------------------------------------
// Concurrency — not a load test: the Durable Object must behave as a
// serial executor of whatever order it picks.
// ---------------------------------------------------------------------------

type Cop =
  | { kind: "topup"; amount: number }
  | { kind: "charge"; amount: number }
  | { kind: "callback"; counter: number; amount: number }
  | { kind: "void"; txn: number };

function predict(model: ReferenceCardLedger, cardVersion: number, op: Cop) {
  if (op.kind === "topup") return model.topup(op.amount, AUTH_OK, cardVersion);
  if (op.kind === "charge") return model.charge(op.amount, AUTH_OK, cardVersion);
  if (op.kind === "callback") return model.withdrawCallback(cardVersion, op.counter, op.amount, { cmac: true });
  return model.void(op.txn, AUTH_OK, cardVersion);
}

function fire(card: VirtualCard, op: Cop): Promise<WResponse> {
  if (op.kind === "topup") return w.topup(card, 1, op.amount, "ok");
  if (op.kind === "charge") return w.charge(card, 1, op.amount, undefined, "ok");
  if (op.kind === "callback") return w.withdrawCallback(card, op.counter, String(op.amount), null);
  return w.void(card, 1, op.txn, "ok");
}

type JournalTriple = [number, number, boolean];

/** Exact state key: balance + journal in id order (ids encode the execution order). */
function stateKey(balance: number, journal: JournalTriple[]): string {
  return JSON.stringify({ balance, journal });
}

/** Order-insensitive state key: balance + multiset of (amount, voided) entries. */
function multisetKey(balance: number, journal: JournalTriple[]): string {
  return JSON.stringify({ balance, entries: journal.map((t) => `${t[1]}:${t[2]}`).sort() });
}

async function workerJournal(uid: string): Promise<{ balance: number; journal: JournalTriple[] }> {
  const fin = financialSnapshot(await w.exportState(uid));
  return { balance: fin.balance, journal: fin.transactions.map((t) => [t.id, t.amount, t.voided_at !== null]) };
}

/**
 * Ledger identity on the Worker's own journal. A void keeps the charge row
 * (flagged voided_at) and adds a credit row, so the identity sums ALL rows.
 */
function ledgerIdentity(final: { balance: number; journal: JournalTriple[] }): boolean {
  return final.balance === final.journal.reduce((s, t) => s + t[1], 0);
}

/** The model's final state after `ops` in the given order, starting from `from`. */
function replayFrom(from: ReferenceCardLedger, cardVersion: number, ops: Cop[]): { balance: number; journal: JournalTriple[] } {
  const m = new ReferenceCardLedger({ version: 1, ack: CARD_RULE_FINDINGS });
  m.restore(from.snapshot());
  for (const op of ops) predict(m, cardVersion, op);
  return { balance: m.balance, journal: m.entries.map((e) => [e.id, e.amount, e.voided]) };
}

function permutations<T>(items: T[]): T[][] {
  if (items.length <= 1) return [items];
  const out: T[][] = [];
  items.forEach((head, i) => {
    for (const rest of permutations([...items.slice(0, i), ...items.slice(i + 1)])) out.push([head, ...rest]);
  });
  return out;
}

/** Fisher–Yates over a small-integer source (`next` returns any non-negative integer). */
function shuffled<T>(items: T[], next: () => number): T[] {
  const a = [...items];
  for (let i = a.length - 1; i > 0; i--) {
    const j = next() % (i + 1);
    [a[i]!, a[j]!] = [a[j]!, a[i]!];
  }
  return a;
}

describe(`${SUITE}: concurrency on one card (Durable Object = serial executor)`, () => {
  it(
    "10-50 concurrent requests: final state equals SOME serial order of the model, ledger identity intact",
    LONG,
    async () => {
      const seed = SEED;
      const batch = fc.tuple(fc.integer({ min: 10, max: 50 }), fc.integer({ min: 0, max: 2 ** 31 - 1 }));
      try {
        await fc.assert(
          fc.asyncProperty(batch, async ([n, salt]) => {
            const card = await w.provision(ledgerUid());
            expect((await w.topup(card, 1, 5000, "ok")).status).toBe(200);
            const base = new ReferenceCardLedger({ version: 1, ack: CARD_RULE_FINDINGS });
            base.topup(5000, AUTH_OK, 1);

            // Order-independent by construction: top-ups, withdrawals on distinct
            // counters, and duplicate deliveries of one withdrawal.
            const ops: Cop[] = [];
            let rng = salt;
            const next = (): number => {
              rng = (rng * 1103515245 + 12345) % 2147483648;
              return rng;
            };
            for (let i = 0; i < n; i++) {
              const k = next() % 4;
              if (k === 0) ops.push({ kind: "topup", amount: 1 + (next() % 300) });
              else if (k === 1) ops.push({ kind: "callback", counter: 10 + i, amount: 1 + (next() % 20) });
              else if (k === 2) ops.push({ kind: "callback", counter: 3, amount: 25 });
              else ops.push({ kind: "topup", amount: 1000 });
            }
            // Witness of order-independence: 40 random serial orders must all end
            // alike (the entry ORDER may differ; balance and entry multiset may not).
            const sampled = new Set<string>();
            for (let t = 0; t < 40; t++) {
              const s = replayFrom(base, 1, shuffled(ops, next));
              sampled.add(multisetKey(s.balance, s.journal));
            }
            expect(sampled.size, `batch of ${n} is not order-independent: ${[...sampled].join(" / ")}`).toBe(1);
            const expected = [...sampled][0]!;

            const responses = await Promise.all(ops.map((op) => fire(card, op)));
            // Duplicate deliveries of the counter-3 withdrawal: every answer is a
            // settlement or "tap already claimed", never an error.
            responses.forEach((r, i) => expect([200, 409], `request ${i}`).toContain(r.status));
            const settled = responses.filter((r) => r.status === 200).length;
            const duplicates = ops.filter((op) => op.kind === "callback" && op.counter === 3).length;
            expect(settled, `seed=${seed}`).toBe(ops.length - Math.max(0, duplicates - 1));
            const final = await workerJournal(card.uid);
            expect(multisetKey(final.balance, final.journal), `seed=${seed}: final journal ${JSON.stringify(final.journal)}`).toBe(expected);
            // Journal integrity: one row per settled request, ids 1..n in arrival order at the DO.
            expect(final.journal.map((t) => t[0]), `seed=${seed}`).toEqual(final.journal.map((_, i) => i + 1));
            expect(final.journal.length, `seed=${seed}`).toBe(settled + 1);
            expect(ledgerIdentity(final), `seed=${seed}: balance ${final.balance} != journal sum`).toBe(true);
          }),
          { seed, numRuns: LEDGER_ENV.numRuns ?? 6, endOnFailure: true },
        );
      } catch (e) {
        throw withSeed(seed, e);
      }
    },
  );

  it("6 conflicting requests: the outcome is one of the 720 serial orders (exact linearizability check)", LONG, async () => {
    const seed = SEED;
    const opsArb = fc.tuple(
      fc.integer({ min: 50, max: 400 }),
      fc.integer({ min: 50, max: 400 }),
      fc.integer({ min: 50, max: 400 }),
      fc.integer({ min: 0, max: 3 }),
    );
    try {
      await fc.assert(
        fc.asyncProperty(opsArb, async ([a, b, c, dupes]) => {
          const card = await w.provision(ledgerUid());
          expect((await w.topup(card, 1, 500, "ok")).status).toBe(200);
          const base = new ReferenceCardLedger({ version: 1, ack: CARD_RULE_FINDINGS });
          base.topup(500, AUTH_OK, 1);
          // Withdrawals on one counter (first wins), charges that may or may not fit.
          const ops: Cop[] = [
            { kind: "callback", counter: 1, amount: a },
            { kind: "callback", counter: 1, amount: a },
            { kind: "charge", amount: b },
            { kind: "charge", amount: c },
            { kind: "topup", amount: a },
            { kind: "void", txn: dupes },
          ];
          const serial = new Set(
            permutations(ops).map((order) => {
              const s = replayFrom(base, 1, order);
              return stateKey(s.balance, s.journal);
            }),
          );
          expect(serial.size).toBeGreaterThan(0);
          const responses = await Promise.all(ops.map((op) => fire(card, op)));
          // Every request answered with a class the model can produce for it.
          responses.forEach((r) => expect([200, 400, 402, 409, 500]).toContain(r.status));
          const final = await workerJournal(card.uid);
          expect(serial.has(stateKey(final.balance, final.journal)), `final state ${JSON.stringify(final)} is not a serial order of the batch (seed ${seed})`).toBe(true);
          expect(ledgerIdentity(final), `balance ${final.balance} != journal sum (seed ${seed})`).toBe(true);
        }),
        { seed, numRuns: LEDGER_ENV.numRuns ?? 25, endOnFailure: true },
      );
    } catch (e) {
      throw withSeed(seed, e);
    }
  });
});

/** A mixed concurrent batch over several cards; returns the per-card models. */
async function mixedBatch(cards: VirtualCard[], perCard: number, seed: number): Promise<void> {
  const models = cards.map((card) => {
    const m = new ReferenceCardLedger({ version: 1, ack: CARD_RULE_FINDINGS });
    m.topup(10000, AUTH_OK, 1);
    return m;
  });
  for (const card of cards) expect((await w.topup(card, 1, 10000, "ok")).status).toBe(200);

  const reconBefore = reconTotals(await w.reconciliation());
  const work: Promise<WResponse>[] = [];
  let rng = seed;
  const next = (): number => {
    rng = (rng * 1103515245 + 12345) % 2147483648;
    return rng;
  };
  cards.forEach((card, ci) => {
    for (let i = 0; i < perCard; i++) {
      const k = next() % 5;
      if (k <= 1) {
        const amount = 1 + (next() % 50);
        predict(models[ci]!, 1, { kind: "topup", amount });
        work.push(fire(card, { kind: "topup", amount }));
      } else if (k === 2 || k === 3) {
        const amount = 1 + (next() % 40);
        predict(models[ci]!, 1, { kind: "callback", counter: 100 + i, amount });
        work.push(fire(card, { kind: "callback", counter: 100 + i, amount }));
      } else {
        // Duplicate deliveries of one withdrawal settle at most once.
        predict(models[ci]!, 1, { kind: "callback", counter: 7, amount: 25 });
        work.push(fire(card, { kind: "callback", counter: 7, amount: 25 }));
        work.push(fire(card, { kind: "callback", counter: 7, amount: 25 }));
      }
    }
  });
  const responses = await Promise.all(work);
  responses.forEach((r) => expect([200, 409]).toContain(r.status));

  let totalBalance = 0;
  let outstanding = 0;
  for (let i = 0; i < cards.length; i++) {
    const m = models[i]!;
    const fin = await workerJournal(cards[i]!.uid);
    // The DO applies the batch in ITS arrival order, so only an order-insensitive
    // comparison is a valid prediction: same balance, same multiset of entries.
    const expected = multisetKey(m.balance, m.entries.map((e) => [e.id, e.amount, e.voided]));
    expect(multisetKey(fin.balance, fin.journal), `card ${i} journal (worker ${JSON.stringify(fin.journal)} vs model ${JSON.stringify(m.entries)})`).toBe(expected);
    expect(fin.journal.length, `card ${i} journal length`).toBe(m.entries.length);
    expect(fin.journal.map((t) => t[0]), `card ${i} journal ids`).toEqual(fin.journal.map((_, k) => k + 1));
    expect(ledgerIdentity(fin), `card ${i} ledger identity`).toBe(true);
    totalBalance += m.balance;
    outstanding += m.audit.topup.total;
  }
  const delta = auditDelta(reconTotals(await w.reconciliation()), reconBefore);
  const modelAudit = models.reduce(
    (acc, m) => ({
      topup: { count: acc.topup.count + m.audit.topup.count, total: acc.topup.total + m.audit.topup.total },
      pos_charge: { count: acc.pos_charge.count + m.audit.pos_charge.count, total: acc.pos_charge.total + m.audit.pos_charge.total },
      refund: { count: acc.refund.count + m.audit.refund.count, total: acc.refund.total + m.audit.refund.total },
      void: { count: acc.void.count + m.audit.void.count, total: acc.void.total + m.audit.void.total },
    }),
    { topup: { count: 0, total: 0 }, pos_charge: { count: 0, total: 0 }, refund: { count: 0, total: 0 }, void: { count: 0, total: 0 } },
  );
  // FINDING-7: under concurrent delivery the shift summary loses
  // increments (non-atomic KV read-modify-write), so the characterization
  // only bounds the delta from above; the documented rule (exact equality)
  // is asserted under LEDGER_STRICT=1.
  expect(
    reconDeltaPossible(delta, modelAudit, "concurrent", !LEDGER_ENV.strict),
    `INVARIANT reconciliation: venue delta [${auditToString(delta)}] vs model audit [${auditToString(modelAudit)}]` +
      (LEDGER_ENV.strict ? "" : " (not even an under-report of the true totals)"),
  ).toBe(true);
  if (!LEDGER_ENV.strict && JSON.stringify(delta) !== JSON.stringify(modelAudit)) {
    console.warn(`[ledger model] FINDING-7 observed: reconciliation reports ${auditToString(delta)} for ${auditToString(modelAudit)} of audited operations`);
  }
  // Ledger identity over the batch: top-ups minus what the cards withdrew
  // == what the cards hold (worker journals were matched to the models just
  // above, so this holds for the Worker's balances too).
  const withdrawn = models.reduce((s, m) => s + m.withdrawn, 0);
  expect(outstanding - withdrawn).toBe(totalBalance);
}

describe(`${SUITE}: concurrency batch sanity across several cards (not a load test)`, () => {
  for (const [cardsN, perCard, label] of [
    [2, 5, "10 concurrent"],
    [4, 25, "100 concurrent"],
  ] as const) {
    it(
      `${label} mixed operations over ${cardsN} cards reconcile with the model`,
      LONG,
      async () => {
        const started = Date.now();
        const cards: VirtualCard[] = [];
        for (let i = 0; i < cardsN; i++) cards.push(await w.provision(ledgerUid()));
        await mixedBatch(cards, perCard, SEED);
        // stderr: stdout of a passing test is not shown by the reporter.
        console.warn(`[ledger model] batch ${label}: ${Date.now() - started} ms`);
      },
    );
  }

  // Opt-in heavy batch: ~1000 requests in flight, about 20 s on the reference
  // host (it took ~9 minutes through the pool's `exports` path, see
  // fetchThroughWorker in ledgerWorker.ts). LEDGER_STRESS=1 enables it.
  it.skipIf(!LEDGER_ENV.stress)(
    "1000 concurrent mixed operations over 5 cards reconcile with the model (opt-in: LEDGER_STRESS=1 — about 20 seconds)",
    LONG,
    async () => {
      const started = Date.now();
      const cards: VirtualCard[] = [];
      for (let i = 0; i < 5; i++) cards.push(await w.provision(ledgerUid()));
      await mixedBatch(cards, 200, SEED);
      console.warn(`[ledger model] batch 1000 concurrent: ${Date.now() - started} ms`);
    },
  );
});
