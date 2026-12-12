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
import { ALL_FINDINGS, AUTH_OK, ReferenceCardLedger, emptyAudit, type Expect, type FindingId } from "./referenceLedger.js";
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
      "FINDING-5 regression: a non-integer amount notation is rejected with 400 and changes nothing",
      LONG,
      async () => {
        const card = await funded(1000);
        const half = await w.topup(card, 2, "5.5", "ok");
        const halfState = await stateAfter(card, half.status);
        const exp = await w.topup(card, 3, "1e3", "ok");
        const expState = await stateAfter(card, exp.status);

        expect(
          {
            "5.5": { status: halfState.status, balance: halfState.balance },
            "1e3": { status: expState.status, balance: expState.balance },
          },
          "FINDING-5 — an amount that is not a positive integer is rejected with 400 and changes nothing",
        ).toEqual({
          "5.5": { status: 400, balance: 1000 },
          "1e3": { status: 400, balance: 1000 },
        });
      },
    );

    it(
      "FINDING-6 regression: only POS charges are listed on the void page and voidable; voiding a withdrawal is refused with 400",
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

        expect(
          { withdrawal: withdrawal.status, listed, voidStatus: fin.status, balance: fin.balance, journal: fin.journal },
          "FINDING-6 — the void page lists charges only and a void of a withdrawal is refused (400, balance untouched)",
        ).toEqual({
          withdrawal: 200,
          listed: [],
          voidStatus: 400,
          balance: 750,
          journal: [1000, -250],
        });
      },
    );

    it(
      "FINDING-7 regression: every audited operation reaches the shift summary without lost updates under concurrency",
      LONG,
      async () => {
        // (a) Direct function test against the real KV binding: n concurrent
        //     increments must match n sequential increments exactly.
        const n = 10;
        const unit = 7;
        const concurrentId = `lane-c-f7-concurrent-${ledgerUid()}`;
        const serialId = `lane-c-f7-serial-${ledgerUid()}`;
        await Promise.all(Array.from({ length: n }, () => updateShiftSummary(env, concurrentId, "topup", unit)));
        for (let i = 0; i < n; i++) await updateShiftSummary(env, serialId, "topup", unit);
        const concurrent = await getShiftSummary(env, concurrentId);
        const serial = await getShiftSummary(env, serialId);
        const counted = { count: concurrent?.topupCount ?? 0, total: concurrent?.topupTotal ?? 0 };
        expect({ count: serial?.topupCount, total: serial?.topupTotal }, "control: sequential increments are counted exactly").toEqual({
          count: n,
          total: n * unit,
        });
        expect(counted, "FINDING-7 — 10 concurrent increments must equal 10 counted top-ups").toEqual({
          count: n,
          total: n * unit,
        });

        // (b) The same invariant through the HTTP pipeline: two cards, five
        //     top-ups each, all in flight together.
        const cards = [await w.provision(ledgerUid()), await w.provision(ledgerUid())];
        for (const card of cards) expect((await w.topup(card, 1, 1000, "ok")).status).toBe(200);
        const before = reconTotals(await w.reconciliation());
        const responses = await Promise.all(
          cards.flatMap((card, ci) => [1, 2, 3, 4, 5].map((i) => w.topup(card, 2 + i, 100 + ci, "ok"))),
        );
        responses.forEach((r) => expect(r.status, "every concurrent top-up is accepted").toBe(200));
        const delta = auditDelta(reconTotals(await w.reconciliation()), before);
        for (const [ci, card] of cards.entries()) {
          expect(financialSnapshot(await w.exportState(card.uid)).balance, `card ${ci} ledger`).toBe(1000 + 5 * (100 + ci));
        }
        const model = emptyAudit();
        model.topup = { count: 10, total: 1005 };
        expect(
          delta,
          `FINDING-7 — reconciliation delta must equal the ten accepted top-ups (5×100 + 5×101 = 1005); observed ${auditToString(delta)}`,
        ).toEqual(model);
      },
    );

    it(
      "FINDING-8 regression: a state restore rejects floats, text and above-cap balances with 400 and leaves the card untouched",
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

        const f = await restoreWith((d) => {
          d.card_state!.balance = 1000.5;
          d.transactions[0]!.amount = 1000.5;
        });
        const fBefore = await state(f.card);
        expect((await w.topup(f.card, 2, 10, "ok")).status, "top-up after refused float restore").toBe(200);
        const fAfter = await state(f.card);

        const t = await restoreWith((d) => {
          (d.card_state as unknown as Record<string, unknown>).balance = "xyz";
          (d.transactions[0] as unknown as Record<string, unknown>).amount = "abc";
        });
        const tBefore = await state(t.card);
        expect((await w.topup(t.card, 2, 10, "ok")).status, "top-up after refused text restore").toBe(200);
        const tAfter = await state(t.card);

        const c = await restoreWith((d) => {
          d.card_state!.balance = 1e19;
        });
        const cBefore = await state(c.card);
        const cCharge = await w.charge(c.card, 2, 500, undefined, "ok");
        const cAfter = await state(c.card);

        expect(
          {
            float: { restore: f.status, restored: fBefore, afterTopup10: fAfter.balance },
            text: { restore: t.status, restored: tBefore, afterTopup10: tAfter.balance },
            aboveCap: { restore: c.status, restored: cBefore, charge500: cCharge.status, balanceAfterCharge: cAfter.balance },
          },
          "FINDING-8 — a card ledger holds integer minor units within [0, MAX_BALANCE]; invalid restores return 400 and leave state untouched",
        ).toEqual({
          float: { restore: 400, restored: { balance: 1000, amount: 1000 }, afterTopup10: 1010 },
          text: { restore: 400, restored: { balance: 1000, amount: 1000 }, afterTopup10: 1010 },
          aboveCap: { restore: 400, restored: { balance: 1000, amount: 1000 }, charge500: 200, balanceAfterCharge: 500 },
        });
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

  it("an amount beyond the safe-integer range is rejected with 400 before claiming a tap or touching the ledger", LONG, async () => {
    const cases: string[] = [
      "9007199254740992",
      "9007199254740993",
      "12345678901234567890",
      "99999999999999999999",
    ];
    for (const amount of cases) {
      const card = await funded(1000);
      const r = await callback(card, `&amount=${amount}`);
      expect(r.status, amount).toBe(400);
      expect([r.balance, r.journal], amount).toEqual([1000, [1000]]);
      expect(r.tap, amount).toEqual({ status: "read", amount_msat: null });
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


// ---------------------------------------------------------------------------
// The reference model mirrors the Durable Object's claim rule (unit C3h;
// CLAIMS-LIFECYCLE.md, "C3e design"). Scripted like the reproductions
// above: every request is predicted with the model BEFORE it is sent, and
// the Worker must answer what the model said.
//
// The model's former rule disagreed with the Durable Object on three
// sequences, each red before the model was changed:
//   (A) the claim is filed under the key version that made it, so the same
//       counter under new keys is another claim (the model keyed by counter);
//   (B) nothing is forgotten: a claim made with the newest keys before the
//       first activation survives it (residual 8) — the model cleared it;
//   (C) a state restore forgets no claim — the model replaced them.
// (D) compares the model's claim and mark stores with the Durable Object's
// own routes.
// ---------------------------------------------------------------------------

describe("ledger model: claims and counter marks carry their key version (C3h)", () => {
  const ACCEPTED: Expect = { accept: true };
  const ALREADY_CLAIMED: Expect = { accept: false, status: 409, why: "tap already claimed" };
  const cardReplay = (env as unknown as Env).CARD_REPLAY;

  /** The HTTP status a prediction asks of the Worker. */
  const statusOf = (predicted: Expect): number => (predicted.accept ? 200 : Number(predicted.status));

  /** Sends the request and requires the Worker to answer `expected` — and the model to have predicted it. */
  async function agree(message: string, expected: Expect, predicted: Expect, send: () => Promise<WResponse>): Promise<WResponse> {
    const resp = await send();
    expect({ worker: resp.status, model: predicted }, message).toEqual({ worker: statusOf(expected), model: expected });
    return resp;
  }

  async function balanceOf(uid: string): Promise<number> {
    return financialSnapshot(await w.exportState(uid)).balance;
  }

  /** A JSON POST straight to the card's Durable Object. */
  async function doJson(uid: string, path: string, body: Record<string, unknown>): Promise<Record<string, unknown>> {
    const stub = cardReplay.get(cardReplay.idFromName(uid.toLowerCase()));
    const res = await stub.fetch(
      new Request(`https://card-replay.internal${path}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      }),
    );
    return (await res.json()) as Record<string, unknown>;
  }

  /** A funded, active version-1 card. The funding top-up is its first tap, at counter 1. */
  async function activeVersion1Card(m: ReferenceCardLedger): Promise<VirtualCard> {
    const card = await funded(1000);
    m.topup(1000, AUTH_OK, 1, 1);
    return card;
  }

  /** The card is terminated and issued version-2 keys, which its holder has. */
  async function reprogram(uid: string, m: ReferenceCardLedger): Promise<VirtualCard> {
    await agree("terminate", ACCEPTED, m.operatorTerminate(), () => w.batch(uid, "terminate"));
    await agree("reprovision", ACCEPTED, m.reprovision(), () => w.batch(uid, "reprovision"));
    return { ...w.keysFor(uid, 2), version: 2 };
  }

  /** A withdrawal of 100 on a tap counter, as a wallet sends the callback. */
  const withdraw = (card: VirtualCard, counter: number) => (): Promise<WResponse> => w.withdrawCallback(card, counter, "100", null);

  it("(A) a claim is filed under the key version that made it: the same counter under new keys settles", LONG, async () => {
    const m = new ReferenceCardLedger({ version: 1 });
    const card = await activeVersion1Card(m);

    // A withdrawal of 100 settles under the version-1 keys at counter 5.
    await agree("the withdrawal under the version-1 keys", ACCEPTED, m.withdrawCallback(1, 5, "100", AUTH_OK), withdraw(card, 5));
    expect(await balanceOf(card.uid)).toBe(900);

    const v2 = await reprogram(card.uid, m);

    // The same counter, signed with the version-2 keys: another claim.
    await agree(
      "a claim is filed under the key version that made it — the version-1 claim at counter 5 does not refuse the version-2 tap",
      ACCEPTED,
      m.withdrawCallback(2, 5, "100", AUTH_OK),
      withdraw(v2, 5),
    );
    expect(await balanceOf(card.uid)).toBe(800);
  });

  it("(B) nothing is forgotten: a claim made with the newest keys before the first activation survives it, and its replay is refused", LONG, async () => {
    const m = new ReferenceCardLedger({ version: 1 });
    const card = await activeVersion1Card(m);
    const v2 = await reprogram(card.uid, m);

    // A withdrawal of 100 settles with the version-2 keys, before any activation.
    await agree("the withdrawal before the activation", ACCEPTED, m.withdrawCallback(2, 5, "100", AUTH_OK), withdraw(v2, 5));
    expect(await balanceOf(v2.uid)).toBe(900);

    // Step 1 with the version-2 keys: the activation that proves them.
    await agree("step 1, the proving activation", ACCEPTED, m.withdrawTap(2, AUTH_OK, 6), () => w.withdrawTap(v2, 6));

    // The recorded callback is delivered again.
    await agree(
      "no activation forgets a claim — the model must refuse the replay as the Durable Object does",
      ALREADY_CLAIMED,
      m.withdrawCallback(2, 5, "100", AUTH_OK),
      withdraw(v2, 5),
    );
    expect(await balanceOf(v2.uid)).toBe(900);
  });

  it("(C) a state restore forgets no claim: the replay of a tap that settled after the export stays refused", LONG, async () => {
    const m = new ReferenceCardLedger({ version: 1 });
    const card = await activeVersion1Card(m);

    const exported = JSON.parse(JSON.stringify(await w.exportState(card.uid))) as ExportData;
    const modelExport = m.snapshot();

    // A withdrawal of 100 settles at counter 5 — after that export.
    await agree("the withdrawal after the export", ACCEPTED, m.withdrawCallback(1, 5, "100", AUTH_OK), withdraw(card, 5));

    // The card is restored from the older export: the journal goes back, the claims do not.
    m.restore(modelExport);
    const restored = await w.restore(card.uid, exported);
    expect(restored.status, "restore answers 200").toBe(200);
    expect(await balanceOf(card.uid)).toBe(1000);

    await agree("a restore forgets no claim", ALREADY_CLAIMED, m.withdrawCallback(1, 5, "100", AUTH_OK), withdraw(card, 5));
    expect(await balanceOf(card.uid)).toBe(1000);
  });

  it("(D) the model's claim and mark stores equal the Durable Object's", LONG, async () => {
    const m = new ReferenceCardLedger({ version: 1 });
    const card = await activeVersion1Card(m);
    const uid = card.uid;

    // Version-1 keys: a withdrawal at counter 5, step 1 at 7, a withdrawal on that tap.
    await agree("withdrawal at 5", ACCEPTED, m.withdrawCallback(1, 5, "100", AUTH_OK), withdraw(card, 5));
    await agree("step 1 at 7", ACCEPTED, m.withdrawTap(1, AUTH_OK, 7), () => w.withdrawTap(card, 7));
    await agree("withdrawal at 7", ACCEPTED, m.withdrawCallback(1, 7, "100", AUTH_OK), withdraw(card, 7));

    // Version-2 keys: a counter mark of their own, starting at 3. Counter 5
    // is free under this version.
    const v2 = await reprogram(uid, m);
    await agree("step 1 with the version-2 keys at 3", ACCEPTED, m.withdrawTap(2, AUTH_OK, 3), () => w.withdrawTap(v2, 3));
    await agree("withdrawal at 3 under the version-2 keys", ACCEPTED, m.withdrawCallback(2, 3, "100", AUTH_OK), withdraw(v2, 3));
    await agree("withdrawal at 5 under the version-2 keys", ACCEPTED, m.withdrawCallback(2, 5, "100", AUTH_OK), withdraw(v2, 5));
    await agree("the replay under the version-2 keys", ALREADY_CLAIMED, m.withdrawCallback(2, 5, "100", AUTH_OK), withdraw(v2, 5));

    // A probe the `taps` fallback cannot mask (review of C3h, M1): the claim of
    // the earlier key version on counter 5 survives the proving activation that
    // came after it, although the `taps` row of counter 5 now belongs to
    // version 2. An activation that deleted only `tap_claims` answers
    // claimed: true here.
    const oldVersionClaim = await doJson(uid, "/claim-tap", { counter: 5, keyVersion: 1 });
    expect([m.claimTap(5, 1).ok, oldVersionClaim.claimed], "a claim of an earlier key version survives a proving activation").toEqual([false, false]);

    // What the model holds after these requests.
    const stores = m.claimStores();
    expect(stores).toEqual({ filed: ["1:5", "1:7", "2:3", "2:5"], restored: [], marks: [[1, 7], [2, 5]], globalMark: 7 });

    // Counter marks: /check-readonly for one key version, and without a
    // version for the global mark. It writes nothing, so the model is asked read-only.
    for (const keyVersion of [1, 2, undefined]) {
      for (let counter = 0; counter <= 8; counter++) {
        const accepted = m.checkCounter(counter, keyVersion, true).accepted;
        const probed = await doJson(uid, "/check-readonly", keyVersion === undefined ? { counterValue: counter } : { counterValue: counter, keyVersion });
        expect(probed.accepted, `counter mark: version ${String(keyVersion)}, counter ${counter}`).toBe(accepted);
      }
    }

    // A restore writes the `taps` rows back WITHOUT a version. Counter 3 is
    // claimed under version 2 only; afterwards it is claimed under version 1 too.
    expect(m.isClaimed(3, 1), "counter 3 is not claimed under version 1 before the restore").toBe(false);
    const exported = JSON.parse(JSON.stringify(await w.exportState(uid))) as ExportData;
    m.restore(m.snapshot());
    expect((await w.restore(uid, exported)).status, "restore answers 200").toBe(200);
    expect(m.claimStores().restored, "the restored rows claim their counters").toEqual([3, 5, 7]);
    const widened = await doJson(uid, "/claim-tap", { counter: 3, keyVersion: 1 });
    expect([m.claimTap(3, 1).ok, widened.claimed], "a restored `taps` row claims under every key version").toEqual([false, false]);

    // Claims: /claim-tap on every (version, counter) pair, each mirrored in
    // the model first. A claimed counter is refused and writes nothing; any
    // other one is claimed — on both sides.
    for (const keyVersion of [1, 2]) {
      for (let counter = 0; counter <= 8; counter++) {
        const claimed = m.claimTap(counter, keyVersion).ok;
        const probed = await doJson(uid, "/claim-tap", { counter, keyVersion });
        expect(probed.claimed, `claim: version ${keyVersion}, counter ${counter}`).toBe(claimed);
      }
    }

    // The claim gate comes first: /record-tap refuses a counter that is
    // claimed under the version even when it would advance that version's
    // mark (8 > 5) — the C2d review's M1.
    const gated = await doJson(uid, "/record-tap", { counterValue: 8, keyVersion: 2 });
    expect([m.recordTap(8, 2), gated], "the claim gate comes before the counter mark").toEqual([
      { ok: false, reason: "tap already claimed" },
      { accepted: false, reason: "Tap already claimed", lastCounter: 5 },
    ]);

    // And below the mark the reason tells which gate ran first (review of
    // C3h, L3): counter 3 is claimed under version 2 and under its mark of 5;
    // the answer is the claim's, not the mark's.
    const gatedBelowMark = await doJson(uid, "/record-tap", { counterValue: 3, keyVersion: 2 });
    expect([m.recordTap(3, 2), gatedBelowMark], "the claim gate comes before the counter mark, below the mark too").toEqual([
      { ok: false, reason: "tap already claimed" },
      { accepted: false, reason: "Tap already claimed", lastCounter: 5 },
    ]);

    // Without a key version a request gets no fresh view: the global mark,
    // then a claim under any version; the claim is filed under the card's
    // current version (2).
    const unversioned = await doJson(uid, "/record-tap", { counterValue: 20 });
    expect([m.recordTap(20), unversioned.accepted], "an unversioned /record-tap above the global mark").toEqual([{ ok: true }, true]);
    const underCurrent = await doJson(uid, "/claim-tap", { counter: 20, keyVersion: 2 });
    const underOther = await doJson(uid, "/claim-tap", { counter: 20, keyVersion: 1 });
    expect([m.claimTap(20, 2).ok, underCurrent.claimed, m.claimTap(20, 1).ok, underOther.claimed], "an unversioned claim is filed under the card's current version").toEqual([
      false,
      false,
      true,
      true,
    ]);
  });
});
