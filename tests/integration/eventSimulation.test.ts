// Unit C4: multi-operator venue event simulation with an independent reconciliation.
//
// Runs a seeded event through the real Worker HTTP pipeline (router, handlers,
// SQLite Durable Objects, KV shift summaries) with zero network egress: several
// operator stations, an opening top-up round, rush waves of charges with menu
// lines, client retries the ledger must absorb, refusals (insufficient balance,
// a second void of one charge, anything asked of a terminated card), a shift
// change, cardholder LNURL withdrawals and a closing batch termination. Every
// card carries a UID of the reserved 04C0.. namespace (D-007).
//
// The oracle is kept by this file alone: it never reads a Worker answer to
// decide what the Worker should have done. Three views are reconciled at every
// checkpoint: each card's Durable Object (balance, transaction sum, state),
// each shift's summary row, and the venue totals of /operator/reconciliation/data.
//
// A retry the ledger absorbs (the same idempotency key sent again) is NOT counted
// again by the shift summary: the record is written under a key derived from the
// operation, so the dashboard's outstanding balance tracks the card ledgers. The
// audit log stays at-least-once on purpose (the retry is an event worth keeping,
// marked idempotentReplay). One behaviour is still pinned, not approved: a refund
// credits the card while the dashboard subtracts it (FINDING-1); the reconciler
// names it in the message it prints when that changes.
//
// Profiles (binding EVENT_SIM_PROFILE, default smoke; EVENT_SIM_SEED overrides
// the seed). The Workers runtime does not see the host's environment: the
// integration config passes both as bindings.
//   smoke  (the gate)   12 cards, 3 stations
//   medium              40 cards, 4 stations
//   stress             100 cards, 6 stations

import { describe, it, expect } from "vitest";
import { env, exports } from "cloudflare:workers";
import { virtualTap } from "../testHelpers.js";

const PULL_PAYMENT_ID = "fUDXsnySxvb5LYZ1bSLiWzLjVuT";
const OPERATOR_PIN = "1234";
const WITHDRAW_AMOUNT = 200;
const MENU = [
  { name: "Coffee", price: 250 },
  { name: "Beer", price: 450 },
  { name: "Burger", price: 900 },
  { name: "Water", price: 150 },
] as const;

type ProfileName = "smoke" | "medium" | "stress";

interface Profile {
  cards: number;
  stations: number;
  rushWaves: number;
  chargesPerWave: number;
  voids: number;
  withdrawals: number;
  terminations: number;
}

const PROFILES: Record<ProfileName, Profile> = {
  smoke: { cards: 12, stations: 3, rushWaves: 3, chargesPerWave: 12, voids: 6, withdrawals: 6, terminations: 3 },
  medium: { cards: 40, stations: 4, rushWaves: 6, chargesPerWave: 32, voids: 18, withdrawals: 16, terminations: 8 },
  stress: { cards: 100, stations: 6, rushWaves: 10, chargesPerWave: 60, voids: 40, withdrawals: 35, terminations: 15 },
};

const DEFAULT_SEED = 20261213;

interface SimKnobs {
  EVENT_SIM_PROFILE?: string;
  EVENT_SIM_SEED?: string;
}

function resolveProfile(): { name: ProfileName; profile: Profile } {
  const raw = ((env as unknown as SimKnobs).EVENT_SIM_PROFILE ?? "smoke").toLowerCase();
  if (raw === "smoke" || raw === "medium" || raw === "stress") return { name: raw, profile: PROFILES[raw] };
  throw new Error(`EVENT_SIM_PROFILE="${raw}" is not one of smoke, medium, stress`);
}

function resolveSeed(): number {
  const raw = (env as unknown as SimKnobs).EVENT_SIM_SEED;
  if (!raw) return DEFAULT_SEED;
  if (!/^[1-9]\d{0,9}$/.test(raw)) throw new Error(`EVENT_SIM_SEED="${raw}" is not a positive integer`);
  return Number(raw);
}

/** mulberry32: a small deterministic generator, so a seed replays the same event. */
function createRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function randInt(rng: () => number, min: number, max: number): number {
  return min + Math.floor(rng() * (max - min + 1));
}

const COUNTERS = [
  "topupCount",
  "topupTotal",
  "chargeCount",
  "chargeTotal",
  "refundCount",
  "refundTotal",
  "voidCount",
  "voidTotal",
] as const;
type Counter = (typeof COUNTERS)[number];
type Totals = Record<Counter, number>;

