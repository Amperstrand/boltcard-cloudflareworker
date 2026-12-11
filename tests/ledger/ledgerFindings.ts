/**
 * Finding reproductions — one test per FINDING
 * (docs/engineering-campaign/evidence/C/FINDING-<n>.md) — and the pins
 * behind NUMERIC-AUDIT.md.
 *
 * Each reproduction drives the real Worker (router → handlers → real
 * SQLite Durable Object → KV) with a scripted, deterministic scenario and
 * asserts:
 *
 *   - default mode: the CURRENT (divergent) behaviour, exactly. When the
 *     Worker is fixed the test FAILS with a message that says which
 *     acknowledgement and reproduction to remove.
 *   - LEDGER_STRICT=1: the DOCUMENTED behaviour. It fails while the
 *     finding is open — that is the committed reproduction:
 *
 *       LEDGER_STRICT=1 bash tests/ledger/run-ledger-model.sh -t FINDING
 *
 *   A CLOSED finding keeps its scenario as a plain regression test that
 *   asserts the documented rule in both modes (FINDING-2, FINDING-3,
 *   FINDING-9).
 *
 * The scenarios are scripted, so no fast-check seed is needed to replay
 * them. The property runs that exposed them are replayed with the seeds
 * recorded in docs/engineering-campaign/evidence/C/README.md.
 */

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { env } from "cloudflare:workers";
import { LedgerWorker, financialSnapshot, ledgerUid, auditDelta, auditToString, quietWorkerLogs, reconTotals, type ExportData, type VirtualCard, type WResponse } from "./ledgerWorker.js";
import { LEDGER_ENV } from "./ledgerEnv.js";
import { ALL_FINDINGS, emptyAudit, reconDeltaPossible, type FindingId } from "./referenceLedger.js";
import { getShiftSummary, updateShiftSummary } from "../../utils/shiftSummary.js";

const LONG = { timeout: 180_000 };
const STRICT = LEDGER_ENV.strict;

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

/** The assertion message of a reproduction: what a failure in this mode means. */
function because(finding: string, documented: string, current: string): string {
  return STRICT
    ? `${finding} — DOCUMENTED rule: ${documented}`
    : `${finding} — the Worker no longer shows the documented divergence "${current}". ` +
        "If it now follows the DOCUMENTED rule, remove the acknowledgement here and in the model, delete the reproduction and close the finding.";
}

/** Assert `observed` against the documented (strict) or the current (default) value. */
function expectFinding(finding: string, documented: string, current: string, documentedValue: unknown, currentValue: unknown, observed: unknown): void {
  expect(observed, because(finding, documented, current)).toEqual(STRICT ? documentedValue : currentValue);
}

async function funded(amount: number): Promise<VirtualCard> {
  const card = await w.provision(ledgerUid());
  const r = await w.topup(card, 1, amount, "ok");
  if (r.status !== 200) throw new Error(`funding top-up failed: ${r.status} ${r.text.slice(0, 200)}`);
  return card;
}

async function stateAfter(card: VirtualCard, status: number): Promise<{ status: number; balance: number; journal: number[] }> {
  const fin = financialSnapshot(await w.exportState(card.uid));
  return { status, balance: fin.balance, journal: fin.transactions.map((t) => t.amount) };
}

