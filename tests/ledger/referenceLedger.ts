/**
 * Independent reference model of the boltcard ledger.
 *
 * Written from the DOCUMENTED semantics — not by transcribing the SQL
 * handlers — in integer minor units, with plain data structures:
 *
 *   per card { lifecycle state, balance, journal of entries (id -> amount,
 *              voided?), withdrawn value, withdrawal claims and counter
 *              marks per key version, audited operator totals }
 *
 * Sources of the rules (rule → source):
 *   - a top-up adds to the balance; the balance is capped at MAX_BALANCE
 *       AGENTS.md "Key provenance", utils/constants.ts MAX_BALANCE
 *   - a charge / withdrawal settles only when balance >= amount, otherwise
 *     "Insufficient balance" (402)
 *       docs/OPERATOR-GUIDE.md "Handling Errors"
 *   - a rejected operation changes nothing
 *       campaign invariant list (C1 brief)
 *   - an LNURL withdrawal callback settles at most once per tap, and its
 *     claim is filed under the key version that authenticated the tap; the
 *     first callback wins even when it fails
 *       AGENTS.md "Witnessed semantics (2026-08-25)",
 *       docs/engineering-campaign/evidence/C/CLAIMS-LIFECYCLE.md ("What is
 *       stored")
 *   - nothing deletes a withdrawal claim or a counter mark. Every key
 *     version has its own claims and its own counter mark, so no
 *     activation, no other lifecycle transition and no state restore
 *     forgets one: the same counter under new keys is another claim, and a
 *     replay with the same keys stays refused for good
 *       docs/engineering-campaign/evidence/C/CLAIMS-LIFECYCLE.md ("C3e
 *       design" — it supersedes the clear-on-activation decision above it)
 *   - a void credits back the debit amount and applies at most once, only
 *     to POS charges, and only while the balance stays within MAX_BALANCE
 *       AGENTS.md (`voidTransaction`); the cap is enforced where the
 *       balance is written (balanceHandlers.ts handleVoid, unit C3h)
 *   - a refund is a CASH-OUT: it debits the card, a full refund leaves
 *     balance zero, and no refund may exceed the card balance
 *       README.md "Refund Desk — Cash out remaining balance",
 *       docs/OPERATOR-GUIDE.md "Refund Desk",
 *       docs/VENUE-DEPLOYMENT.md, and the reconciliation formula in
 *       handlers/reconciliationHandler.ts
 *       (outstandingBalance = topup - charge - refund + void)
 *   - a terminated or wipe-requested card is unusable until re-programmed
 *       docs/card-lifecycle-design.md (lifecycle graph),
 *       AGENTS.md card lifecycle, validateCardTap error texts
 *   - lifecycle transitions never reset or resurrect value; nothing in
 *     docs/card-lifecycle-design.md resets the balance
 *   - every accepted top-up / POS charge / refund / void feeds the audit
 *     log and the shift summary
 *       AGENTS.md (`recordAuditEvent`, `updateShiftSummary`)
 *   - an amount is a positive integer
 *       handler error texts ("Amount must be a positive integer"),
 *       docs/boltcard-protocol.md (amounts in integer millisatoshis)
 *   - the operator activation form changes the card config only: it never
 *     erases the withdrawal claims, the counter high-water mark or the
 *     lifecycle. Neither does the programming flow (unit C2d): delivering
 *     keys is no proof that the card holds them
 *       AGENTS.md "Witnessed semantics (2026-08-25)" (a settled tap stays
 *       claimed), docs/engineering-campaign/evidence/C/CLAIMS-LIFECYCLE.md
 *   - the operator activation form refuses (409) a card that was issued
 *     keys of a version above 1; otherwise it leaves ledger, lifecycle and
 *     claims untouched
 *       docs/engineering-campaign/evidence/C/ACTIVATION-FORM.md (C2R-4)
 *
 * KNOWN DIVERGENCES. Each one is a written FINDING
 * (docs/engineering-campaign/evidence/C/FINDING-<n>.md)
 * with a committed reproduction in tests/ledger/ledgerFindings.ts. The model
 * keeps the DOCUMENTED rule as its default and can "acknowledge" a finding
 * (`ack` constructor option): an acknowledged finding switches exactly one
 * rule to the behaviour the Worker currently exhibits, so the property run
 * can characterize today's code without the divergence being silent. The
 * property test runs in both modes: documented mode only through the
 * finding reproductions (which are expected to fail while the finding is
 * open), characterization mode everywhere else.
 *
 *   F1  refund credits the card instead of debiting it (no cash-out)
 *   F2  the LNURL-withdraw path ignores the lifecycle state (a terminated
 *       card can still withdraw through the callback; a wipe-requested card
 *       through step 1 and the callback)
 *   F3  terminate deletes the withdrawal claims, so the recorded callback
 *       of an already-settled tap settles a second time on the terminated
 *       card (with F2: a double withdrawal after termination; the recorded
 *       data is refused again once the card holds new keys)
 *   F5  non-integer amount strings are silently truncated instead of
 *       rejected ("5.5" → 5, "1e3" → 1)
 *   F6  a void reverses an LNURL withdrawal too (the void page lists
 *       withdrawals as voidable "charges"), crediting the card for value
 *       that already left it
 *   F7  the reconciliation shift summary is a non-atomic KV
 *       read-modify-write: concurrent audited operations overwrite each
 *       other's increment and the dashboard UNDER-reports (cross-card
 *       rule — characterized by {@link reconDeltaPossible}, not by a
 *       per-card model rule)
 *   F8  the operator state-restore endpoint binds the financial columns
 *       verbatim: a float, a text or an above-cap balance is imported and
 *       persists (float arithmetic, "text + n" coercion, charges that do
 *       not decrease a balance above 2^53) — operator-only path, no
 *       per-card model rule (the random sequences restore only genuine
 *       exports)
 *   F9  the operator activation form reset replay protection, erasing the
 *       withdrawal claims, so the recorded callback of a settled tap
 *       settled a second time on a live version-1 card (found by the
 *       independent review of unit C2; fixed) — no per-card model rule:
 *       the form changes neither ledger, lifecycle nor claims
 *
 * F2, F3, F5, F6, F7, F8 and F9 are CLOSED: their reproduction is a REGRESSION
 * test that asserts the documented rule directly and fails the moment the
 * Worker diverges again.
 *
 * The model never reads the Worker's answer to decide its own next state:
 * every operation returns a prediction ({@link Expect}) and mutates the
 * model iff it predicts acceptance.
 */