function zeroTotals(): Totals {
  return { topupCount: 0, topupTotal: 0, chargeCount: 0, chargeTotal: 0, refundCount: 0, refundTotal: 0, voidCount: 0, voidTotal: 0 };
}

function sumTotals(parts: Totals[]): Totals {
  const sum = zeroTotals();
  for (const part of parts) {
    for (const counter of COUNTERS) sum[counter] += part[counter];
  }
  return sum;
}

interface ShiftSummaryRow extends Totals {
  shiftId: string;
}

interface ReconData {
  summaries: ShiftSummaryRow[];
  venueTotals: Totals & { outstandingBalance: number; netCashIn: number };
  truncated: boolean;
}

interface CardSnapshot {
  uid: string;
  doBalance: number;
  doTxnSum: number;
  doState: string;
}

interface SimCard {
  uid: string;
  k1: string;
  k2: string;
  counter: number;
  terminated: boolean;
  balance: number;
  charges: { txnId: number; amount: number; voided: boolean }[];
}

/** What the event did, decided before each request is sent. */
interface EventOracle {
  /** Per shift: every operation the ledger applied. An absorbed retry moves nothing and is not counted. */
  shifts: Map<string, Totals>;
  /** The absorbed retries: money that moved once. The dashboard must not count it a second time. */
  retries: Totals;
  lnurlWithdrawCount: number;
  lnurlWithdrawTotal: number;
  insufficientRefusals: number;
  terminatedRefusals: number;
  duplicateVoidRefusals: number;
}

function emptyOracle(): EventOracle {
  return {
    shifts: new Map(),
    retries: zeroTotals(),
    lnurlWithdrawCount: 0,
    lnurlWithdrawTotal: 0,
    insufficientRefusals: 0,
    terminatedRefusals: 0,
    duplicateVoidRefusals: 0,
  };
}

interface ReconciliationReport {
  discrepancies: string[];
  /** What the shift summaries and venue totals should say: the applied operations. */
  reported: Totals;
  totalCardBalance: number;
  /** venue outstanding balance minus what the card ledgers and the withdrawals account for. */
  dashboardOvercountVsLedger: number;
}

function reconcileVenue(
  cards: SimCard[],
  snapshots: CardSnapshot[],
  recon: ReconData,
  baseline: ReconData,
  oracle: EventOracle,
): ReconciliationReport {
  const discrepancies: string[] = [];
  if (recon.truncated) discrepancies.push("the reconciliation listing reported truncated=true");

  const snapshotOf = new Map(snapshots.map((snap) => [snap.uid, snap]));
  let totalCardBalance = 0;
  for (const card of cards) {
    const snap = snapshotOf.get(card.uid);
    if (!snap) {
      discrepancies.push(`card ${card.uid}: no Durable Object snapshot`);
      continue;
    }
    totalCardBalance += snap.doBalance;
    if (snap.doBalance !== card.balance) {
      discrepancies.push(`card ${card.uid}: Durable Object balance ${snap.doBalance} != oracle ${card.balance}`);
    }
    if (snap.doTxnSum !== snap.doBalance) {
      discrepancies.push(`card ${card.uid}: transactions sum to ${snap.doTxnSum} but the balance is ${snap.doBalance}`);
    }
    if (card.terminated && snap.doState !== "terminated") {
      discrepancies.push(`card ${card.uid}: state ${snap.doState}, expected terminated`);
    }
  }

  const reported = sumTotals([...oracle.shifts.values()]);
  const rowOf = new Map(recon.summaries.map((row) => [row.shiftId, row]));
  for (const [shiftId, expected] of oracle.shifts) {
    if (COUNTERS.every((counter) => expected[counter] === 0)) continue;
    const row = rowOf.get(shiftId);
    if (!row) {
      discrepancies.push(`shift ${shiftId}: no row in /operator/reconciliation/data`);
      continue;
    }
    for (const counter of COUNTERS) {
      if (row[counter] !== expected[counter]) {
        discrepancies.push(`shift ${shiftId} ${counter}: ${row[counter]} != oracle ${expected[counter]}`);
      }
    }
  }

  for (const counter of COUNTERS) {
    const delta = recon.venueTotals[counter] - baseline.venueTotals[counter];
    if (delta !== reported[counter]) {
      discrepancies.push(`venueTotals.${counter} delta ${delta} != oracle ${reported[counter]}`);
    }
  }

  const deltaNetCashIn = recon.venueTotals.netCashIn - baseline.venueTotals.netCashIn;
  if (deltaNetCashIn !== reported.topupTotal - reported.refundTotal) {
    discrepancies.push(`venueTotals.netCashIn delta ${deltaNetCashIn} != oracle ${reported.topupTotal - reported.refundTotal}`);
  }

  const absorbedRetries = oracle.retries.topupTotal - oracle.retries.chargeTotal;
  // A refund credits the card (its balance grows) while the dashboard treats it
  // as money out: outstanding balance = top-ups - charges - refunds + voids. The
  // two views therefore differ by exactly twice the refunds (FINDING-1). An
  // absorbed retry is counted once: if the dashboard exceeds this by the absorbed
  // retries, the exactly-once shift record regressed.
  const expectedOutstanding = totalCardBalance + oracle.lnurlWithdrawTotal - 2 * reported.refundTotal;
  const deltaOutstanding = recon.venueTotals.outstandingBalance - baseline.venueTotals.outstandingBalance;
  if (deltaOutstanding !== expectedOutstanding) {
    const countedAgain = deltaOutstanding - expectedOutstanding === absorbedRetries && absorbedRetries > 0;
    discrepancies.push(
      `venueTotals.outstandingBalance delta ${deltaOutstanding} != card balances ${totalCardBalance} + LNURL withdrawals ` +
        `${oracle.lnurlWithdrawTotal} - 2 x refunds ${reported.refundTotal}` +
        (countedAgain
          ? ` (= exactly the ${absorbedRetries} of absorbed retries: the shift summary counted a retry again)`
          : " (a refund leaves the card and the dashboard moving opposite ways, FINDING-1: if the refund sign is settled, " +
            "update this expectation and close the finding)"),
    );
  }

  return {
    discrepancies,
    reported,
    totalCardBalance,
    dashboardOvercountVsLedger: deltaOutstanding - (totalCardBalance + oracle.lnurlWithdrawTotal),
  };
}