describe(
  `ledger model, seed ${LEDGER_ENV.seed ?? "fresh"}${STRICT ? ", LEDGER_STRICT" : ""}: finding reproductions (default = today's behaviour, LEDGER_STRICT=1 = documented behaviour)`,
  () => {
    it(
      "FINDING-1 reproduction: a refund is a cash-out — as implemented it credits the card",
      LONG,
      async () => {
        const card = await funded(1000);
        const r = await w.refund(card, 2, 300, false, "ok");
        expectFinding(
          "FINDING-1",
          "a refund debits the card (handlers/refundHandler.ts handleRefundApply must not credit)",
          "a refund credits the card (handlers/refundHandler.ts:45 `creditCard(env, tap.uidHex, refundAmount, note)`)",
          { status: 200, balance: 700, journal: [1000, -300] },
          { status: 200, balance: 1300, journal: [1000, 300] },
          await stateAfter(card, r.status),
        );
      },
    );

    it(
      "FINDING-2 regression: the LNURL-withdraw path honours the lifecycle state (terminated and wipe-requested cards are refused with 403)",
      LONG,
      async () => {
        const dead = await funded(1000);
        await w.batch(dead.uid, "terminate");
        const deadStep1 = await w.withdrawTap(dead, 3);
        const deadCallback = await w.withdrawCallback(dead, 4, "100", null);
        const deadState = await stateAfter(dead, deadCallback.status);
        const wiping = await funded(1000);
        await w.batch(wiping.uid, "wipe");
        const wipeStep1 = await w.withdrawTap(wiping, 3);
        const wipeCallback = await w.withdrawCallback(wiping, 4, "100", null);
        const wipeState = await stateAfter(wiping, wipeCallback.status);

        expect(
          {
            terminated: { step1: deadStep1.status, callback: deadState.status, balance: deadState.balance },
            wipeRequested: { step1: wipeStep1.status, callback: wipeState.status, balance: wipeState.balance },
          },
          "FINDING-2 — a terminated or wipe-requested card can neither start nor settle a withdrawal (403, balance untouched)",
        ).toEqual({
          terminated: { step1: 403, callback: 403, balance: 1000 },
          wipeRequested: { step1: 403, callback: 403, balance: 1000 },
        });
      },
    );

    it(
      "FINDING-3 regression: a settled withdrawal stays claimed after terminate (handleTerminate preserves taps and replay_state)",
      LONG,
      async () => {
        const card = await funded(1000);
        const recorded = w.tap(card, 7);
        /** The same recorded callback data, delivered again. */
        const replay = (): Promise<WResponse> => w.call(`/boltcards/api/v1/lnurl/cb/${recorded.p}?k1=${recorded.c}&amount=100`);
        const first = await replay();
        const inService = await replay();
        await w.batch(card.uid, "terminate");
        const afterTerminate = await w.exportState(card.uid);
        const fin = await stateAfter(card, (await replay()).status);

        expect(
          {
            first: first.status,
            replayInService: inService.status,
            replayAfterTerminate: fin.status,
            balance: fin.balance,
            tapClaimPreserved: afterTerminate.taps.some((t) => t.counter === 7),
            replayCounterPreserved: Number(afterTerminate.replay_state?.last_counter ?? 0) >= 7,
          },
          "FINDING-3 — terminate must preserve tap claims and replay_state, and the recorded callback must be refused without debiting",
        ).toEqual({
          first: 200,
          replayInService: 409,
          replayAfterTerminate: 403,
          balance: 900,
          tapClaimPreserved: true,
          replayCounterPreserved: true,
        });

        await w.batch(card.uid, "reprovision");
        expect((await replay()).status, "recorded callback after re-provision").toBe(403);
      },
    );

    it(
      "FINDING-5 reproduction: a non-integer amount notation is rejected — as implemented it is truncated to its leading digits",
      LONG,
      async () => {
        const card = await funded(1000);
        const half = await w.topup(card, 2, "5.5", "ok");
        const halfState = await stateAfter(card, half.status);
        const exp = await w.topup(card, 3, "1e3", "ok");
        const expState = await stateAfter(card, exp.status);

        expectFinding(
          "FINDING-5",
          "an amount that is not a positive integer is rejected with 400 and changes nothing",
          'parseInt truncates the notation: "5.5" tops up 5, "1e3" tops up 1 (utils/validation.ts:23 `parseInt(String(raw), 10)`)',
          {
            "5.5": { status: 400, balance: 1000 },
            "1e3": { status: 400, balance: 1000 },
          },
          {
            "5.5": { status: 200, balance: 1005 },
            "1e3": { status: 200, balance: 1006 },
          },
          {
            "5.5": { status: halfState.status, balance: halfState.balance },
            "1e3": { status: expState.status, balance: expState.balance },
          },
        );
      },
    );

    it(
      "FINDING-6 reproduction: only charges are voidable — as implemented the void page lists withdrawals and voiding one credits the card",
      LONG,
      async () => {
        const card = await funded(1000);
        const withdrawal = await w.withdrawCallback(card, 3, "250", null);
        const listing = await w.voidTransactions(card, 4);
        const listed = listing.status === 200
          ? ((await listing.json()) as { transactions: { id: number; amount: number }[] }).transactions.map((t) => ({ id: t.id, amount: t.amount }))
          : `HTTP ${listing.status}`;
        const voided = await w.void(card, 5, 2, "ok");
        const fin = await stateAfter(card, voided.status);

        expectFinding(
          "FINDING-6",
          "the void page lists charges only and a void of a withdrawal is refused (400, balance untouched)",
          "handleVoidTransactions keeps every unvoided debit (`t.amount < 0 && !t.voided_at`) and handleVoid voids any negative row: the withdrawn 250 is credited back",
          { withdrawal: 200, listed: [], voidStatus: 400, balance: 750, journal: [1000, -250] },
          { withdrawal: 200, listed: [{ id: 2, amount: -250 }], voidStatus: 200, balance: 1000, journal: [1000, -250, 250] },
          { withdrawal: withdrawal.status, listed, voidStatus: fin.status, balance: fin.balance, journal: fin.journal },
        );
      },
    );

    it(
      "FINDING-7 reproduction: every audited operation reaches the shift summary, concurrent or not — as implemented concurrent increments overwrite each other",
      LONG,
      async () => {
        // (a) The unit of the defect, against the real function and the real KV
        //     binding: n increments issued together.
        const n = 10;
        const unit = 7;
        const concurrentId = `lane-c-f7-concurrent-${ledgerUid()}`;
        const serialId = `lane-c-f7-serial-${ledgerUid()}`;
        await Promise.all(Array.from({ length: n }, () => updateShiftSummary(env, concurrentId, "topup", unit)));
        for (let i = 0; i < n; i++) await updateShiftSummary(env, serialId, "topup", unit);
        const concurrent = await getShiftSummary(env, concurrentId);
        const serial = await getShiftSummary(env, serialId);
        const counted = { count: concurrent?.topupCount ?? 0, total: concurrent?.topupTotal ?? 0 };
        console.warn(
          `[ledger model] FINDING-7 (a): ${n} concurrent increments of ${unit} counted as ${JSON.stringify(counted)}; ${n} sequential ones as ${JSON.stringify({ count: serial?.topupCount, total: serial?.topupTotal })}`,
        );
        // Control: delivered one after the other, every increment is counted.
        expect({ count: serial?.topupCount, total: serial?.topupTotal }, "control: sequential increments are counted exactly").toEqual({
          count: n,
          total: n * unit,
        });
        if (STRICT) {
          expect(counted, because("FINDING-7", "10 increments are 10 counted top-ups", "concurrent increments are lost")).toEqual({ count: n, total: n * unit });
        } else {
          expect(counted.count, `${because("FINDING-7", "10 increments are 10 counted top-ups", "concurrent increments are lost")} (counted ${counted.count})`).toBeGreaterThanOrEqual(1);
          expect(counted.count, because("FINDING-7", "10 increments are 10 counted top-ups", "concurrent increments are lost")).toBeLessThan(n);
          expect(counted.total, "each surviving increment adds exactly its amount").toBe(counted.count * unit);
        }

        // (b) The same defect through the HTTP pipeline: the reconciliation
        //     dashboard under-reports a concurrent batch. Two cards, five
        //     top-ups each, all in flight together.
        const cards = [await w.provision(ledgerUid()), await w.provision(ledgerUid())];
        for (const card of cards) expect((await w.topup(card, 1, 1000, "ok")).status).toBe(200);
        const before = reconTotals(await w.reconciliation());
        const responses = await Promise.all(
          cards.flatMap((card, ci) => [1, 2, 3, 4, 5].map((i) => w.topup(card, 2 + i, 100 + ci, "ok"))),
        );
        responses.forEach((r) => expect(r.status, "every concurrent top-up is accepted").toBe(200));
        const delta = auditDelta(reconTotals(await w.reconciliation()), before);
        // The per-card ledgers are exact in every mode.
        for (const [ci, card] of cards.entries()) {
          expect(financialSnapshot(await w.exportState(card.uid)).balance, `card ${ci} ledger`).toBe(1000 + 5 * (100 + ci));
        }
        const model = emptyAudit();
        model.topup = { count: 10, total: 1010 };
        // Strict: the documented rule (exact). Default: today's rule — the
        // delta may only UNDER-report (reconDeltaPossible).
        const ok = reconDeltaPossible(delta, model, "concurrent", !STRICT);
        if (!STRICT && JSON.stringify(delta) !== JSON.stringify(model)) {
          console.warn(`[ledger model] FINDING-7 (b): ten concurrent top-ups report as ${auditToString(delta)} in the reconciliation dashboard`);
        }
        expect(
          ok,
          because("FINDING-7", "the reconciliation delta equals the ten accepted top-ups (1010)", "the reconciliation delta under-reports the concurrent top-ups") +
            ` Observed ${auditToString(delta)}.`,
        ).toBe(true);
      },
    );

    it(
      "FINDING-8 reproduction: a state restore keeps the ledger inside its numeric contract — as implemented it imports a float, a text and an above-cap balance",
      LONG,
      async () => {
        /** Fund a card and restore its own export with financial columns rewritten. */
        const restoreWith = async (rewrite: (data: ExportData) => void): Promise<{ card: VirtualCard; status: number }> => {
          const card = await funded(1000);
          const data = JSON.parse(JSON.stringify(await w.exportState(card.uid))) as ExportData;
          rewrite(data);
          return { card, status: (await w.restore(card.uid, data)).status };
        };
        const state = async (card: VirtualCard): Promise<{ balance: unknown; amount: unknown }> => {
          const d = await w.exportState(card.uid);
          return { balance: d.card_state!.balance, amount: d.transactions[0]?.amount };
        };

        // A float balance and amount: float arithmetic from here on.
        const f = await restoreWith((d) => {
          d.card_state!.balance = 1000.5;
          d.transactions[0]!.amount = 1000.5;
        });
        const fBefore = await state(f.card);
        expect((await w.topup(f.card, 2, 10, "ok")).status, "top-up after a float restore").toBe(200);
        const fAfter = await state(f.card);

        // Text in a numeric column: the next arithmetic coerces it to zero.
        const t = await restoreWith((d) => {
          (d.card_state as unknown as Record<string, unknown>).balance = "xyz";
          (d.transactions[0] as unknown as Record<string, unknown>).amount = "abc";
        });
        const tBefore = await state(t.card);
        expect((await w.topup(t.card, 2, 10, "ok")).status, "top-up after a text restore").toBe(200);
        const tAfter = await state(t.card);

        // A balance above 2^53: a charge no longer decreases it.
        const c = await restoreWith((d) => {
          d.card_state!.balance = 1e19;
        });
        const cBefore = await state(c.card);
        const cCharge = await w.charge(c.card, 2, 500, undefined, "ok");
        const cAfter = await state(c.card);

        expectFinding(
          "FINDING-8",
          "a card ledger holds integer minor units within [0, MAX_BALANCE] (utils/constants.ts MAX_BALANCE; the documented amount rule)",
          "POST /operator/cards/:uid/restore binds card_state.balance and transactions.amount verbatim (stateExportHandlers.ts handleImportState: type shape beyond null-ness is unchecked)",
          {
            float: { restore: 400, restored: { balance: 1000, amount: 1000 }, afterTopup10: 1010 },
            text: { restore: 400, restored: { balance: 1000, amount: 1000 }, afterTopup10: 1010 },
            aboveCap: { restore: 400, restored: { balance: 1000, amount: 1000 }, charge500: 200, balanceAfterCharge: 500 },
          },
          {
            float: { restore: 200, restored: { balance: 1000.5, amount: 1000.5 }, afterTopup10: 1010.5 },
            text: { restore: 200, restored: { balance: "xyz", amount: "abc" }, afterTopup10: 10 },
            aboveCap: { restore: 200, restored: { balance: 1e19, amount: 1000 }, charge500: 200, balanceAfterCharge: 1e19 },
          },
          {
            float: { restore: f.status, restored: fBefore, afterTopup10: fAfter.balance },
            text: { restore: t.status, restored: tBefore, afterTopup10: tAfter.balance },
            aboveCap: { restore: c.status, restored: cBefore, charge500: cCharge.status, balanceAfterCharge: cAfter.balance },
          },
        );
      },
    );

    it(
      "FINDING-9 regression: a settled withdrawal stays claimed after the operator activation form (the form changes the card config only)",
      LONG,
      async () => {
        const card = await funded(1000);
        const recorded = w.tap(card, 7);
        /** The same recorded callback data, delivered again. */
        const replay = (): Promise<WResponse> => w.call(`/boltcards/api/v1/lnurl/cb/${recorded.p}?k1=${recorded.c}&amount=100`);
        const first = await replay();
        const inService = await replay();
        // A refused request must not touch the card either.
        const withoutSession = await w.activateForm(card.uid, "noSession");
        const badCsrf = await w.activateForm(card.uid, "badCsrf");
        const form = await w.activateForm(card.uid, "ok");
        const afterForm = await w.exportState(card.uid);
        const fin = await stateAfter(card, (await replay()).status);

        expect(
          {
            first: first.status,
            replayInService: inService.status,
            formWithoutSession: withoutSession.status,
            formWithBadCsrf: badCsrf.status,
            form: form.status,
            replayAfterForm: fin.status,
            balance: fin.balance,
            tapClaimPreserved: afterForm.taps.some((t) => t.counter === 7),
            replayCounterPreserved: Number(afterForm.replay_state?.last_counter ?? 0) >= 7,
          },
          "FINDING-9 — the activation form must not erase tap claims or replay_state, and the recorded callback must be refused without debiting",
        ).toEqual({
          first: 200,
          replayInService: 409,
          formWithoutSession: 302,
          formWithBadCsrf: 403,
          form: 201,
          replayAfterForm: 409,
          balance: 900,
          tapClaimPreserved: true,
          replayCounterPreserved: true,
        });
      },
    );

    it("every finding has a reproduction above", () => {
      const reproduced: FindingId[] = ["F1", "F2", "F3", "F5", "F6", "F7", "F8", "F9"];
      expect([...ALL_FINDINGS].sort()).toEqual(reproduced.sort());
    });
  },
);

