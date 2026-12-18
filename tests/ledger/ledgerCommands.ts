/**
 * Command vocabulary, generator and runner for the ledger model tests.
 *
 * The runner drives the real Worker (full HTTP pipeline, real SQLite
 * Durable Object) with plain-data commands, asks the reference model for a
 * prediction BEFORE each request, and checks an explicit set of invariants
 * after EVERY delivery. Every invariant is one named `check()` whose message
 * says what diverged; a divergence carries the fast-check seed and the whole
 * command sequence, so it can be replayed with
 * `LEDGER_SEED=<seed> bash tests/ledger/run-ledger-model.sh`.
 */

import fc from "fast-check";
import {
  AUTH_OK,
  MAX_BALANCE_DOCS,
  type CardAuth,
  type Expect,
  type LedgerSnapshot,
  type ReferenceCardLedger,
  type LedgerEntry,
  formatEntries,
} from "./referenceLedger.js";
import {
  LedgerWorker,
  TERMINAL_ID,
  auditDelta,
  auditToString,
  financialSnapshot,
  reconTotals,
  type ExportData,
  type FinancialSnapshot,
  type OpAuth,
  type VirtualCard,
  type WResponse,
} from "./ledgerWorker.js";

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

export interface MenuItem {
  name: string;
  price: number;
}

/** Synthetic POS menu used by the menu-based charge. */
export const MENU: MenuItem[] = [
  { name: "synthetic-drink", price: 250 },
  { name: "synthetic-snack", price: 125 },
];

/** How a void picks its transaction id (resolved against the model at run time). */
export type TxnPick = "lastCharge" | "lastDebit" | "lastEntry" | "next" | "zero" | "negative" | "text";

export type Cmd =
  | { op: "topup"; amount: unknown; auth: OpAuth; deliveries: number }
  | { op: "charge"; amount: unknown; menu: boolean; auth: OpAuth; deliveries: number }
  | { op: "refund"; amount: unknown; full: boolean; auth: OpAuth; deliveries: number }
  | { op: "void"; txn: TxnPick; auth: OpAuth; deliveries: number }
  | { op: "withdrawTap"; counter: number; auth: OpAuth }
  | { op: "withdrawCallback"; counter: number; amount: unknown; withPr: boolean; auth: OpAuth; deliveries: number }
  | { op: "lock"; auth: OpAuth }
  | { op: "reactivate"; auth: OpAuth }
  | { op: "terminate" }
  | { op: "wipe" }
  | { op: "activate" }
  | { op: "activateForm"; auth: OpAuth }
  | { op: "reprovision" }
  | { op: "export" }
  | { op: "restore"; index: number }
  | { op: "reprogram" };

const OPERATOR_AUTHS: OpAuth[] = ["ok", "ok", "ok", "ok", "ok", "ok", "ok", "ok", "ok", "ok", "noSession", "badCsrf", "badCmac"];
const CARD_AUTHS: OpAuth[] = ["ok", "ok", "ok", "ok", "ok", "ok", "ok", "ok", "ok", "ok", "badCmac"];

/** Amount inputs at and around every documented boundary. */
export const AMOUNT_BOUNDARIES: readonly unknown[] = [
  0,
  1,
  MAX_BALANCE_DOCS,
  MAX_BALANCE_DOCS + 1,
  2 ** 31,
  2 ** 32,
  2 ** 53 - 1,
  2 ** 53,
  Number.MAX_SAFE_INTEGER + 1,
  -1,
  -500,
  5.5,
  0.5,
  1.5,
  1e21,
  "5.5",
  " 50 ",
  "+50",
  "-50",
  "1e3",
  "1E3",
  "0x10",
  "007",
  "00",
  "",
  "  ",
  "abc",
  "1_000",
  "1,000",
  "1.0",
  "50.9",
  "99999999999999999999",
  "9007199254740993",
  null,
  true,
  {},
  [],
];

function show(v: unknown): string {
  return typeof v === "object" && v !== null ? JSON.stringify(v) : String(v);
}