/** utils/constants.ts MAX_BALANCE — duplicated on purpose; a test pins the equality. */
export const MAX_BALANCE_DOCS = 2147483647;

/** utils/constants.ts VERSION_SCAN_RANGE — versions a key-delivered card may tap with. */
export const VERSION_SCAN_RANGE_DOCS = 10;

export type FindingId = "F1" | "F2" | "F3" | "F5" | "F6" | "F7" | "F8" | "F9";

/** F4 is not used: the number was retired before this unit landed. */
export const ALL_FINDINGS: readonly FindingId[] = ["F1", "F2", "F3", "F5", "F6", "F7", "F8", "F9"];

/**
 * The findings the per-card model can acknowledge through `ack` (each
 * switches exactly one model rule). F7, F8 and F9 are path findings: they
 * are characterized where they occur, not by a model rule.
 */
export const CARD_RULE_FINDINGS: readonly FindingId[] = ["F1"];

export type EntryKind = "topup" | "charge" | "withdrawal" | "refund" | "void";

/** Durable Object `card_state.state` values a provisioned card can take. */
export type Lifecycle = "keys_delivered" | "active" | "terminated" | "wipe_requested";

export interface LedgerEntry {
  /** Durable Object `transactions.id` (AUTOINCREMENT high-water mark). */
  id: number;
  kind: EntryKind;
  /** Signed minor units: positive = credit to the card, negative = debit. */
  amount: number;
  /** Id of the debit entry a void reverses; null otherwise. */
  reversesId: number | null;
  voided: boolean;
}

export interface AuditTotal {
  count: number;
  total: number;
}

/** Actions that reach the shift summary (`updateShiftSummary`). */
export type AuditAction = "topup" | "pos_charge" | "refund" | "void";

export type Audit = Record<AuditAction, AuditTotal>;

/** Operator session + CSRF + card possession, as the request carries them. */
export interface CardAuth {
  session: boolean;
  csrf: boolean;
  cmac: boolean;
}

export const AUTH_OK: CardAuth = { session: true, csrf: true, cmac: true };

/** Model prediction for one request. */
export type Expect =
  | { accept: true; skipped?: boolean }
  | { accept: false; status: number | "non-2xx"; why: string };

