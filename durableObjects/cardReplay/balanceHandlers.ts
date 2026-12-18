import type { CreditPayload, DebitPayload } from "./types.js";
import { nowSec } from "./types.js";
import { invalidJsonBodyResponse, parseJsonBody } from "./bodyParse.js";
import { CARD_STATE, MAX_BALANCE, canWithdraw } from "../../utils/constants.js";

/**
 * Lifecycle gate shared by /credit and /debit (FAULT-FINDING-6a). The handler
 * checks the card state before it calls the Durable Object; this is the same
 * allow-list (canWithdraw) enforced where the balance is actually written, so a
 * card terminated between the two still cannot be debited or credited. A card
 * without a card_state row is `new`.
 */
export function lifecycleRefusal(state: string | null | undefined): Response | null {
  const cardStateName = state ?? CARD_STATE.NEW;
  if (canWithdraw(cardStateName)) return null;
  if (cardStateName === CARD_STATE.TERMINATED) {
    return Response.json({ ok: false, reason: "Card has been terminated. Re-activate to use." }, { status: 403 });
  }
  if (cardStateName === CARD_STATE.WIPE_REQUESTED) {
    return Response.json({ ok: false, reason: "Card is pending wipe. Complete wipe and re-activate to use." }, { status: 403 });
  }
  return Response.json({ ok: false, reason: "Card is not available for this operation." }, { status: 403 });
}

function getCardLifecycleState(sql: SqlStorage): string | null {
  const rows = sql.exec(`SELECT state FROM card_state WHERE singleton = 1`).toArray();
  return (rows[0]?.state as string | undefined) ?? null;
}

/** Longest idempotency key the Durable Object accepts (the page sends a UUID). */
export const MAX_IDEMPOTENCY_KEY_LENGTH = 128;

/** The columns `/credit` and `/debit` return for the transaction they wrote. */
export interface AppliedTransaction {
  id: number;
  amount: number;
  balance_after: number;
  created_at: number;
}

/**
 * Payment-intent replay (FAULT-FINDING-2, PAYMENT-INTENTS.md §1).
 *
 * `original` is the transaction that already carries the key (none when the
 * key is new) and `signedAmount` the operation the request asks for now, signed
 * like a journal entry. Returns:
 *   - null when there is no key (today's behaviour, byte for byte) or the key
 *     is new — the caller applies the operation;
 *   - 400 when the key is present but not a 1..128 character string — the
 *     operation is refused rather than applied unprotected;
 *   - 409 when the key already names a different operation (other amount or
 *     direction) — nothing is applied;
 *   - 200 with the ORIGINAL result plus `idempotentReplay: true` when the key
 *     names this very operation — nothing is applied a second time.
 *
 * Refusals record no key (a refused operation changes nothing, so a retry is
 * re-evaluated); only applied operations reach this lookup as `original`.
 * Exported so the unit-test mirror answers with the real handler's own logic.
 */
export function idempotentReplayResponse(
  original: AppliedTransaction | undefined,
  rawKey: unknown,
  signedAmount: number
): Response | null {
  if (rawKey === undefined || rawKey === null) return null;
  if (typeof rawKey !== "string" || rawKey.length === 0 || rawKey.length > MAX_IDEMPOTENCY_KEY_LENGTH) {
    return Response.json({ ok: false, reason: "Invalid idempotency key" }, { status: 400 });
  }
  if (!original) return null;
  if (original.amount !== signedAmount) {
    return Response.json({ ok: false, reason: "Idempotency key already used for a different operation" }, { status: 409 });
  }
  return Response.json({
    ok: true,
    balance: original.balance_after,
    transaction: {
      id: original.id,
      amount: original.amount,
      balance_after: original.balance_after,
      created_at: original.created_at,
    },
    idempotentReplay: true,
  });
}

/** The key to store on the row being written: a valid key, else null (exported for the unit-test mirror). */
export function storedIdempotencyKey(rawKey: unknown): string | null {
  return typeof rawKey === "string" && rawKey.length > 0 && rawKey.length <= MAX_IDEMPOTENCY_KEY_LENGTH ? rawKey : null;
}