/** Human-readable one-line rendering (used in failure reports). */
export function formatCmd(c: Cmd): string {
  switch (c.op) {
    case "topup":
      return `topup(${show(c.amount)})${c.auth === "ok" ? "" : `[${c.auth}]`}${c.deliveries > 1 ? `x${c.deliveries}` : ""}`;
    case "charge":
      return `charge(${show(c.amount)}${c.menu ? ",menu" : ""})${c.auth === "ok" ? "" : `[${c.auth}]`}${c.deliveries > 1 ? `x${c.deliveries}` : ""}`;
    case "refund":
      return c.full ? `refund(full)${c.auth === "ok" ? "" : `[${c.auth}]`}` : `refund(${show(c.amount)})${c.auth === "ok" ? "" : `[${c.auth}]`}${c.deliveries > 1 ? `x${c.deliveries}` : ""}`;
    case "void":
      return `void(${c.txn})${c.auth === "ok" ? "" : `[${c.auth}]`}${c.deliveries > 1 ? `x${c.deliveries}` : ""}`;
    case "withdrawTap":
      return `withdrawTap(#${c.counter})${c.auth === "ok" ? "" : `[${c.auth}]`}`;
    case "activateForm":
      return `activateForm${c.auth === "ok" ? "" : `[${c.auth}]`}`;
    case "withdrawCallback":
      return `withdrawCallback(#${c.counter},${show(c.amount)}${c.withPr ? ",pr" : ""})${c.auth === "ok" ? "" : `[${c.auth}]`}${c.deliveries > 1 ? `x${c.deliveries}` : ""}`;
    default:
      return c.op;
  }
}

/** Weighted choice; lower weights shrink towards the first entries. */
function weighted<T>(entries: [number, fc.Arbitrary<T>][]): fc.Arbitrary<T> {
  const total = entries.reduce((a, [w]) => a + w, 0);
  return fc.nat({ max: total - 1 }).chain((k) => {
    let acc = 0;
    for (const [w, arb] of entries) {
      acc += w;
      if (k < acc) return arb;
    }
    return entries[entries.length - 1]![1];
  });
}

const smallAmount = fc.integer({ min: 1, max: 400 });
const amountArb: fc.Arbitrary<unknown> = weighted([
  [14, smallAmount],
  [6, smallAmount.map(String)],
  [6, fc.integer({ min: 1, max: 2000 }).map(String)],
  [8, fc.constantFrom(...AMOUNT_BOUNDARIES)],
]);

const opAuth = fc.constantFrom(...OPERATOR_AUTHS);
/** The activation form takes no card tap, so there is no CMAC to get wrong. */
const formAuth: fc.Arbitrary<OpAuth> = fc.constantFrom("ok", "ok", "ok", "ok", "noSession", "badCsrf");
const cardAuth = fc.constantFrom(...CARD_AUTHS);
const deliveries = weighted([
  [16, fc.constant(1)],
  [2, fc.constant(2)],
  [1, fc.constant(3)],
]);
const counterArb = fc.integer({ min: 1, max: 5 });

const bool = fc.boolean();
const txnPick: fc.Arbitrary<TxnPick> = weighted([
  [8, fc.constant("lastCharge" as TxnPick)],
  // FINDING-6 path: the last debit whatever its kind (a withdrawal too).
  [3, fc.constant("lastDebit" as TxnPick)],
  [2, fc.constant("lastEntry" as TxnPick)],
  [1, fc.constant("next" as TxnPick)],
  [1, fc.constantFrom("zero", "negative", "text")],
]);