export function emptyAudit(): Audit {
  return {
    topup: { count: 0, total: 0 },
    pos_charge: { count: 0, total: 0 },
    refund: { count: 0, total: 0 },
    void: { count: 0, total: 0 },
  };
}

/**
 * Documented amount rule: a positive safe integer, as a JS integer or as a
 * plain decimal digit string with optional surrounding whitespace (leading
 * zeros allowed). Anything else — floats, signs, exponent or hex notation,
 * separators, trailing text, values above Number.MAX_SAFE_INTEGER,
 * non-strings — is invalid.
 */
export function parseAmountDocumented(raw: unknown): number | null {
  if (typeof raw === "number") {
    return Number.isSafeInteger(raw) && raw > 0 ? raw : null;
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (/^[0-9]+$/.test(trimmed)) {
      const n = Number(trimmed);
      return Number.isSafeInteger(n) && n > 0 ? n : null;
    }
  }
  return null;
}

export function isPositiveInteger(n: number): boolean {
  return Number.isInteger(n) && n > 0;
}

function reject(status: number | "non-2xx", why: string): Expect {
  return { accept: false, status, why };
}

const ACCEPT: Expect = { accept: true };

/** Deep-copyable model state, used by export/restore commands. */
export interface LedgerSnapshot {
  balance: number;
  lifecycle: Lifecycle;
  version: number;
  k2Version: number;
  entries: LedgerEntry[];
  withdrawn: number;
  /**
   * Tap counters with a claim at export time, whatever key version made it.
   * `/import-state` writes the `taps` rows back WITHOUT a version, so each
   * of them claims under every key version afterwards.
   */
  claimed: number[];
  /** `replay_state.last_counter` at export time: the global high-water mark. */
  globalMark: number | null;
  nextId: number;
}

/** Answer of the Durable Object's /record-tap. */
export type TapVerdict = { ok: true } | { ok: false; reason: "tap already claimed" | "counter replay detected" };

/** The claim and mark stores, for a comparison with the real Durable Object. */
export interface ClaimStores {
  /** `${keyVersion}:${counter}` — the rows of `tap_claims`. */
  filed: string[];
  /** Counters of the `taps` rows a restore wrote: claimed under every version. */
  restored: number[];
  /** `counter_marks`, as [keyVersion, mark] pairs, ascending by version. */
  marks: [number, number][];
  /** `replay_state.last_counter`. */
  globalMark: number | null;
}

export class ReferenceCardLedger {
  balance = 0;
  lifecycle: Lifecycle;
  /** latest_issued_version */
  version: number;
  /** Version whose K2 the server currently authenticates this card with. */
  k2Version: number;
  entries: LedgerEntry[] = [];
  /** Minor units settled through LNURL-withdraw callbacks. */
  withdrawn = 0;
  /**
   * Withdrawal claims filed through the tap routes (`tap_claims`), one per
   * key version and counter. Nothing deletes them: no activation, no other
   * lifecycle transition, no state restore (CLAIMS-LIFECYCLE.md, "C3e design").
   */
  private filedClaims = new Set<string>();
  /** Counters claimed by the `taps` rows the last restore wrote (no key version: they claim under every version). */
  private restoredClaims = new Set<number>();
  /** High-water mark of ONE key version (`counter_marks`). A version without an entry never tapped. */
  private marks = new Map<number, number>();
  /** `replay_state.last_counter`: the highest counter accepted under any key version. */
  private globalMark: number | null = null;
  /** Operator-audited totals (what the reconciliation dashboard sums). */
  audit: Audit = emptyAudit();
  private nextId = 1;
  private readonly ack: ReadonlySet<FindingId>;

  constructor(init: { version: number; ack?: readonly FindingId[]; lifecycle?: Lifecycle }) {
    this.version = init.version;
    this.k2Version = init.version;
    this.lifecycle = init.lifecycle ?? "keys_delivered";
    this.ack = new Set(init.ack ?? []);
  }

  acknowledges(id: FindingId): boolean {
    return this.ack.has(id);
  }

  snapshot(): LedgerSnapshot {
    return {
      balance: this.balance,
      lifecycle: this.lifecycle,
      version: this.version,
      k2Version: this.k2Version,
      entries: this.entries.map((e) => ({ ...e })),
      withdrawn: this.withdrawn,
      claimed: [...this.claimedCounters()].sort((a, b) => a - b),
      globalMark: this.globalMark,
      nextId: this.nextId,
    };
  }