// ---------------------------------------------------------------------------
// Numeric audit pins — the facts stated in
// docs/engineering-campaign/evidence/C/NUMERIC-AUDIT.md. Not findings:
// each pins a behaviour the audit describes, so the document cannot
// silently drift away from the code.
// ---------------------------------------------------------------------------

describe("ledger model: numeric audit pins (NUMERIC-AUDIT.md)", () => {
  let tapCounter = 50;

  /** One withdrawal callback on a fresh tap counter, with a raw query string. */
  async function callback(card: VirtualCard, query: string): Promise<{ status: number; balance: number; journal: number[]; tap: { status: unknown; amount_msat: unknown } }> {
    const t = w.tap(card, tapCounter++);
    const r = await w.call(`/boltcards/api/v1/lnurl/cb/${t.p}?k1=${t.c}${query}`);
    const d = await w.exportState(card.uid);
    const tap = d.taps[d.taps.length - 1];
    return { status: r.status, balance: d.card_state!.balance as number, journal: d.transactions.map((x) => x.amount), tap: { status: tap?.status, amount_msat: tap?.amount_msat } };
  }

  it("a callback without `amount` debits exactly the invoice amount (bolt11 fallback)", LONG, async () => {
    const card = await funded(100000);
    let expected = 100000;
    for (const msat of [1, 5, 250, 1000]) {
      const r = await callback(card, `&pr=${await w.fakeInvoice(msat)}`);
      expected -= msat;
      expect([r.status, r.balance], `fake invoice of ${msat} msat`).toEqual([200, expected]);
    }
    // Divisor units convert exactly: 1 nBTC = 100 msat, 2530 pBTC = 253 msat.
    expected -= 100;
    expect((await callback(card, "&pr=lnbc1n1psynthetic")).balance).toBe(expected);
    expected -= 253;
    expect((await callback(card, "&pr=lnbc2530p1psynthetic")).balance).toBe(expected);
  });

  it("a sub-millisecond invoice amount is rounded to whole millisatoshis", LONG, async () => {
    const card = await funded(1000);
    // 3 pBTC = 0.3 msat rounds to 0, and zero is not an amount.
    const third = await callback(card, "&pr=lnbc3p1psynthetic");
    expect(third.status).toBe(500);
    expect([third.balance, third.journal]).toEqual([1000, [1000]]);
    // 5 pBTC and 7 pBTC round up to 1 msat: the card pays the rounded amount.
    expect((await callback(card, "&pr=lnbc5p1psynthetic")).balance).toBe(999);
    expect((await callback(card, "&pr=lnbc7p1psynthetic")).balance).toBe(998);
  });

  it("an amount beyond the safe-integer range never reaches a ledger row: it is stored on the tap row and the debit is refused", LONG, async () => {
    const cases: [string, number][] = [
      ["9007199254740993", 9007199254740992],
      ["12345678901234567890", 12345678901234567000],
      ["99999999999999999999", 100000000000000000000],
    ];
    for (const [amount, stored] of cases) {
      const card = await funded(1000);
      const r = await callback(card, `&amount=${amount}`);
      expect(r.status, amount).toBe(402);
      expect([r.balance, r.journal], amount).toEqual([1000, [1000]]);
      // The bind in handleRecordTap accepts the unrounded parse; only the
      // balance comparison keeps it out of `transactions.amount`.
      expect(r.tap, amount).toEqual({ status: "failed", amount_msat: stored });
    }
  });

  it("an invoice without a usable amount is refused without touching the ledger — today answered with HTTP 500", LONG, async () => {
    const card = await funded(1000);
    for (const pr of ["lnbc1syntheticinvoice", "lnbcx1psynthetic", "lnbc5q1psynthetic", "garbage", "lntb1500n1psynthetic"]) {
      const r = await callback(card, `&pr=${pr}`);
      // Observation (NUMERIC-AUDIT.md): a client-input problem answered as a
      // server error, and the tap is consumed by it (first callback wins).
      expect([r.status, r.balance, r.journal, r.tap.status], pr).toEqual([500, 1000, [1000], "failed"]);
    }
  });

  it("an explicit `amount` wins over the invoice amount: the two are not cross-checked", LONG, async () => {
    const card = await funded(100000);
    // Observation (NUMERIC-AUDIT.md): the debit follows `amount`, whatever the invoice says.
    expect(100000 - (await callback(card, `&pr=${await w.fakeInvoice(250)}&amount=1`)).balance).toBe(1);
    expect(100000 - 1 - (await callback(card, `&pr=${await w.fakeInvoice(1)}&amount=90000`)).balance).toBe(90000);
  });
});