// ── HTTP through the Worker ───────────────────────────────────────────────────

interface OperatorSession {
  label: string;
  cookie: string;
  csrf: string;
  shiftId: string;
}

function setCookies(resp: Response): string[] {
  const headers = resp.headers as unknown as { getSetCookie?: () => string[] };
  return typeof headers.getSetCookie === "function" ? headers.getSetCookie() : [];
}

async function send(
  path: string,
  options: { method?: string; session?: OperatorSession; body?: string; contentType?: string } = {},
): Promise<Response> {
  const method = options.method ?? "GET";
  const headers: Record<string, string> = {};
  if (options.session) {
    headers.Cookie = `${options.session.cookie}; op_csrf=${options.session.csrf}`;
    if (method !== "GET") headers["X-CSRF-Token"] = options.session.csrf;
  }
  if (options.body !== undefined) headers["Content-Type"] = options.contentType ?? "application/json";
  const resp = await exports.default.fetch(
    new Request(`http://localhost${path}`, { method, headers, body: options.body, redirect: "manual" }),
  );
  return resp;
}

async function post(path: string, session: OperatorSession, body: unknown): Promise<Response> {
  return send(path, { method: "POST", session, body: JSON.stringify(body) });
}

async function getJson<T>(path: string, session: OperatorSession): Promise<T> {
  const resp = await send(path, { session });
  expect(resp.status, `GET ${path}`).toBe(200);
  return (await resp.json()) as T;
}

function shiftIdOfCookie(cookieValue: string): string {
  const b64 = cookieValue.split(".")[0]?.replace(/-/g, "+").replace(/_/g, "/") ?? "";
  const payload = JSON.parse(atob(b64 + "=".repeat((4 - (b64.length % 4)) % 4))) as { shiftId?: string };
  if (!payload.shiftId) throw new Error("the operator session carries no shift id");
  return payload.shiftId;
}

async function loginStation(oracle: EventOracle, label: string): Promise<OperatorSession> {
  const login = await send("/operator/login", {
    method: "POST",
    body: `pin=${OPERATOR_PIN}`,
    contentType: "application/x-www-form-urlencoded",
  });
  expect(login.status).toBe(302);
  const sessionCookie = setCookies(login)
    .map((cookie) => /op_session=([^;]+)/.exec(cookie)?.[1])
    .find((value): value is string => Boolean(value));
  expect(sessionCookie).toBeTruthy();
  const session: OperatorSession = {
    label,
    cookie: `op_session=${sessionCookie}`,
    csrf: "",
    shiftId: shiftIdOfCookie(sessionCookie ?? ""),
  };
  const page = await send("/operator/pos", { session });
  expect(page.status).toBe(200);
  const csrf = setCookies(page)
    .map((cookie) => /op_csrf=([^;]+)/.exec(cookie)?.[1])
    .find((value): value is string => Boolean(value));
  expect(csrf).toBeTruthy();
  session.csrf = csrf ?? "";
  oracle.shifts.set(session.shiftId, zeroTotals());
  return session;
}