  /**
   * POST /operator/cards/:uid/restore — the Durable Object tables are
   * replaced, except the two a restore does not know: `tap_claims` and
   * `counter_marks` are neither exported nor imported, so nothing filed is
   * forgotten. The `taps` rows come back without a version.
   */
  restore(s: LedgerSnapshot): void {
    this.balance = s.balance;
    this.lifecycle = s.lifecycle;
    this.version = s.version;
    this.k2Version = s.k2Version;
    this.entries = s.entries.map((e) => ({ ...e }));
    this.withdrawn = s.withdrawn;
    this.restoredClaims = new Set(s.claimed);
    this.globalMark = s.globalMark;
    // AUTOINCREMENT keeps its high-water mark across DELETE.
    const maxRestored = s.entries.reduce((m, e) => Math.max(m, e.id), 0);
    this.nextId = Math.max(this.nextId, maxRestored + 1);
  }

  // -------------------------------------------------------------------------
  // Withdrawal claims and counter marks — the Durable Object's own rules
  // (durableObjects/cardReplay/tapHandlers.ts), at the level of its routes.
  // -------------------------------------------------------------------------

  /** Whether a callback for `counter` is refused: under one key version, or under any (no version given). */
  isClaimed(counter: number, keyVersion?: number): boolean {
    if (keyVersion === undefined) return this.restoredClaims.has(counter) || this.anyFiled(counter);
    return this.restoredClaims.has(counter) || this.filedClaims.has(`${keyVersion}:${counter}`);
  }

  /** The four stores, for a comparison with the real Durable Object. */
  claimStores(): ClaimStores {
    return {
      filed: [...this.filedClaims].sort(),
      restored: [...this.restoredClaims].sort((a, b) => a - b),
      marks: [...this.marks.entries()].sort((a, b) => a[0] - b[0]),
      globalMark: this.globalMark,
    };
  }

  /**
   * POST /check, and /check-readonly with `readOnly`: accepted unless the
   * key version's mark is at or above the counter. Without a key version the
   * counter is compared with the global mark. An accepted /check raises the
   * mark; nothing here looks at claims (/check never did).
   */
  checkCounter(counter: number, keyVersion?: number, readOnly = false): { accepted: boolean } {
    const mark = keyVersion === undefined ? this.globalMark : (this.marks.get(keyVersion) ?? null);
    if (mark !== null && counter <= mark) return { accepted: false };
    if (!readOnly) {
      if (keyVersion === undefined) this.globalMark = counter;
      else this.raiseMark(keyVersion, counter);
    }
    return { accepted: true };
  }

  /**
   * POST /record-tap — the claim gate comes FIRST and is unconditional.
   * With a key version: a counter claimed under that version is refused even
   * when it would advance the mark; then the version's mark. Without one:
   * the global mark, then a claim under any version. An accepted request
   * raises the mark and files the claim.
   */
  recordTap(counter: number, keyVersion?: number): TapVerdict {
    if (keyVersion === undefined) {
      if (this.globalMark !== null && counter <= this.globalMark) return { ok: false, reason: "counter replay detected" };
      if (this.isClaimed(counter)) return { ok: false, reason: "tap already claimed" };
      this.globalMark = counter;
      this.filedClaims.add(`${this.k2Version}:${counter}`);
      return { ok: true };
    }
    if (this.isClaimed(counter, keyVersion)) return { ok: false, reason: "tap already claimed" };
    const mark = this.marks.get(keyVersion) ?? null;
    if (mark !== null && counter <= mark) return { ok: false, reason: "counter replay detected" };
    this.raiseMark(keyVersion, counter);
    this.filedClaims.add(`${keyVersion}:${counter}`);
    return { ok: true };
  }

  /**
   * POST /claim-tap — first callback wins: a counter already claimed is
   * refused, any other one is claimed here. With a key version the claim is
   * filed under it, otherwise under the card's current version. No mark moves.
   */
  claimTap(counter: number, keyVersion?: number): { ok: boolean } {
    if (this.isClaimed(counter, keyVersion)) return { ok: false };
    this.filedClaims.add(`${keyVersion ?? this.k2Version}:${counter}`);
    return { ok: true };
  }

  private anyFiled(counter: number): boolean {
    for (const key of this.filedClaims) {
      if (key.endsWith(`:${counter}`)) return true;
    }
    return false;
  }

