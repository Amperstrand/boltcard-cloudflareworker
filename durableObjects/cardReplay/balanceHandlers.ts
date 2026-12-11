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

export async function handleDebit(sql: SqlStorage, request: Request): Promise<Response> {
  const body = await parseJsonBody<DebitPayload>(request);
  if (body === null) {
    return invalidJsonBodyResponse();
  }
  const { counter, amount, note } = body;
  if (!Number.isInteger(amount) || amount <= 0) {
    return Response.json({ ok: false, reason: "Amount must be a positive integer" }, { status: 400 });
  }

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
    `INSERT INTO transactions (counter, amount, balance_after, created_at, note)
     VALUES (?, ?, ?, ?, ?)
     RETURNING id, amount, balance_after, created_at`,
    Number.isInteger(counter) ? counter : null,
    -amount,
    newBalance,
    createdAt,
    note || null
  ).toArray();

  return Response.json({ ok: true, balance: newBalance, transaction: rows[0] });
}

export async function handleCredit(sql: SqlStorage, request: Request): Promise<Response> {
  const body = await parseJsonBody<CreditPayload>(request);
  if (body === null) {
    return invalidJsonBodyResponse();
  }
  const { amount, note } = body;
  if (!Number.isInteger(amount) || amount <= 0) {
    return Response.json({ ok: false, reason: "Amount must be a positive integer" }, { status: 400 });
  }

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
    `INSERT INTO transactions (counter, amount, balance_after, created_at, note)
     VALUES (NULL, ?, ?, ?, ?)
     RETURNING id, amount, balance_after, created_at`,
    amount,
    actualBalance,
    createdAt,
    note || null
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

  // Only debits (negative amounts) represent charges that can be voided
  const amount = txn.amount as number;
  if (amount >= 0) {
    return Response.json({ ok: false, reason: "Can only void charges (debits)" }, { status: 400 });
  }

  const voidAmount = Math.abs(amount);
  const currentBalance: number = getCurrentBalance(sql);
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

export function handleReset(sql: SqlStorage): Response {
  sql.exec("DELETE FROM taps");
  sql.exec("DELETE FROM k1_challenges");
  sql.exec("DELETE FROM replay_state WHERE singleton = 1");
  return Response.json({ reset: true });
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
  const rows = sql.exec(
    `SELECT balance FROM card_state WHERE singleton = 1`
  ).toArray();
  return (rows[0]?.balance as number) ?? 0;
}

function ensureCardStateRow(sql: SqlStorage, balance: number = 0): void {
  sql.exec(
    `INSERT INTO card_state (singleton, balance)
     VALUES (1, ?)
     ON CONFLICT(singleton) DO NOTHING`,
    balance
  );
}