async function provisionCard(uid: string): Promise<SimCard> {
  const resp = await send(`/api/v1/pull-payments/${PULL_PAYMENT_ID}/boltcards?onExisting=UpdateVersion`, {
    method: "POST",
    body: JSON.stringify({ UID: uid }),
  });
  expect(resp.status, `provision ${uid}`).toBe(200);
  const keys = (await resp.json()) as { k1: string; k2: string };
  return { uid, k1: keys.k1, k2: keys.k2, counter: 1, terminated: false, balance: 0, charges: [] };
}

function tapOf(card: SimCard): { p: string; c: string } {
  const { pHex, cHex } = virtualTap(card.uid, card.counter++, card.k1, card.k2);
  return { p: pHex, c: cHex };
}

async function topUp(card: SimCard, station: OperatorSession, amount: number, idempotencyKey: string): Promise<Response> {
  const tap = tapOf(card);
  return post("/operator/topup/apply", station, { p: tap.p, c: tap.c, amount, idempotencyKey });
}

async function charge(
  card: SimCard,
  station: OperatorSession,
  amount: number,
  line: { name: string; qty: number; price: number },
  idempotencyKey: string,
): Promise<Response> {
  const tap = tapOf(card);
  return post("/operator/pos/charge", station, {
    p: tap.p,
    c: tap.c,
    amount,
    terminalId: station.label,
    items: [line],
    idempotencyKey,
  });
}

async function snapshotCard(card: SimCard, station: OperatorSession): Promise<CardSnapshot> {
  const exported = await getJson<{ card_state?: { balance?: number; state?: string } | null; transactions?: { amount: number }[] }>(
    `/operator/cards/${card.uid}/export`,
    station,
  );
  const transactions = exported.transactions ?? [];
  return {
    uid: card.uid,
    doBalance: exported.card_state?.balance ?? 0,
    doTxnSum: transactions.reduce((sum, txn) => sum + Number(txn.amount), 0),
    doState: exported.card_state?.state ?? "none",
  };
}

async function checkpoint(
  name: string,
  cards: SimCard[],
  station: OperatorSession,
  baseline: ReconData,
  oracle: EventOracle,
): Promise<ReconciliationReport> {
  const [snapshots, recon] = await Promise.all([
    Promise.all(cards.map((card) => snapshotCard(card, station))),
    getJson<ReconData>("/operator/reconciliation/data", station),
  ]);
  const report = reconcileVenue(cards, snapshots, recon, baseline, oracle);
  expect(report.discrepancies, `${name}: zero discrepancy`).toEqual([]);
  return report;
}

// ── Tests ─────────────────────────────────────────────────────────────────────