  private claimedCounters(): Set<number> {
    const counters = new Set(this.restoredClaims);
    for (const key of this.filedClaims) counters.add(Number(key.slice(key.indexOf(":") + 1)));
    return counters;
  }

  /** `/check` and `/record-tap` on an accepted counter: the version's mark, and the global mark (it only moves up). */
  private raiseMark(keyVersion: number, counter: number): void {
    this.marks.set(keyVersion, counter);
    this.globalMark = Math.max(this.globalMark ?? 0, counter);
  }

  /** Id the next journal entry will get (AUTOINCREMENT high-water mark). */
  nextTransactionId(): number {
    return this.nextId;
  }

  /** Unvoided charges, oldest first — the documented void candidates. */
  unvoidedCharges(): LedgerEntry[] {
    return this.entries.filter((e) => e.kind === "charge" && !e.voided);
  }

  /**
   * Whether the Worker lets an operator void `e`. Documented rule, now
   * implemented in handlers/voidHandler.ts: a POS charge only. A POS charge
   * is typed at its write site by the `pos:` note prefix
   * (handlers/posChargeHandler.ts); every other debit — an LNURL withdrawal
   * (`Payment: <n> units`), an untyped legacy row — is refused with 400
   * before the Durable Object is called.
   */
  isVoidable(e: LedgerEntry): boolean {
    return !e.voided && e.amount < 0 && e.kind === "charge";
  }

  /**
   * What the void page lists (handleVoidTransactions): the LAST 20 journal
   * rows — not the last 20 charges — newest first, filtered to the rows
   * the Worker considers voidable (unvoided POS charges).
   */
  voidListing(): { id: number; amount: number }[] {
    return this.entries
      .slice(-20)
      .reverse()
      .filter((e) => this.isVoidable(e))
      .map((e) => ({ id: e.id, amount: e.amount }));
  }

  /** Sum of all journal entries — must equal {@link balance} at all times. */
  journalSum(): number {
    return this.entries.reduce((acc, e) => acc + e.amount, 0);
  }

  /**
   * The documented ledger identity over the model's own classification:
   * balance = top-ups - withdrawals - charges - refunds + voids. A refund is a
   * cash-out (negative entry) unless F1 is acknowledged, in which case the
   * Worker's credit (+entry) is summed with its own sign.
   *
   * Charges are GROSS: a voided charge stays in `charges` and is reversed by
   * its `voids` row (the Durable Object keeps the charge row, flagged
   * `voided_at`, and inserts a credit row `void:<id>` — balanceHandlers.ts
   * handleVoid; the reconciliation dashboard counts both as well). Skipping
   * the voided charge but keeping its void row double-counted the reversal.
   */
  documentedIdentity(): { topups: number; withdrawals: number; charges: number; refunds: number; voids: number; value: number } {
    let topups = 0;
    let withdrawals = 0;
    let charges = 0;
    let refunds = 0;
    let voids = 0;
    for (const e of this.entries) {
      if (e.kind === "topup") topups += e.amount;
      else if (e.kind === "withdrawal") withdrawals += -e.amount;
      else if (e.kind === "charge") charges += -e.amount;
      else if (e.kind === "refund") refunds += this.acknowledges("F1") ? e.amount : -e.amount;
      else if (e.kind === "void") voids += e.amount;
    }
    const value = this.acknowledges("F1")
      ? topups - withdrawals - charges + refunds + voids
      : topups - withdrawals - charges - refunds + voids;
    return { topups, withdrawals, charges, refunds, voids, value };
  }

  private usable(): boolean {
    return this.lifecycle === "active" || this.lifecycle === "keys_delivered";
  }

  /**
   * Card possession as the request proves it. A key-delivered card may tap
   * with any key version inside the version-scan range (it is activated at
   * the version it proves); every other state authenticates against the
   * stored K2 version only.
   */
  private tapProvesCard(cardVersion: number, auth: CardAuth): boolean {
    if (!auth.cmac) return false;
    if (this.lifecycle === "keys_delivered") {
      const low = Math.max(1, this.version - VERSION_SCAN_RANGE_DOCS);
      return cardVersion === 1 || (cardVersion >= low && cardVersion <= this.version);
    }
    return cardVersion === this.k2Version;
  }

  private authenticateTap(cardVersion: number): void {
    if (this.lifecycle === "keys_delivered") {
      this.lifecycle = "active";
      this.k2Version = cardVersion;
    }
  }