/** One random command (valid and invalid operations alike). */
export const commandArb: fc.Arbitrary<Cmd> = weighted<Cmd>([
  [14, fc.tuple(amountArb, opAuth, deliveries).map(([amount, auth, d]): Cmd => ({ op: "topup", amount, auth, deliveries: d }))],
  [16, fc.tuple(amountArb, bool, opAuth, deliveries).map(([amount, menu, auth, d]): Cmd => ({ op: "charge", amount, menu, auth, deliveries: d }))],
  [12, fc.tuple(counterArb, amountArb, bool, cardAuth, deliveries).map(([counter, amount, withPr, auth, d]): Cmd => ({ op: "withdrawCallback", counter, amount, withPr, auth, deliveries: d }))],
  [9, fc.tuple(counterArb, cardAuth).map(([counter, auth]): Cmd => ({ op: "withdrawTap", counter, auth }))],
  [9, fc.tuple(amountArb, bool, opAuth, deliveries).map(([amount, full, auth, d]): Cmd => ({ op: "refund", amount, full, auth, deliveries: d }))],
  [10, fc.tuple(txnPick, opAuth, deliveries).map(([txn, auth, d]): Cmd => ({ op: "void", txn, auth, deliveries: d }))],
  [4, fc.nat({ max: 4 }).map((index): Cmd => ({ op: "restore", index }))],
  [3, fc.constant<Cmd>({ op: "export" })],
  [2, fc.constant<Cmd>({ op: "terminate" })],
  [2, cardAuth.map((auth): Cmd => ({ op: "lock", auth }))],
  [2, cardAuth.map((auth): Cmd => ({ op: "reactivate", auth }))],
  [2, fc.constant<Cmd>({ op: "wipe" })],
  [2, fc.constant<Cmd>({ op: "reprovision" })],
  [2, fc.constant<Cmd>({ op: "activate" })],
  [2, formAuth.map((auth): Cmd => ({ op: "activateForm", auth }))],
  [2, fc.constant<Cmd>({ op: "reprogram" })],
]);

/** A random command sequence. */
export const commandsArb: fc.Arbitrary<Cmd[]> = fc.array(commandArb, { minLength: 4, maxLength: 18 });

function toCardAuth(auth: OpAuth): CardAuth {
  if (auth === "noSession") return { session: false, csrf: true, cmac: true };
  if (auth === "badCsrf") return { session: true, csrf: false, cmac: true };
  if (auth === "badCmac") return { session: true, csrf: true, cmac: false };
  return AUTH_OK;
}

/** Whether a void got past authentication (only then may the card have changed). */
function voidGatePassed(e: Expect): boolean {
  return e.accept || /transaction not found|already voided|only charges/.test(e.why);
}

function expectText(e: Expect): string {
  return e.accept ? (e.skipped ? "accept(skipped)" : "accept") : `reject(${String(e.status)} ${e.why})`;
}

export class LedgerInvariantError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LedgerInvariantError";
  }
}

/** One card under test: the Worker, the model and everything observed so far. */
export class LedgerWorld {
  readonly w: LedgerWorker;
  readonly uid: string;
  card!: VirtualCard;
  readonly model: ReferenceCardLedger;
  readonly seedLabel: string;
  private readonly exports: { data: ExportData; model: LedgerSnapshot }[] = [];
  private readonly log: string[] = [];
  private last: FinancialSnapshot | null = null;
  private reconBase = reconTotals({});
  /** First divergence of the run (null while the Worker matches the model). */
  divergence: string | null = null;

  constructor(w: LedgerWorker, uid: string, model: ReferenceCardLedger, seedLabel: string) {
    this.w = w;
    this.uid = uid;
    this.model = model;
    this.seedLabel = seedLabel;
  }

  /** Provision the card, install the POS menu, take the reconciliation baseline. */
  async setup(): Promise<void> {
    this.card = await this.w.provision(this.uid);
    const put = await this.w.menuPut(TERMINAL_ID, MENU);
    if (put.status !== 200) throw new Error(`menu PUT failed: ${put.status} ${put.text.slice(0, 200)}`);
    const got = await this.w.menuGet(TERMINAL_ID);
    const menuJson = (await got.json()) as { items?: MenuItem[] };
    if (got.status !== 200 || JSON.stringify(menuJson.items) !== JSON.stringify(MENU)) {
      throw new Error(`menu GET diverged from what was stored: ${got.status} ${got.text.slice(0, 200)}`);
    }
    this.reconBase = reconTotals(await this.w.reconciliation());
    await this.checkState("setup", true);
  }