function appliedTransactionByKey(sql: SqlStorage, rawKey: unknown): AppliedTransaction | undefined {
  const rows = sql.exec(
    `SELECT id, amount, balance_after, created_at FROM transactions WHERE idempotency_key = ?`,
    rawKey
  ).toArray();
  return rows[0] as AppliedTransaction | undefined;
}

export async function handleDebit(sql: SqlStorage, request: Request): Promise<Response> {
  const body = await parseJsonBody<DebitPayload>(request);
  if (body === null) {
    return invalidJsonBodyResponse();
  }
  const { counter, amount, note, idempotencyKey } = body;
  if (!Number.isInteger(amount) || amount <= 0) {
    return Response.json({ ok: false, reason: "Amount must be a positive integer" }, { status: 400 });
  }

  // Before the lifecycle and balance checks: a retry is answered with the
  // original result even when the balance has moved on, or the card has been
  // terminated, since — the replay reports an operation that is already done.
  const replay = idempotentReplayResponse(
    idempotencyKey === undefined || idempotencyKey === null ? undefined : appliedTransactionByKey(sql, idempotencyKey),
    idempotencyKey,
    -amount
  );
  if (replay) return replay;

  const refused = lifecycleRefusal(getCardLifecycleState(sql));
  if (refused) return refused;

  const currentBalance: number = getCurrentBalance(sql);
  if (currentBalance < amount) {
    return Response.json({ ok: false, reason: "Insufficient balance", balance: currentBalance }, { status: 400 });
  }

  const newBalance = currentBalance - amount;
  const createdAt = nowSec();

  ensureCardStateRow(sql, currentBalance);
  sql.exec(
    `UPDATE card_state SET balance = ? WHERE singleton = 1 AND balance >= ?`,
    newBalance, amount
  );

  const rows = sql.exec(
    `INSERT INTO transactions (counter, amount, balance_after, created_at, note, idempotency_key)
     VALUES (?, ?, ?, ?, ?, ?)
     RETURNING id, amount, balance_after, created_at`,
    Number.isInteger(counter) ? counter : null,
    -amount,
    newBalance,
    createdAt,
    note || null,
    storedIdempotencyKey(idempotencyKey)
  ).toArray();

  return Response.json({ ok: true, balance: newBalance, transaction: rows[0] });
}

export async function handleCredit(sql: SqlStorage, request: Request): Promise<Response> {
  const body = await parseJsonBody<CreditPayload>(request);
  if (body === null) {
    return invalidJsonBodyResponse();
  }
  const { amount, note, idempotencyKey } = body;
  if (!Number.isInteger(amount) || amount <= 0) {
    return Response.json({ ok: false, reason: "Amount must be a positive integer" }, { status: 400 });
  }

  // Before the lifecycle and balance checks — see handleDebit.
  const replay = idempotentReplayResponse(
    idempotencyKey === undefined || idempotencyKey === null ? undefined : appliedTransactionByKey(sql, idempotencyKey),
    idempotencyKey,
    amount
  );
  if (replay) return replay;

  const refused = lifecycleRefusal(getCardLifecycleState(sql));
  if (refused) return refused;

  const currentBalance: number = getCurrentBalance(sql);
  if (currentBalance + amount > MAX_BALANCE) {
    return Response.json({ ok: false, reason: "Balance would exceed maximum", balance: currentBalance }, { status: 400 });
  }
  const newBalance = currentBalance + amount;
  const createdAt = nowSec();

  ensureCardStateRow(sql, currentBalance);
  sql.exec(
    `UPDATE card_state SET balance = balance + ? WHERE singleton = 1`,
    amount
  );

  const balanceRows = sql.exec(
    `SELECT balance FROM card_state WHERE singleton = 1`
  ).toArray();
  const actualBalance = (balanceRows[0]?.balance as number) ?? newBalance;

  const txnRows = sql.exec(
    `INSERT INTO transactions (counter, amount, balance_after, created_at, note, idempotency_key)
     VALUES (NULL, ?, ?, ?, ?, ?)
     RETURNING id, amount, balance_after, created_at`,
    amount,
    actualBalance,
    createdAt,
    note || null,
    storedIdempotencyKey(idempotencyKey)
  ).toArray();

  return Response.json({ ok: true, balance: actualBalance, transaction: txnRows[0] });
}