describe("Unit C4: event simulation reconciler (pure checks)", () => {
  const card: SimCard = { uid: "04c00000010001", k1: "", k2: "", counter: 2, terminated: false, balance: 650, charges: [] };

  function fixture() {
    const shiftId = "shift-self-check";
    const oracle = emptyOracle();
    oracle.shifts.set(shiftId, { ...zeroTotals(), topupCount: 2, topupTotal: 1400, chargeCount: 1, chargeTotal: 300 });
    oracle.retries = { ...zeroTotals(), topupCount: 1, topupTotal: 400 };
    oracle.lnurlWithdrawCount = 1;
    oracle.lnurlWithdrawTotal = 50;
    const baseline: ReconData = {
      summaries: [],
      venueTotals: { ...zeroTotals(), outstandingBalance: 0, netCashIn: 0 },
      truncated: false,
    };
    return { shiftId, oracle, baseline };
  }

  it("accepts a venue whose card ledgers, shift rows and totals agree with the oracle", () => {
    const { shiftId, oracle, baseline } = fixture();
    const shift = oracle.shifts.get(shiftId)!;
    const recon: ReconData = {
      summaries: [{ shiftId, ...shift }],
      venueTotals: { ...shift, outstandingBalance: 700, netCashIn: 1400 },
      truncated: false,
    };
    const report = reconcileVenue([card], [{ uid: card.uid, doBalance: 650, doTxnSum: 650, doState: "active" }], recon, baseline, oracle);
    expect(report.discrepancies).toEqual([]);
    expect(report.dashboardOvercountVsLedger).toBe(0);
  });

  it("names a dashboard that counts an absorbed retry again", () => {
    const { shiftId, oracle, baseline } = fixture();
    const shift = oracle.shifts.get(shiftId)!;
    // top-up 1400 and charge 300 applied once; the retry of a 400 top-up is counted a second time.
    const recon: ReconData = {
      summaries: [{ shiftId, ...shift, topupCount: 3, topupTotal: 1800 }],
      venueTotals: { ...shift, topupCount: 3, topupTotal: 1800, netCashIn: 1800, outstandingBalance: 1100 },
      truncated: false,
    };
    const report = reconcileVenue([card], [{ uid: card.uid, doBalance: 650, doTxnSum: 650, doState: "active" }], recon, baseline, oracle);
    expect(report.discrepancies).toEqual([
      `shift ${shiftId} topupCount: 3 != oracle 2`,
      `shift ${shiftId} topupTotal: 1800 != oracle 1400`,
      "venueTotals.topupCount delta 3 != oracle 2",
      "venueTotals.topupTotal delta 1800 != oracle 1400",
      "venueTotals.netCashIn delta 1800 != oracle 1400",
      "venueTotals.outstandingBalance delta 1100 != card balances 650 + LNURL withdrawals 50 - 2 x refunds 0 (= exactly the 400 of absorbed retries: the shift summary counted a retry again)",
    ]);
    expect(report.dashboardOvercountVsLedger).toBe(400);
  });

  it("names every discrepancy it is written for", () => {
    const { shiftId, oracle, baseline } = fixture();
    const second: SimCard = { ...card, uid: "04c00000010002", terminated: true, balance: 100 };
    oracle.lnurlWithdrawTotal = 0;
    const recon: ReconData = {
      summaries: [{ ...zeroTotals(), shiftId, topupCount: 2, topupTotal: 1400, chargeCount: 1, chargeTotal: 250 }],
      venueTotals: { ...zeroTotals(), topupCount: 2, topupTotal: 1400, chargeCount: 1, chargeTotal: 250, outstandingBalance: 800, netCashIn: 900 },
      truncated: true,
    };
    const report = reconcileVenue(
      [card, second],
      [
        { uid: card.uid, doBalance: 600, doTxnSum: 650, doState: "active" },
        { uid: second.uid, doBalance: 100, doTxnSum: 100, doState: "active" },
      ],
      recon,
      baseline,
      oracle,
    );
    expect(report.discrepancies).toEqual([
      "the reconciliation listing reported truncated=true",
      `card ${card.uid}: Durable Object balance 600 != oracle 650`,
      `card ${card.uid}: transactions sum to 650 but the balance is 600`,
      `card ${second.uid}: state active, expected terminated`,
      `shift ${shiftId} chargeTotal: 250 != oracle 300`,
      "venueTotals.chargeTotal delta 250 != oracle 300",
      "venueTotals.netCashIn delta 900 != oracle 1400",
      "venueTotals.outstandingBalance delta 800 != card balances 700 + LNURL withdrawals 0 - 2 x refunds 0 (a refund leaves the card and the dashboard moving opposite ways, FINDING-1: if the refund sign is settled, update this expectation and close the finding)",
    ]);
  });

  it("reports a shift the dashboard lost and a card without a snapshot", () => {
    const { shiftId, oracle, baseline } = fixture();
    oracle.lnurlWithdrawTotal = 0;
    const recon: ReconData = {
      summaries: [],
      venueTotals: { ...zeroTotals(), outstandingBalance: 0, netCashIn: 0 },
      truncated: false,
    };
    const report = reconcileVenue([card], [], recon, baseline, oracle);
    expect(report.discrepancies).toEqual(
      expect.arrayContaining([`card ${card.uid}: no Durable Object snapshot`, `shift ${shiftId}: no row in /operator/reconciliation/data`]),
    );
  });
});