  async runAll(cmds: Cmd[]): Promise<void> {
    for (const cmd of cmds) {
      if (this.divergence) return;
      await this.run(cmd);
    }
  }

  async run(cmd: Cmd): Promise<void> {
    const m = this.model;
    const label = formatCmd(cmd);
    switch (cmd.op) {
      case "topup":
        await this.deliver(label, cmd.deliveries, cmd.auth, () => m.topup(cmd.amount, toCardAuth(cmd.auth), this.card.version), (auth) =>
          this.w.topup(this.card, 1, cmd.amount, auth));
        break;
      case "charge": {
        const amount = cmd.menu ? menuAmount(cmd.amount, MENU) : cmd.amount;
        const items = cmd.menu ? menuItems(cmd.amount) : undefined;
        await this.deliver(label, cmd.deliveries, cmd.auth, () => m.charge(amount, toCardAuth(cmd.auth), this.card.version), (auth) =>
          this.w.charge(this.card, 1, amount, items, auth));
        break;
      }
      case "refund":
        await this.deliver(label, cmd.deliveries, cmd.auth, () =>
          m.refund(cmd.full ? "full" : cmd.amount, toCardAuth(cmd.auth), this.card.version), (auth) =>
          this.w.refund(this.card, 1, cmd.full ? undefined : cmd.amount, cmd.full, auth));
        break;
      case "void": {
        for (let d = 1; d <= cmd.deliveries && !this.divergence; d++) {
          const txnId = this.resolveTxn(cmd.txn);
          const expect = m.void(txnId, toCardAuth(cmd.auth), this.card.version);
          const resp = await this.w.void(this.card, 1, txnId, cmd.auth);
          this.observe(`${label} #${d}`, expect, resp);
          if (!this.divergence && voidGatePassed(expect)) await this.checkVoidListing(`${label} #${d}`);
          if (!this.divergence) await this.checkState(`${label} #${d}`, expect.accept);
        }
        break;
      }
      case "withdrawTap":
        await this.deliver(label, 1, cmd.auth, () => m.withdrawTap(this.card.version, toCardAuth(cmd.auth)), () =>
          this.w.withdrawTap(this.card, cmd.counter, cmd.auth === "badCmac"));
        break;
      case "withdrawCallback":
        await this.deliver(
          label,
          cmd.deliveries,
          cmd.auth,
          () => m.withdrawCallback(this.card.version, cmd.counter, cmd.amount, toCardAuth(cmd.auth), { hasPr: cmd.withPr }),
          async () => {
            const n = typeof cmd.amount === "number" && Number.isInteger(cmd.amount) && cmd.amount > 0 && cmd.amount <= 1000 ? cmd.amount : null;
            const pr = cmd.withPr ? ((n !== null ? await this.w.fakeInvoice(n) : null) ?? "lnbc1syntheticinvoice") : null;
            return this.w.withdrawCallback(this.card, cmd.counter, stringifyAmount(cmd.amount), pr, cmd.auth === "badCmac");
          },
        );
        break;
      case "lock":
        await this.deliver(label, 1, cmd.auth, () => m.lock(toCardAuth(cmd.auth), this.card.version), () =>
          this.w.lock(this.card, 1, cmd.auth === "badCmac"));
        break;
      case "reactivate":
        await this.deliver(label, 1, cmd.auth, () => m.reactivate(toCardAuth(cmd.auth), this.card.version), () =>
          this.w.reactivate(this.card, 1, cmd.auth === "badCmac"));
        break;
      case "terminate":
        await this.deliver(label, 1, "ok", () => m.operatorTerminate(), () => this.w.batch(this.uid, "terminate"));
        break;
      case "wipe":
        await this.deliver(label, 1, "ok", () => m.wipe(), () => this.w.batch(this.uid, "wipe"));
        break;
      case "activate":
        await this.deliver(label, 1, "ok", () => m.operatorActivate(), () => this.w.batch(this.uid, "activate"));
        break;
      case "activateForm":
        await this.deliver(label, 1, cmd.auth, () => m.activationForm(toCardAuth(cmd.auth)), () =>
          this.w.activateForm(this.uid, cmd.auth === "badCmac" ? "ok" : cmd.auth));
        break;
      case "reprovision":
        await this.deliver(label, 1, "ok", () => m.reprovision(), () => this.w.batch(this.uid, "reprovision"));
        break;
      case "export": {
        const data = await this.w.exportState(this.uid);
        this.exports.push({ data, model: m.snapshot() });
        if (this.exports.length > 6) this.exports.shift();
        this.log.push(`${label} -> ok`);
        await this.checkState(label, true);
        break;
      }
      case "restore": {
        if (this.exports.length === 0) {
          this.log.push(`${label} -> skipped (no export yet)`);
          return;
        }
        const snap = this.exports[this.exports.length - 1 - Math.min(cmd.index, this.exports.length - 1)]!;
        m.restore(snap.model);
        const resp = await this.w.restore(this.uid, snap.data);
        await this.observe(label, { accept: true }, resp);
        if (!this.divergence) await this.checkState(label, true);
        break;
      }
      case "reprogram":
        this.card = { ...this.w.keysFor(this.uid, m.version), version: m.version };
        this.log.push(`${label} -> v${m.version}`);
        break;
    }
  }