export async function handleVoid(sql: SqlStorage, request: Request): Promise<Response> {
  const body = await parseJsonBody<{ transactionId: number }>(request);
  if (body === null) {
    return invalidJsonBodyResponse();
  }
  const { transactionId } = body;

  const rows = sql.exec(
    `SELECT id, amount, balance_after, voided_at, note FROM transactions WHERE id = ?`,
    transactionId
  ).toArray();

  if (rows.length === 0) {
    return Response.json({ ok: false, reason: "Transaction not found" }, { status: 404 });
  }

  const txn = rows[0]!;

  if (txn.voided_at) {
    return Response.json({ ok: false, reason: "Transaction already voided" }, { status: 400 });
  }

  // Only a POS charge can be voided: a negative amount whose note carries
  // the `pos:` prefix (handlers/posChargeHandler.ts). This is the route's
  // predicate (handlers/voidHandler.ts isPosChargeTransaction), enforced
  // again where the balance is written so it holds for every caller of this
  // route: an LNURL withdrawal (`Payment: <n> units`) and an untyped legacy
  // row are refused, with the reason the route answers.
  const amount = txn.amount as number;
  const note = txn.note;
  if (!(amount < 0 && typeof note === "string" && note.startsWith("pos:"))) {
    return Response.json({ ok: false, reason: "Only POS charges can be voided" }, { status: 400 });
  }

  const voidAmount = Math.abs(amount);
  const currentBalance: number = getCurrentBalance(sql);
  // The reversal is a credit, so it meets the credit's cap (handleCredit):
  // refused before anything is written.
  if (currentBalance + voidAmount > MAX_BALANCE) {
    return Response.json({ ok: false, reason: "Balance would exceed maximum", balance: currentBalance }, { status: 400 });
  }
  const newBalance = currentBalance + voidAmount;
  const createdAt = nowSec();

  sql.exec(`UPDATE transactions SET voided_at = ? WHERE id = ?`, createdAt, transactionId);

  ensureCardStateRow(sql, currentBalance);
  sql.exec(`UPDATE card_state SET balance = ? WHERE singleton = 1`, newBalance);

  const voidRows = sql.exec(
    `INSERT INTO transactions (counter, amount, balance_after, created_at, note)
     VALUES (NULL, ?, ?, ?, ?)
     RETURNING id, amount, balance_after, created_at`,
    voidAmount,
    newBalance,
    createdAt,
    `void:${transactionId}`
  ).toArray();

  return Response.json({
    ok: true,
    balance: newBalance,
    voidedTransaction: { id: txn.id, amount: txn.amount, balance_after: txn.balance_after, note: txn.note },
    newTransaction: voidRows[0],
  });
}

export function handleGetBalance(sql: SqlStorage): Response {
  return Response.json({ balance: getCurrentBalance(sql) });
}

/**
 * The card's balance row, or null when this Durable Object holds no
 * `card_state` row. The HTTP route (`GET /balance`, through
 * `getCurrentBalance`) and the typed RPC method (`getBalanceRpc`) both answer
 * from this one read, so the two transports cannot drift apart.
 *
 * A row's balance is read as it is stored: the column is `NOT NULL DEFAULT 0`
 * (`schema.ts`), so there is no null to default here, and no branch for one.
 */
export function readBalanceRow(sql: SqlStorage): { balance: number } | null {
  const rows = sql.exec(
    `SELECT balance FROM card_state WHERE singleton = 1`
  ).toArray();
  const row = rows[0];
  return row === undefined ? null : { balance: row.balance as number };
}

export function handleListTransactions(sql: SqlStorage, url: URL): Response {
  const requestedLimit = parseInt(url.searchParams.get("limit") || "50", 10);
  const limit = Number.isFinite(requestedLimit)
    ? Math.max(1, Math.min(requestedLimit, 200))
    : 50;

  const transactions = sql.exec(
    `SELECT * FROM transactions ORDER BY id DESC LIMIT ?`,
    limit
  ).toArray();

  return Response.json({ transactions });
}

function getCurrentBalance(sql: SqlStorage): number {
  return readBalanceRow(sql)?.balance ?? 0;
}

function ensureCardStateRow(sql: SqlStorage, balance: number = 0): void {
  sql.exec(
    `INSERT INTO card_state (singleton, balance)
     VALUES (1, ?)
     ON CONFLICT(singleton) DO NOTHING`,
    balance
  );
}