  private parseAmount(raw: unknown): number | null {
    return parseAmountDocumented(raw);
  }

  private push(kind: EntryKind, amount: number, reversesId: number | null = null): number {
    const id = this.nextId++;
    this.entries.push({ id, kind, amount, reversesId, voided: false });
    return id;
  }

  /**
   * Request-level gates of an operator endpoint, in the order a request
   * meets them: the operator middleware (session, then CSRF), the body
   * shape, then the card tap. Each returns null when the request passes it.
   *
   * `sessionGate` returns null when the request carries the operator
   * session and CSRF token.
   */
  private sessionGate(auth: CardAuth): Expect | null {
    if (!auth.session) return reject(302, "no operator session");
    if (!auth.csrf) return reject(403, "bad CSRF token");
    return null;
  }

  /** Documented amount shape: a string or a number (anything else is not an amount). */
  private shapeGate(rawAmount: unknown): Expect | null {
    if (typeof rawAmount !== "string" && typeof rawAmount !== "number") {
      return reject(400, "amount must be a string or a number");
    }
    return null;
  }

  /**
   * The card tap: lifecycle first, then possession (CMAC). Returns null when
   * the request is authenticated (activating a key-delivered card as a side
   * effect of the proven tap).
   *
   * `counter` is the tap counter of the request. When the caller states it,
   * the tap raises the counter mark of the key version that authenticated
   * it (the Durable Object's `/check`; replay enforcement against the mark
   * is off by default, so the answer does not depend on it). No activation
   * touches the claims: nothing is forgotten (CLAIMS-LIFECYCLE.md).
   */
  private cardGate(auth: CardAuth, cardVersion: number, counter?: number): Expect | null {
    if (this.lifecycle === "terminated") return reject(403, "card has been terminated");
    if (this.lifecycle === "wipe_requested") return reject(403, "card is pending wipe");
    if (!this.tapProvesCard(cardVersion, auth)) return reject(403, "card authentication failed");
    this.authenticateTap(cardVersion);
    if (counter !== undefined) this.checkCounter(counter, cardVersion);
    return null;
  }

  /**
   * POST /experimental/activate/form. The form writes version-1 fake-wallet
   * keys, so it refuses a card that was issued keys of a newer version
   * (409). An accepted submission changes the config only.
   */
  activationForm(auth: CardAuth): Expect {
    const session = this.sessionGate(auth);
    if (session) return session;
    if (this.version !== 1) return reject(409, "card was issued keys of a newer version");
    return ACCEPT;
  }

  /**
   * POST /operator/topup/apply. `counter` is the tap counter of the request
   * (optional: it moves the counter marks only, never the answer).
   */
  topup(rawAmount: unknown, auth: CardAuth, cardVersion: number, counter?: number): Expect {
    const session = this.sessionGate(auth);
    if (session) return session;
    const shape = this.shapeGate(rawAmount);
    if (shape) return shape;
    const gate = this.cardGate(auth, cardVersion, counter);
    if (gate) return gate;
    const amount = this.parseAmount(rawAmount);
    if (amount === null) return reject(400, "amount must be a positive integer");
    if (!Number.isSafeInteger(amount) || this.balance + amount > MAX_BALANCE_DOCS) {
      return reject("non-2xx", "balance would exceed maximum");
    }
    this.balance += amount;
    this.push("topup", amount);
    this.audit.topup.count += 1;
    this.audit.topup.total += amount;
    return ACCEPT;
  }

  /** POST /operator/pos/charge (free amount or menu based — the amount is the charged value) */
  charge(rawAmount: unknown, auth: CardAuth, cardVersion: number, counter?: number): Expect {
    const session = this.sessionGate(auth);
    if (session) return session;
    const shape = this.shapeGate(rawAmount);
    if (shape) return shape;
    const gate = this.cardGate(auth, cardVersion, counter);
    if (gate) return gate;
    const amount = this.parseAmount(rawAmount);
    if (amount === null) return reject(400, "amount must be a positive integer");
    if (this.balance < amount) return reject(402, "insufficient balance");
    this.balance -= amount;
    this.push("charge", -amount);
    this.audit.pos_charge.count += 1;
    this.audit.pos_charge.total += amount;
    return ACCEPT;
  }