  /** The command sequence of this run, for failure reports. */
  sequence(): string {
    return this.log.join(" | ") || "(no commands)";
  }

  /** A self-contained reproduction report. */
  report(): string {
    const m = this.model;
    return [
      `DIVERGENCE: ${this.divergence ?? "none"}`,
      `seed=${this.seedLabel}  replay: LEDGER_SEED=${this.seedLabel} bash tests/ledger/run-ledger-model.sh`,
      `sequence: ${this.sequence()}`,
      `model: balance=${m.balance} lifecycle=${m.lifecycle} version=${m.version} withdrawn=${m.withdrawn} audit=[${auditToString(m.audit)}]`,
      `model journal: ${formatEntries(m.entries)}`,
    ].join("\n");
  }

  private resolveTxn(pick: TxnPick): unknown {
    const m = this.model;
    const charges = m.unvoidedCharges();
    if (pick === "lastCharge") return charges.length > 0 ? charges[charges.length - 1]!.id : m.nextTransactionId();
    if (pick === "lastDebit") {
      // Newest entry the Worker would void today (a POS charge; FINDING-6 is
      // closed, so a withdrawal is never voidable).
      const voidable = m.snapshot().entries.filter((e) => m.isVoidable(e));
      return voidable.length > 0 ? voidable[voidable.length - 1]!.id : m.nextTransactionId();
    }
    if (pick === "lastEntry") {
      const last: LedgerEntry | undefined = m.snapshot().entries[m.snapshot().entries.length - 1];
      return last ? last.id : m.nextTransactionId();
    }
    if (pick === "next") return m.nextTransactionId();
    if (pick === "zero") return 0;
    if (pick === "negative") return -3;
    return "abc";
  }

  private async deliver(
    label: string,
    deliveries: number,
    auth: OpAuth,
    predict: () => Expect,
    exec: (auth: OpAuth) => Promise<WResponse>,
  ): Promise<void> {
    for (let d = 1; d <= deliveries && !this.divergence; d++) {
      const expect = predict();
      const resp = await exec(auth);
      const step = deliveries > 1 ? `${label} delivery ${d}/${deliveries}` : label;
      this.observe(step, expect, resp);
      if (!this.divergence) await this.checkState(step, expect.accept);
    }
  }

  /** Compare one response with the model's prediction. */
  private observe(step: string, expect: Expect, resp: WResponse): void {
    const ok = resp.status >= 200 && resp.status < 300;
    this.log.push(`${step} -> ${resp.status}${ok ? "" : ` ${resp.text.slice(0, 90)}`} (model ${expectText(expect)})`);
    if (expect.accept !== ok) {
      this.fail(step, `acceptance: HTTP ${resp.status} but the model predicted ${expectText(expect)}`, resp.text);
      return;
    }
    if (!expect.accept && typeof expect.status === "number" && resp.status !== expect.status) {
      this.fail(step, `status class: HTTP ${resp.status} but the model predicted ${String(expect.status)} (${expect.why})`, resp.text);
      return;
    }
    if (expect.accept && expect.skipped && !/\"skipped\"/.test(resp.text)) {
      this.fail(step, `batch result: the model predicted a skipped card, got ${resp.text.slice(0, 160)}`, resp.text);
    }
  }