describe("Unit C4: multi-operator event simulation", () => {

  it("runs the event and reconciles to zero discrepancy at every checkpoint", async () => {
    const { name, profile } = resolveProfile();
    const seed = resolveSeed();
    const rng = createRng(seed);
    const nonce = (seed ^ Date.now()).toString(16).slice(-6).padStart(6, "0");
    const startedAt = Date.now();

    // Opening: one session per station, each its own shift.
    const oracle = emptyOracle();
    const stations: OperatorSession[] = [];
    for (let s = 0; s < profile.stations; s++) {
      stations.push(await loginStation(oracle, `station-${s + 1}`));
    }
    const lead = stations[0]!;
    const baseline = await getJson<ReconData>("/operator/reconciliation/data", lead);

    const cards: SimCard[] = [];
    for (let i = 0; i < profile.cards; i += 8) {
      cards.push(
        ...(await Promise.all(
          Array.from({ length: Math.min(8, profile.cards - i) }, (_, k) =>
            provisionCard(`04c0${nonce}${(i + k + 1).toString(16).padStart(4, "0")}`),
          ),
        )),
      );
    }

    // Opening top-up round: concurrent batches spread over the stations. Every
    // fourth card is asked for again with the same key after its answer arrived:
    // the ledger must absorb it.
    for (let i = 0; i < cards.length; i += 6) {
      await Promise.all(
        cards.slice(i, i + 6).map(async (card, k) => {
          const index = i + k;
          const station = stations[index % stations.length]!;
          const shift = oracle.shifts.get(station.shiftId)!;
          const amount = randInt(rng, 20, 60) * 100;
          const idempotencyKey = `c4-topup-${nonce}-${index}`;
          const first = await topUp(card, station, amount, idempotencyKey);
          expect(first.status, `top-up ${card.uid}`).toBe(200);
          expect(await first.json()).not.toHaveProperty("idempotentReplay");
          card.balance += amount;
          shift.topupCount++;
          shift.topupTotal += amount;
          if (index % 4 !== 0) return;
          const again = await topUp(card, station, amount, idempotencyKey);
          expect(again.status, `top-up retry ${card.uid}`).toBe(200);
          expect(await again.json()).toMatchObject({ idempotentReplay: true, amount, balance: card.balance });
          // Nothing moved a second time: the shift summary must not count it again.
          oracle.retries.topupCount++;
          oracle.retries.topupTotal += amount;
        }),
      );
    }
    await checkpoint("after the opening top-ups", cards, lead, baseline, oracle);

    // Rush: waves of charges on distinct cards, with menu lines; every fifth
    // successful charge is asked for again with the same key.
    for (let wave = 0; wave < profile.rushWaves; wave++) {
      const picked = new Set<number>();
      while (picked.size < Math.min(profile.chargesPerWave, cards.length)) {
        picked.add(randInt(rng, 0, cards.length - 1));
      }
      const waveCards = [...picked].map((index) => cards[index]!);
      for (let b = 0; b < waveCards.length; b += 8) {
        await Promise.all(
          waveCards.slice(b, b + 8).map(async (card, k) => {
            const item = MENU[(wave + b + k) % MENU.length]!;
            const qty = randInt(rng, 1, 3);
            const amount = item.price * qty;
            const station = stations[(wave + b + k) % stations.length]!;
            const shift = oracle.shifts.get(station.shiftId)!;
            const line = { name: item.name, qty, price: item.price };
            const idempotencyKey = `c4-charge-${nonce}-${wave}-${card.uid.slice(-4)}`;
            const first = await charge(card, station, amount, line, idempotencyKey);
            if (card.balance < amount) {
              expect(first.status, `charge ${card.uid} beyond its balance`).toBe(402);
              oracle.insufficientRefusals++;
              return;
            }
            expect(first.status, `charge ${card.uid}`).toBe(200);
            const applied = (await first.json()) as { txnId: number | null; note: string };
            expect(applied.note).toBe(`pos:${station.shiftId}:${station.label}:${item.name}:${qty}@${item.price}`);
            expect(applied.txnId).toBeTypeOf("number");
            card.balance -= amount;
            card.charges.push({ txnId: applied.txnId as number, amount, voided: false });
            shift.chargeCount++;
            shift.chargeTotal += amount;
            if ((wave + b + k) % 5 !== 0) return;
            const again = await charge(card, station, amount, line, idempotencyKey);
            expect(again.status, `charge retry ${card.uid}`).toBe(200);
            expect(await again.json()).toMatchObject({ idempotentReplay: true, amount, balance: card.balance });
            // Nothing moved a second time: the shift summary must not count it again.
            oracle.retries.chargeCount++;
            oracle.retries.chargeTotal += amount;
          }),
        );
      }
    }
    await checkpoint("after the rush", cards, lead, baseline, oracle);

    // A charge beyond the balance is refused and changes nothing.
    for (const card of cards.slice(0, 2)) {
      const station = stations[cards.indexOf(card) % stations.length]!;
      const refused = await charge(card, station, card.balance + 5000, { name: "Water", qty: 1, price: 150 }, `c4-refused-${nonce}-${card.uid.slice(-4)}`);
      expect(refused.status, `charge ${card.uid} beyond its balance`).toBe(402);
      oracle.insufficientRefusals++;
    }

    // Shift change: the lead station clocks out, a late desk clocks in.
    const logout = await send("/operator/logout", { method: "POST", session: lead });
    expect(logout.status).toBe(302);
    expect(setCookies(logout).some((c) => /op_session=.*Max-Age=0/i.test(c))).toBe(true);
    expect((await send("/operator/reconciliation/data")).status).not.toBe(200);
    const lateDesk = await loginStation(oracle, "late-desk");

    // Late shift: the desk voids charges; a second void of the same charge is refused.
    let voided = 0;
    for (const card of cards) {
      const target = card.charges.find((c) => !c.voided);
      if (!target) continue;
      const tap = tapOf(card);
      const first = await post("/operator/void/apply", lateDesk, { p: tap.p, c: tap.c, transactionId: target.txnId });
      expect(first.status, `void ${card.uid} #${target.txnId}`).toBe(200);
      target.voided = true;
      card.balance += target.amount;
      oracle.shifts.get(lateDesk.shiftId)!.voidCount++;
      oracle.shifts.get(lateDesk.shiftId)!.voidTotal += target.amount;
      voided++;
      if (voided <= 2) {
        const again = tapOf(card);
        const second = await post("/operator/void/apply", lateDesk, { p: again.p, c: again.c, transactionId: target.txnId });
        expect(second.status, `second void ${card.uid} #${target.txnId}`).toBe(400);
        oracle.duplicateVoidRefusals++;
      }
      if (voided >= profile.voids) break;
    }
    expect(voided).toBeGreaterThanOrEqual(Math.min(3, profile.voids));

    // Cardholders withdraw at the tap (outside every shift).
    let withdrawn = 0;
    for (const card of [...cards].reverse()) {
      if (withdrawn >= profile.withdrawals || card.balance < WITHDRAW_AMOUNT) continue;
      const counter = card.counter++;
      const { pHex, cHex } = virtualTap(card.uid, counter, card.k1, card.k2);
      const step1 = await send(`/?p=${pHex}&c=${cHex}`);
      expect(step1.status, `step 1 ${card.uid}`).toBe(200);
      const offer = (await step1.json()) as { tag: string; k1: string; callback: string };
      expect(offer.tag).toBe("withdrawRequest");
      expect(offer.k1).toBe(cHex);
      const invoiceResp = await send(`/api/fake-invoice?amount=${WITHDRAW_AMOUNT}`);
      const invoice = (await invoiceResp.json()) as { pr: string };
      const callback = new URL(offer.callback).pathname;
      const paid = await send(`${callback}?k1=${cHex}&pr=${encodeURIComponent(invoice.pr)}&amount=${WITHDRAW_AMOUNT}`);
      expect(paid.status, `callback ${card.uid}`).toBe(200);
      card.balance -= WITHDRAW_AMOUNT;
      oracle.lnurlWithdrawCount++;
      oracle.lnurlWithdrawTotal += WITHDRAW_AMOUNT;
      withdrawn++;
    }
    expect(withdrawn).toBeGreaterThan(0);

    // Closing: a batch of cards is terminated and every path refuses them.
    const closing = cards.slice(0, profile.terminations);
    const batch = await post("/operator/cards/batch", lateDesk, { action: "terminate", uids: closing.map((c) => c.uid) });
    expect(batch.status).toBe(200);
    expect(((await batch.json()) as { results: { status: string }[] }).results.map((r) => r.status)).toEqual(
      closing.map(() => "terminated"),
    );
    for (const card of closing) {
      card.terminated = true;
      const station = stations[1] ?? lateDesk;
      const askedTopUp = tapOf(card);
      expect((await post("/operator/topup/apply", station, { p: askedTopUp.p, c: askedTopUp.c, amount: 100 })).status).toBe(403);
      const askedCharge = tapOf(card);
      expect(
        (await post("/operator/pos/charge", station, { p: askedCharge.p, c: askedCharge.c, amount: 100, terminalId: station.label })).status,
      ).toBe(403);
      const askedTap = card.counter++;
      const { pHex, cHex } = virtualTap(card.uid, askedTap, card.k1, card.k2);
      expect((await send(`/?p=${pHex}&c=${cHex}`)).status).toBe(403);
      oracle.terminatedRefusals += 3;
    }

    const final = await checkpoint("at close", cards, lateDesk, baseline, oracle);
    const absorbedRetries = oracle.retries.topupTotal - oracle.retries.chargeTotal;
    expect(oracle.retries.topupCount + oracle.retries.chargeCount).toBeGreaterThan(0);
    // No refunds in this event, so the dashboard equals the card ledgers exactly.
    expect(final.dashboardOvercountVsLedger).toBe(0);

    const operations =
      final.reported.topupCount +
      final.reported.chargeCount +
      final.reported.voidCount +
      oracle.lnurlWithdrawCount +
      oracle.insufficientRefusals +
      oracle.terminatedRefusals +
      oracle.duplicateVoidRefusals;
    console.log(
      JSON.stringify({
        eventSimulation: name,
        seed,
        cards: cards.length,
        shifts: oracle.shifts.size,
        operations,
        topups: { count: final.reported.topupCount, total: final.reported.topupTotal },
        charges: { count: final.reported.chargeCount, total: final.reported.chargeTotal },
        voids: { count: final.reported.voidCount, total: final.reported.voidTotal },
        lnurlWithdrawals: { count: oracle.lnurlWithdrawCount, total: oracle.lnurlWithdrawTotal },
        retriesAbsorbed: { count: oracle.retries.topupCount + oracle.retries.chargeCount, moneyThatMovedOnce: absorbedRetries, countedAgainByTheDashboard: final.dashboardOvercountVsLedger },
        refusals: {
          insufficientBalance: oracle.insufficientRefusals,
          terminatedCard: oracle.terminatedRefusals,
          secondVoid: oracle.duplicateVoidRefusals,
        },
        cardBalanceAtClose: final.totalCardBalance,
        discrepancies: final.discrepancies.length,
        elapsedMs: Date.now() - startedAt,
      }),
    );
  }, 180000);
});