  /**
   * GET /?p=..&c=.. — LNURL-withdraw request (step 1). No financial effect
   * and no claim: the Durable Object files an unclaimed `read` row. The
   * activation that proves new keys forgets nothing (CLAIMS-LIFECYCLE.md).
   * `counter`, when stated, raises the mark of the authenticating version.
   */
  withdrawTap(cardVersion: number, auth: Pick<CardAuth, "cmac">, counter?: number): Expect {
    if (this.lifecycle === "terminated") return reject(403, "card has been terminated");
    if (this.lifecycle === "wipe_requested") {
      return reject(403, "card is pending wipe");
    }
    if (!this.tapProvesCard(cardVersion, { session: true, csrf: true, cmac: auth.cmac })) {
      return reject(403, "card authentication failed");
    }
    this.authenticateTap(cardVersion);
    if (counter !== undefined) this.checkCounter(counter, cardVersion);
    return ACCEPT;
  }

  /**
   * GET /boltcards/api/v1/lnurl/cb/{p}?k1={c}&pr=..&amount=..
   * First callback wins — the tap is consumed whether it settles or fails.
   */
  withdrawCallback(
    cardVersion: number,
    counter: number,
    rawAmount: unknown,
    auth: Pick<CardAuth, "cmac">,
    opts: { hasPr?: boolean } = {},
  ): Expect {
    const hasExplicitAmount = rawAmount !== undefined && rawAmount !== "";
    if (!opts.hasPr && !hasExplicitAmount) {
      return reject(400, "missing pr or amount parameter");
    }
    if (!this.usable()) {
      return reject(403, this.lifecycle === "terminated" ? "card has been terminated" : "card is pending wipe");
    }
    if (!auth.cmac || cardVersion !== this.k2Version) return reject(403, "card authentication failed");
    const amount = this.parseAmount(rawAmount);
    if (amount === null) return reject(400, "invalid amount");
    // The claim gate, always and before any debit, under the key version
    // that authenticated the tap: /record-tap refuses a claimed counter
    // whether or not it would advance the mark, and only a counter that did
    // not advance falls through to /claim-tap, which refuses it just the
    // same (CLAIMS-LIFECYCLE.md, "What the callback checks, in order").
    if (!this.recordTap(counter, cardVersion).ok && !this.claimTap(counter, cardVersion).ok) {
      return reject(409, "tap already claimed");
    }
    if (this.balance < amount) return reject(402, "insufficient balance");
    this.balance -= amount;
    this.withdrawn += amount;
    this.push("withdrawal", -amount);
    return ACCEPT;
  }

  /** POST /operator/refund/apply — a cash-out: see the refund note in the file header. */
  refund(rawAmount: unknown | "full", auth: CardAuth, cardVersion: number, counter?: number): Expect {
    const session = this.sessionGate(auth);
    if (session) return session;
    if (rawAmount !== "full") {
      const shape = this.shapeGate(rawAmount);
      if (shape) return shape;
    }
    const gate = this.cardGate(auth, cardVersion, counter);
    if (gate) return gate;
    let value: number;
    if (rawAmount === "full") {
      // "Full refund with zero balance returns amount 0": a no-op in both modes
      // (no entry, no audit event).
      if (this.balance === 0) return ACCEPT;
      value = this.balance;
    } else {
      value = this.parseAmount(rawAmount) ?? -1;
      if (value <= 0) return reject(400, "amount must be a positive integer");
    }
    if (this.acknowledges("F1")) {
      if (this.balance + value > MAX_BALANCE_DOCS) return reject("non-2xx", "balance would exceed maximum");
      this.balance += value;
      this.push("refund", value);
    } else {
      if (value > this.balance) return reject(400, "cannot refund more than the card's balance");
      this.balance -= value;
      this.push("refund", -value);
    }
    this.audit.refund.count += 1;
    this.audit.refund.total += value;
    return ACCEPT;
  }

  /** POST /operator/void/apply */
  void(rawTxnId: unknown, auth: CardAuth, cardVersion: number, counter?: number): Expect {
    const session = this.sessionGate(auth);
    if (session) return session;
    // "Transaction ID must be a positive integer" — validated before the card.
    const txnId = parseAmountDocumented(rawTxnId);
    if (txnId === null) return reject(400, "transaction id must be a positive integer");
    const gate = this.cardGate(auth, cardVersion, counter);
    if (gate) return gate;
    const entry = this.entries.find((e) => e.id === txnId);
    if (!entry) return reject(400, "transaction not found");
    if (entry.voided) return reject(400, "transaction already voided");
    if (entry.amount >= 0) return reject(400, "only charges can be voided");
    if (!this.isVoidable(entry)) return reject(400, "only charges can be voided");
    // The reversal is a credit, so it meets the credit's cap: refused before
    // anything is written (unit C3h; C2b review follow-up 1). Until then a
    // void could lift the balance above MAX_BALANCE (NUMERIC-AUDIT.md O3).
    if (this.balance + -entry.amount > MAX_BALANCE_DOCS) return reject(400, "balance would exceed maximum");
    entry.voided = true;
    this.balance += -entry.amount;
    this.push("void", -entry.amount, entry.id);
    this.audit.void.count += 1;
    this.audit.void.total += -entry.amount;
    return ACCEPT;
  }