  /**
   * The void page listing must equal the model's `voidListing()`. The
   * Worker reads the last 20 journal rows (handleVoidTransactions:
   * listTransactions(env, uid, 20)) and keeps the unvoided POS charges
   * (`pos:` note prefix — FINDING-6 is closed).
   */
  private async checkVoidListing(step: string): Promise<void> {
    const resp = await this.w.voidTransactions(this.card, 1);
    const expected = this.model.voidListing();
    if (resp.status !== 200) {
      this.fail(step, `void listing: HTTP ${resp.status} for an authenticated operator`, resp.text);
      return;
    }
    const body = (await resp.json()) as { transactions?: { id: number; amount: number; voided_at: number | null }[] };
    const listed = (body.transactions ?? []).map((t) => ({ id: t.id, amount: t.amount }));
    if (JSON.stringify(listed) !== JSON.stringify(expected)) {
      this.fail(step, `void listing: listed ${JSON.stringify(listed)} but the model lists ${JSON.stringify(expected)} voidable charges`, "");
    }
  }

  /** Every invariant, each one an explicit named check. */
  private async checkState(step: string, accepted: boolean): Promise<void> {
    const m = this.model;
    const info = await this.w.cardInfo(this.uid, m.version, 1);
    if (info.status !== 200) {
      this.fail(step, `INVARIANT balance-endpoint: /card/info answered ${info.status}`, info.text);
      return;
    }
    const infoJson = (await info.json()) as { balance?: unknown; state?: unknown };
    this.check(step, infoJson.balance === m.balance, `INVARIANT balance-endpoint: /card/info balance ${String(infoJson.balance)} != model balance ${m.balance}`);
    // The typed RPC reads the same row as `GET /balance` (`readBalanceRow`). A
    // production caller would read the card through it, so it is held to the
    // model here like the route is.
    const rpcBalance = await this.w.rpcBalance(this.uid);
    const rpcShown = rpcBalance === null ? "null (no card row)" : String(rpcBalance.balance);
    this.check(step, rpcBalance?.balance === m.balance, `INVARIANT balance-endpoint: typed RPC balance ${rpcShown} != model balance ${m.balance}`);
    this.check(step, infoJson.state === m.lifecycle, `INVARIANT lifecycle: /card/info state ${String(infoJson.state)} != model ${m.lifecycle}`);
    if (this.divergence) return;

    const exp = await this.w.exportState(this.uid);
    const fin = financialSnapshot(exp);
    // A void keeps the charge row (flagged voided_at) and adds a credit row;
    // the two net out, so the identity runs over ALL rows.
    const journalSum = exp.transactions.reduce((a, t) => a + t.amount, 0);
    const workerJournal = exp.transactions.map((t) => `#${t.id} ${t.amount}${t.voided_at ? " [voided]" : ""}`).join(" | ") || "(empty)";

    this.check(step, Number.isInteger(fin.balance) && fin.balance >= 0, `INVARIANT non-negative integer balance: balance is ${fin.balance}`);
    this.check(step, fin.balance === journalSum, `INVARIANT ledger-identity (worker journal): balance ${fin.balance} != sum of transaction rows ${journalSum} (a voided charge stays in the journal, netted by its void row)`);
    this.check(step, m.balance === m.journalSum(), `INVARIANT ledger-identity (model journal): model balance ${m.balance} != model journal sum ${m.journalSum()}`);
    const ident = m.documentedIdentity();
    this.check(
      step,
      m.balance === ident.value,
      `INVARIANT ledger-identity (sum rule): balance ${m.balance} != top-ups ${ident.topups} - withdrawals ${ident.withdrawals} - charges ${ident.charges} ${m.acknowledges("F1") ? "+" : "-"} refunds ${ident.refunds} + voids ${ident.voids} = ${ident.value}`,
    );
    this.check(step, fin.balance === m.balance, `INVARIANT ledger-identity (model vs worker): worker balance ${fin.balance} != model balance ${m.balance}`);
    if (this.divergence) {
      this.divergence += `\n  worker journal: ${workerJournal}\n  model journal: ${formatEntries(m.entries)}`;
      return;
    }
    this.check(step, fin.state === m.lifecycle, `INVARIANT lifecycle: worker state ${fin.state} != model ${m.lifecycle}`);
    this.check(step, fin.version === m.version, `INVARIANT lifecycle: worker latest_issued_version ${fin.version} != model ${m.version}`);
    this.check(
      step,
      JSON.stringify(fin.transactions.map((t) => [t.id, t.amount, t.voided_at !== null])) ===
        JSON.stringify(m.entries.map((e) => [e.id, e.amount, e.voided])),
      `INVARIANT transaction-history: worker journal [${workerJournal}] != model journal [${formatEntries(m.entries)}]`,
    );
    if (!accepted && this.last) {
      const before = JSON.stringify({ balance: this.last.balance, transactions: this.last.transactions });
      const after = JSON.stringify({ balance: fin.balance, transactions: fin.transactions });
      this.check(step, before === after, `INVARIANT rejected-operation-atomicity: a rejected request changed the financial state\n  before: ${before}\n  after:  ${after}`);
    }
    if (this.divergence) return;

    const venue = await this.w.reconciliation();
    const delta = auditDelta(reconTotals(venue), this.reconBase);
    this.check(step, JSON.stringify(delta) === JSON.stringify(m.audit), `INVARIANT reconciliation: venue delta [${auditToString(delta)}] != model audit [${auditToString(m.audit)}]`);
    const num = (k: string): number => (typeof venue[k] === "number" ? (venue[k] as number) : 0);
    const outstanding = num("topupTotal") - num("chargeTotal") - num("refundTotal") + num("voidTotal");
    const netCashIn = num("topupTotal") - num("refundTotal");
    this.check(step, num("outstandingBalance") === outstanding, `INVARIANT reconciliation-formula: outstandingBalance ${num("outstandingBalance")} != topup - charge - refund + void = ${outstanding}`);
    this.check(step, num("netCashIn") === netCashIn, `INVARIANT reconciliation-formula: netCashIn ${num("netCashIn")} != topup - refund = ${netCashIn}`);

    this.last = fin;
  }