describe("Unit C4: the refund sign on the reconciliation dashboard (FINDING-1)", () => {
  it("counts refunds per shift exactly and leaves the dashboard 2 x refunds from the card ledgers", async () => {
    const oracle = emptyOracle();
    const deskA = await loginStation(oracle, "refund-desk-a");
    const deskB = await loginStation(oracle, "refund-desk-b");
    const baseline = await getJson<ReconData>("/operator/reconciliation/data", deskA);
    const nonce = (Date.now() ^ 0x55aa33).toString(16).slice(-6).padStart(6, "0");
    const cardA = await provisionCard(`04c0${nonce}9001`);
    const cardB = await provisionCard(`04c0${nonce}9002`);

    for (const [card, desk, amount] of [
      [cardA, deskA, 1000],
      [cardB, deskB, 800],
    ] as const) {
      const first = await topUp(card, desk, amount, `c4-refund-topup-${nonce}-${card.uid.slice(-4)}`);
      expect(first.status).toBe(200);
      card.balance += amount;
      const shift = oracle.shifts.get(desk.shiftId)!;
      shift.topupCount++;
      shift.topupTotal += amount;
    }

    const partial = tapOf(cardA);
    expect((await post("/operator/refund/apply", deskA, { p: partial.p, c: partial.c, amount: 300 })).status).toBe(200);
    cardA.balance += 300;
    oracle.shifts.get(deskA.shiftId)!.refundCount++;
    oracle.shifts.get(deskA.shiftId)!.refundTotal += 300;

    const full = tapOf(cardB);
    expect((await post("/operator/refund/apply", deskB, { p: full.p, c: full.c, fullRefund: true })).status).toBe(200);
    cardB.balance += 800;
    oracle.shifts.get(deskB.shiftId)!.refundCount++;
    oracle.shifts.get(deskB.shiftId)!.refundTotal += 800;

    const [snapA, snapB, recon] = await Promise.all([
      snapshotCard(cardA, deskA),
      snapshotCard(cardB, deskA),
      getJson<ReconData>("/operator/reconciliation/data", deskA),
    ]);
    const report = reconcileVenue([cardA, cardB], [snapA, snapB], recon, baseline, oracle);
    expect(report.discrepancies).toEqual([]);
    expect(report.totalCardBalance).toBe(2900);
    expect(report.dashboardOvercountVsLedger).toBe(-2200);
  });
});