  /** POST /api/card/lock — cardholder self-service termination. */
  lock(auth: Pick<CardAuth, "cmac">, cardVersion: number): Expect {
    if (!auth.cmac || cardVersion !== this.k2Version) return reject(403, "card authentication failed");
    if (this.lifecycle === "terminated") return reject(400, "card is already terminated");
    if (this.lifecycle !== "active") {
      return reject(400, `card in '${this.lifecycle}' state cannot be terminated`);
    }
    this.terminate();
    return ACCEPT;
  }

  /** POST /api/card/reactivate — deliver new keys; the card must tap to activate. */
  reactivate(auth: Pick<CardAuth, "cmac">, cardVersion: number): Expect {
    if (!auth.cmac || cardVersion !== this.k2Version) return reject(403, "card authentication failed");
    if (this.lifecycle !== "terminated") return reject(400, "card is not terminated");
    this.deliverKeys();
    return ACCEPT;
  }

  /** POST /operator/cards/batch {action:"terminate"} */
  operatorTerminate(): Expect {
    if (this.lifecycle === "terminated") return { accept: true, skipped: true };
    this.terminate();
    return ACCEPT;
  }

  /** POST /operator/cards/batch {action:"wipe"} */
  wipe(): Expect {
    if (this.lifecycle !== "active" && this.lifecycle !== "keys_delivered") {
      return { accept: true, skipped: true };
    }
    this.lifecycle = "wipe_requested";
    return ACCEPT;
  }

  /** POST /operator/cards/batch {action:"activate"} */
  operatorActivate(): Expect {
    if (this.lifecycle !== "keys_delivered") return { accept: true, skipped: true };
    this.lifecycle = "active";
    return ACCEPT;
  }

  /** POST /operator/cards/batch {action:"reprovision"} */
  reprovision(): Expect {
    if (this.lifecycle !== "terminated") return { accept: true, skipped: true };
    this.deliverKeys();
    return ACCEPT;
  }

  private terminate(): void {
    this.lifecycle = "terminated";
  }

  private deliverKeys(): void {
    this.lifecycle = "keys_delivered";
    this.version += 1;
    this.k2Version = this.version;
  }
}

/**
 * F7 rule, kept in ONE labelled place: the reconciliation delta after
 * audited operations.
 *
 * Documented: the shift summary counts EVERY accepted top-up / charge /
 * refund / void, so the venue delta equals the model's audit exactly —
 * true for any delivery pattern. As implemented the summary is updated by
 * `updateShiftSummary` (utils/shiftSummary.ts) with a plain KV
 * get → mutate → put and KV has no compare-and-swap, so two operations
 * that overlap read the same summary and the later put drops the other's
 * increment. Concurrent delivery may therefore UNDER-report (never
 * over-report), by an amount that depends on scheduling.
 */
export function reconDeltaPossible(
  delta: Audit,
  model: Audit,
  concurrency: "serial" | "concurrent",
  ackF7: boolean,
): boolean {
  if (JSON.stringify(delta) === JSON.stringify(model)) return true;
  if (concurrency !== "concurrent" || !ackF7) return false;
  return (Object.keys(model) as (keyof Audit)[]).every((k) => {
    const d = delta[k];
    const m = model[k];
    // Under-reporting only: the surviving increments are a subset.
    return d.count >= Math.min(1, m.count) && d.count <= m.count && d.total >= Math.min(1, m.count) && d.total <= m.total;
  });
}

/** Rendering helper for failure messages. */
export function formatEntries(entries: LedgerEntry[]): string {
  return (
    entries.map((e) => `#${e.id} ${e.kind} ${e.amount}${e.voided ? " [voided]" : ""}`).join(" | ") || "(empty)"
  );
}