  private check(step: string, ok: boolean, message: string): void {
    if (!ok) this.fail(step, message, "");
  }

  private fail(step: string, message: string, body: string): void {
    if (this.divergence) return;
    this.divergence = `${message}\n  at: ${step}\n  card: ${this.uid} lifecycle=${this.model.lifecycle} balance=${this.model.balance}${body ? `\n  body: ${body.slice(0, 200)}` : ""}`;
    throw new LedgerInvariantError(`${this.report()}`);
  }
}

/** Query-string form of an amount (the callback carries it in the URL). */
export function stringifyAmount(amount: unknown): string {
  return typeof amount === "object" && amount !== null ? JSON.stringify(amount) : String(amount ?? "null");
}

/** A menu-based charge: `n` (number of the cheapest item) × price, unless the amount is a boundary sample. */
function menuAmount(amount: unknown, menu: MenuItem[]): unknown {
  if (typeof amount !== "number" || !Number.isInteger(amount) || amount <= 0 || amount > 20) return amount;
  return amount * menu[menu.length - 1]!.price;
}

/** The cart the POS page posts for a menu charge: an ARRAY of {name, qty} rows. */
function menuItems(amount: unknown): { name: string; qty: number }[] | undefined {
  if (typeof amount !== "number" || !Number.isInteger(amount) || amount <= 0 || amount > 20) return undefined;
  return [{ name: MENU[MENU.length - 1]!.name, qty: amount }];
}
