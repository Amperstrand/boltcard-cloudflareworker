import type { CheckCounterPayload, ClaimTapNoBolt11Payload, ClaimTapPayload, DoCardStateRow, FindSettledInvoicePayload, RecordReadPayload, RecordTapPayload } from "./types.js";
import { nowSec } from "./types.js";
import { invalidJsonBodyResponse, parseJsonBody } from "./bodyParse.js";

// `unknown` (FAULT-FINDING-3): the payment request was sent and no usable
// answer came back — the payment may or may not have been made. NON-terminal:
// it is never produced for a request that was refused or never sent.
const VALID_TAP_STATUSES = ["read", "pending", "paying", "completed", "failed", "expired", "unknown"];

// ---------------------------------------------------------------------------
// Claims and counter marks carry their key version (C3e,
// docs/engineering-campaign/evidence/C/CLAIMS-LIFECYCLE.md)
//
//   tap_claims     one withdrawal claim per (key_version, counter); nothing
//                  deletes it. Claimed = status is not 'read' or bolt11 set.
//   counter_marks  the counter high-water mark of ONE key version.
//   replay_state   the global mark: the highest counter under any version.
//
// A request that states `keyVersion` is checked against that version alone.
// A request without one is answered as before this change — against the
// global mark — and is refused by a claim under ANY version, so a caller
// that does not say which keys authenticated it never gets a fresh view.
// ---------------------------------------------------------------------------

const CLAIMED = "(bolt11 IS NOT NULL OR status != 'read')";

/** A row of `tap_claims` (or of `taps`): `bolt11`, `status`, `amount_msat`. */
type ClaimRow = Record<string, SqlStorageValue>;

function validKeyVersion(keyVersion: unknown): boolean {
  return keyVersion === undefined || (Number.isInteger(keyVersion) && (keyVersion as number) > 0);
}

/** The version a request without one is filed under: the card's current one. */
function currentKeyVersion(sql: SqlStorage): number {
  const row = sql
    .exec(`SELECT active_version, latest_issued_version FROM card_state WHERE singleton = 1`)
    .toArray()[0] as { active_version: number | null; latest_issued_version: number } | undefined;
  return row?.active_version || row?.latest_issued_version || 1;
}

function versionMark(sql: SqlStorage, keyVersion: number): number | null {
  const row = sql
    .exec(`SELECT last_counter FROM counter_marks WHERE key_version = ?`, keyVersion)
    .toArray()[0] as { last_counter: number } | undefined;
  return row ? Number(row.last_counter) : null;
}

/** Raises the global mark — the highest counter seen under any version. It only moves up. */
function raiseGlobalMark(sql: SqlStorage, counterValue: number): void {
  sql.exec(
    `
      INSERT INTO replay_state (singleton, last_counter)
      VALUES (1, ?)
      ON CONFLICT(singleton) DO UPDATE SET
        last_counter = excluded.last_counter
      WHERE replay_state.last_counter < excluded.last_counter
    `,
    counterValue
  );
}

/**
 * The claim filed for a counter. With a key version: that version's claim.
 * Without: the claim of any version.
 *
 * A `taps` row counts as well — the table held the claims before they were
 * filed per version. A row with no key version (one restored by
 * /import-state) counts for every version; a row with one counts for that
 * version (a row from before the upgrade, filed under the card's version).
 */
function findClaim(sql: SqlStorage, keyVersion: number | null, counter: number): ClaimRow | null {
  const scoped =
    keyVersion === null
      ? sql
          .exec(
            `SELECT bolt11, status, amount_msat FROM tap_claims WHERE counter = ? AND ${CLAIMED} ORDER BY updated_at, key_version LIMIT 1`,
            counter
          )
          .toArray()
      : sql
          .exec(
            `SELECT bolt11, status, amount_msat FROM tap_claims WHERE key_version = ? AND counter = ? AND ${CLAIMED}`,
            keyVersion,
            counter
          )
          .toArray();
  if (scoped.length > 0) {
    return scoped[0] as ClaimRow;
  }
  const legacy =
    keyVersion === null
      ? sql.exec(`SELECT bolt11, status, amount_msat FROM taps WHERE counter = ? AND ${CLAIMED}`, counter).toArray()
      : sql
          .exec(
            `SELECT bolt11, status, amount_msat FROM taps WHERE counter = ? AND (key_version IS NULL OR key_version = ?) AND ${CLAIMED}`,
            counter,
            keyVersion
          )
          .toArray();
  return (legacy[0] as ClaimRow | undefined) ?? null;
}

function writeClaim(
  sql: SqlStorage,
  keyVersion: number,
  counter: number,
  status: string,
  bolt11: string | null,
  amountMsat: number | null
): void {
  const now = nowSec();
  sql.exec(
    `INSERT INTO tap_claims (key_version, counter, bolt11, status, amount_msat, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(key_version, counter) DO UPDATE SET
       bolt11 = excluded.bolt11, status = excluded.status,
       amount_msat = COALESCE(excluded.amount_msat, tap_claims.amount_msat), updated_at = excluded.updated_at`,
    keyVersion,
    counter,
    bolt11,
    status,
    amountMsat,
    now,
    now
  );
}

/** The `taps` row of a counter records the newest claim on it — the table keeps one row per counter. */
function writeTapRow(
  sql: SqlStorage,
  counter: number,
  status: string,
  bolt11: string | null,
  amountMsat: number | null,
  userAgent: string | null,
  requestUrl: string | null,
  keyVersion: number
): void {
  const now = nowSec();
  sql.exec(
    `INSERT INTO taps (counter, bolt11, status, amount_msat, user_agent, request_url, created_at, updated_at, key_version)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(counter) DO UPDATE SET
       bolt11 = excluded.bolt11, status = excluded.status, amount_msat = excluded.amount_msat,
       user_agent = excluded.user_agent, request_url = excluded.request_url,
       payment_hash = NULL, transmitted = NULL,
       created_at = excluded.created_at, updated_at = excluded.updated_at, key_version = excluded.key_version`,
    counter,
    bolt11,
    status,
    amountMsat,
    userAgent,
    requestUrl,
    now,
    now,
    keyVersion
  );
}

function counterReplay(lastCounter: number | null): Response {
  return Response.json(
    { accepted: false, reason: "Counter replay detected — tap rejected", lastCounter },
    { status: 409 }
  );
}

/** /check and /check-readonly for one key version. */
function checkVersionedCounter(sql: SqlStorage, keyVersion: number, counterValue: number, readOnly: boolean): Response {
  const lastCounter = versionMark(sql, keyVersion);
  if (lastCounter !== null && counterValue <= lastCounter) {
    return counterReplay(lastCounter);
  }
  if (!readOnly) {
    sql.exec(
      `INSERT INTO counter_marks (key_version, last_counter) VALUES (?, ?)
       ON CONFLICT(key_version) DO UPDATE SET last_counter = excluded.last_counter`,
      keyVersion,
      counterValue
    );
    raiseGlobalMark(sql, counterValue);
    return Response.json({ accepted: true, lastCounter: counterValue });
  }
  return Response.json({ accepted: true, lastCounter });
}

/**
 * /record-tap for one key version. The claim gate comes FIRST and is
 * unconditional (C2d review M1): a counter that is already claimed under
 * this version is refused even when it would advance the mark.
 */
function recordVersionedTap(
  sql: SqlStorage,
  keyVersion: number,
  counterValue: number,
  bolt11: string | null | undefined,
  amountMsat: number | null | undefined,
  userAgent: string | null | undefined,
  requestUrl: string | undefined
): Response {
  const lastCounter = versionMark(sql, keyVersion);
  if (findClaim(sql, keyVersion, counterValue)) {
    return Response.json({ accepted: false, reason: "Tap already claimed", lastCounter }, { status: 409 });
  }
  if (lastCounter !== null && counterValue <= lastCounter) {
    return counterReplay(lastCounter);
  }
  sql.exec(
    `INSERT INTO counter_marks (key_version, last_counter) VALUES (?, ?)
     ON CONFLICT(key_version) DO UPDATE SET last_counter = excluded.last_counter`,
    keyVersion,
    counterValue
  );
  raiseGlobalMark(sql, counterValue);
  writeClaim(sql, keyVersion, counterValue, "pending", bolt11 || null, amountMsat || null);
  writeTapRow(sql, counterValue, "pending", bolt11 || null, amountMsat || null, userAgent || null, requestUrl || null, keyVersion);
  return Response.json({ accepted: true, lastCounter: counterValue, tapRecorded: true });
}

/** /claim-tap for one key version: first callback wins. */
function claimVersionedTap(
  sql: SqlStorage,
  keyVersion: number,
  counter: number,
  bolt11: string | null | undefined,
  amountMsat: number | null | undefined
): Response {
  const claimed = findClaim(sql, keyVersion, counter);
  if (claimed) {
    return Response.json(
      { claimed: false, reason: "Tap already claimed", ...(claimed.bolt11 ? { bolt11: claimed.bolt11 } : {}) },
      { status: 409 }
    );
  }
  const now = nowSec();
  const fromRead = sql
    .exec(
      `UPDATE tap_claims SET bolt11 = ?, amount_msat = COALESCE(?, amount_msat), status = 'paying', updated_at = ?
       WHERE key_version = ? AND counter = ? AND bolt11 IS NULL AND status = 'read'
       RETURNING counter`,
      bolt11 || null,
      amountMsat ?? null,
      now,
      keyVersion,
      counter
    ).toArray();
  if (fromRead.length === 0) {
    writeClaim(sql, keyVersion, counter, "pending", bolt11 || null, amountMsat ?? null);
  }
  // The settlement record is keyed by counter alone: this claim now owns the row.
  sql.exec(
    `INSERT INTO taps (counter, bolt11, status, amount_msat, created_at, updated_at, key_version)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(counter) DO UPDATE SET
       bolt11 = excluded.bolt11, status = excluded.status,
       amount_msat = COALESCE(excluded.amount_msat, taps.amount_msat),
       updated_at = excluded.updated_at, key_version = excluded.key_version`,
    counter,
    bolt11 || null,
    fromRead.length > 0 ? "paying" : "pending",
    amountMsat ?? null,
    now,
    now,
    keyVersion
  );
  return Response.json({ claimed: true });
}

export async function handleCheck(sql: SqlStorage, request: Request, readOnly: boolean): Promise<Response> {
  const body = await parseJsonBody<CheckCounterPayload>(request);
  if (body === null) {
    return invalidJsonBodyResponse();
  }
  const { counterValue, keyVersion } = body;
  if (!Number.isInteger(counterValue) || counterValue < 0) {
    return Response.json({ accepted: false, reason: "Invalid counter value" }, { status: 400 });
  }
  if (!validKeyVersion(keyVersion)) {
    return Response.json({ accepted: false, reason: "Invalid key version" }, { status: 400 });
  }
  if (keyVersion !== undefined) {
    return checkVersionedCounter(sql, keyVersion, counterValue, readOnly);
  }

  if (readOnly) {
    const existing = sql.exec(
      "SELECT last_counter FROM replay_state WHERE singleton = 1"
    ).toArray();
    const lastCounter: number | null = (existing[0]?.last_counter as number) ?? null;

    if (lastCounter !== null && counterValue <= lastCounter) {
      return Response.json(
        { accepted: false, reason: "Counter replay detected — tap rejected", lastCounter },
        { status: 409 }
      );
    }
    return Response.json({ accepted: true, lastCounter });
  }

  const updated = sql.exec(
    `
      INSERT INTO replay_state (singleton, last_counter)
      VALUES (1, ?)
      ON CONFLICT(singleton) DO UPDATE SET
        last_counter = excluded.last_counter
      WHERE replay_state.last_counter < excluded.last_counter
      RETURNING last_counter
    `,
    counterValue
  ).toArray();

  if (updated.length === 1) {
    return Response.json({ accepted: true, lastCounter: updated[0]!.last_counter as number });
  }

  const existing = sql.exec(
    "SELECT last_counter FROM replay_state WHERE singleton = 1"
  ).toArray();
  const lastCounter: number | null = (existing[0]?.last_counter as number) ?? null;

  return Response.json(
    { accepted: false, reason: "Counter replay detected — tap rejected", lastCounter },
    { status: 409 }
  );
}

export async function handleRecordTap(sql: SqlStorage, request: Request): Promise<Response> {
  const body = await parseJsonBody<RecordTapPayload>(request);
  if (body === null) {
    return invalidJsonBodyResponse();
  }
  const { counterValue, bolt11, amountMsat, userAgent, requestUrl, keyVersion } = body;
  if (!Number.isInteger(counterValue) || counterValue < 0) {
    return Response.json({ accepted: false, reason: "Invalid counter value" }, { status: 400 });
  }
  if (!validKeyVersion(keyVersion)) {
    return Response.json({ accepted: false, reason: "Invalid key version" }, { status: 400 });
  }
  if (keyVersion !== undefined) {
    return recordVersionedTap(sql, keyVersion, counterValue, bolt11, amountMsat, userAgent, requestUrl);
  }

  // Without a key version: the global mark, then the claim gate. Both are
  // read before anything is written, so a refused request changes nothing.
  const existing = sql.exec(
    "SELECT last_counter FROM replay_state WHERE singleton = 1"
  ).toArray();
  const lastCounter: number | null = (existing[0]?.last_counter as number) ?? null;

  if (lastCounter !== null && counterValue <= lastCounter) {
    return counterReplay(lastCounter);
  }
  if (findClaim(sql, null, counterValue)) {
    return Response.json(
      { accepted: false, reason: "Tap already claimed", lastCounter },
      { status: 409 }
    );
  }

  raiseGlobalMark(sql, counterValue);
  const claimVersion = currentKeyVersion(sql);
  writeClaim(sql, claimVersion, counterValue, "pending", bolt11 || null, amountMsat || null);
  writeTapRow(sql, counterValue, "pending", bolt11 || null, amountMsat || null, userAgent || null, requestUrl || null, claimVersion);

  return Response.json({ accepted: true, lastCounter: counterValue, tapRecorded: true });
}

export async function handleRecordRead(sql: SqlStorage, request: Request): Promise<Response> {
  const body = await parseJsonBody<RecordReadPayload>(request);
  if (body === null) {
    return invalidJsonBodyResponse();
  }
  const { counterValue, userAgent, requestUrl, keyVersion } = body;
  if (!validKeyVersion(keyVersion)) {
    return Response.json({ recorded: false, reason: "Invalid key version" }, { status: 400 });
  }
  const counter: number = (Number.isInteger(counterValue) && counterValue >= 0)
    ? counterValue
    : Date.now();
  const claimVersion = keyVersion ?? currentKeyVersion(sql);

  const now = nowSec();
  sql.exec(
    `INSERT OR IGNORE INTO taps (counter, bolt11, status, amount_msat, user_agent, request_url, created_at, updated_at, key_version)
     VALUES (?, NULL, 'read', NULL, ?, ?, ?, ?, ?)`,
    counter,
    userAgent || null,
    requestUrl || null,
    now,
    now,
    claimVersion
  );
  // The withdraw request files an unclaimed row under its key version. A
  // claimed row is never touched: the first callback's claim stands.
  sql.exec(
    `INSERT OR IGNORE INTO tap_claims (key_version, counter, bolt11, status, amount_msat, created_at, updated_at)
     VALUES (?, ?, NULL, 'read', NULL, ?, ?)`,
    claimVersion,
    counter,
    now,
    now
  );

  return Response.json({ recorded: true });
}

export async function handleUpdateTapStatus(sql: SqlStorage, request: Request): Promise<Response> {
  const body = await parseJsonBody<ClaimTapPayload>(request);
  if (body === null) {
    return invalidJsonBodyResponse();
  }
  const { counter, status, bolt11, amountMsat } = body;
  if (counter == null || !status) {
    return Response.json({ error: "Missing counter or status" }, { status: 400 });
  }

  if (!VALID_TAP_STATUSES.includes(status)) {
    return Response.json({ error: `Invalid status: ${status}` }, { status: 400 });
  }

  const now = nowSec();
  const updated = sql.exec(
    `UPDATE taps SET status = ?, updated_at = ?, bolt11 = COALESCE(?, bolt11), amount_msat = COALESCE(?, amount_msat) WHERE counter = ? RETURNING counter`,
    status,
    now,
    bolt11 ?? null,
    amountMsat ?? null,
    counter
  ).toArray();

  return Response.json({ updated: updated.length > 0 });
}

/**
 * POST /find-settled-invoice (B3 duplicate debit). CLN answers a repeated
 * `pay` for an already-settled bolt11 with `201 complete` immediately
 * (doc/pay.7.md:18), so the Worker cannot tell a re-pay from a payment: before
 * it sends one, it asks whether an earlier tap on this card already
 * `completed` with this very invoice. Bech32 is case-insensitive, so the
 * comparison is too. Only `completed` counts: a tap that failed did not pay,
 * so a retry of it is a payment attempt. A tap whose outcome is `unknown`
 * does not count either — that residual is written down in
 * PAYMENT-INTENTS.md §5 ("An invoice this card already settled").
 */
/** The settled-invoice lookup of the CLN REST path. One constant, so the test that pins its query plan pins this statement. */
export const SETTLED_INVOICE_LOOKUP_SQL =
  "SELECT counter FROM taps WHERE status = 'completed' AND bolt11 = ? COLLATE NOCASE ORDER BY counter ASC LIMIT 1";

export async function handleFindSettledInvoice(sql: SqlStorage, request: Request): Promise<Response> {
  const body = await parseJsonBody<FindSettledInvoicePayload>(request);
  if (body === null) {
    return invalidJsonBodyResponse();
  }
  const bolt11 = typeof body.bolt11 === "string" ? body.bolt11 : "";
  if (bolt11.length === 0) {
    return Response.json({ error: "Missing bolt11" }, { status: 400 });
  }

  const rows = sql.exec(SETTLED_INVOICE_LOOKUP_SQL, bolt11).toArray();

  if (rows.length === 0) {
    return Response.json({ settled: false, counter: null });
  }
  return Response.json({ settled: true, counter: rows[0]!.counter });
}

/**
 * POST /mark-transmitted (FAULT-FINDING-3, PAYMENT-INTENTS.md §2). Written
 * by the Worker BEFORE it hands a payment request to the backend. One
 * statement, so the tap says "request sent, no outcome yet" (status `paying`,
 * transmitted = 1) or nothing at all — there is no state in between for a
 * crash to land on.
 */
export async function handleMarkTransmitted(sql: SqlStorage, request: Request): Promise<Response> {
  const body = await parseJsonBody<{ counter: number }>(request);
  if (body === null) {
    return invalidJsonBodyResponse();
  }
  const { counter } = body;
  if (counter == null || !Number.isInteger(counter)) {
    return Response.json({ error: "Invalid counter" }, { status: 400 });
  }

  const updated = sql.exec(
    `UPDATE taps SET transmitted = 1, status = 'paying', updated_at = ? WHERE counter = ? RETURNING counter`,
    nowSec(),
    counter
  ).toArray();

  if (updated.length === 0) {
    return Response.json({ updated: false, error: "Tap not found" }, { status: 404 });
  }

  return Response.json({ updated: true });
}

export async function handleClaimTap(sql: SqlStorage, request: Request): Promise<Response> {
  const body = await parseJsonBody<ClaimTapNoBolt11Payload>(request);
  if (body === null) {
    return invalidJsonBodyResponse();
  }
  const { counter, bolt11, amountMsat, keyVersion } = body;
  if (!Number.isInteger(counter) || counter < 0) {
    return Response.json({ claimed: false, reason: "Invalid counter" }, { status: 400 });
  }
  if (!validKeyVersion(keyVersion)) {
    return Response.json({ claimed: false, reason: "Invalid key version" }, { status: 400 });
  }
  if (keyVersion !== undefined) {
    return claimVersionedTap(sql, keyVersion, counter, bolt11, amountMsat);
  }

  const rows = sql.exec(
    `SELECT bolt11, status FROM taps WHERE counter = ?`,
    counter
  ).toArray();

  if (rows.length === 0) {
    // A claim under another version refuses the counter just the same.
    if (findClaim(sql, null, counter)) {
      return Response.json({ claimed: false, reason: "Tap already claimed" }, { status: 409 });
    }
    const now = nowSec();
    const claimVersion = currentKeyVersion(sql);
    sql.exec(
      `INSERT INTO taps (counter, bolt11, status, amount_msat, user_agent, request_url, created_at, updated_at, key_version)
       VALUES (?, ?, 'pending', ?, NULL, NULL, ?, ?, ?)`,
      counter,
      bolt11 || null,
      amountMsat ?? null,
      now,
      now,
      claimVersion
    );
    writeClaim(sql, claimVersion, counter, "pending", bolt11 || null, amountMsat ?? null);
    return Response.json({ claimed: true });
  }

  const tap = rows[0]!;
  if (tap.bolt11) {
    return Response.json({ claimed: false, reason: "Tap already claimed", bolt11: tap.bolt11 }, { status: 409 });
  }

  // Amount-only taps must be exactly-once per counter — first-callback-wins
  // on BOTH the success and failure paths (issue #53 doctrine): a replayed
  // amount-only callback must 409 even when the first attempt failed (e.g.
  // 402 insufficient balance), because recordTap already wrote a 'pending'
  // row for it. The 2026-11-13 audit's #12: a plain UPDATE re-claimed the
  // NULL-bolt11 row on every replay, debiting repeatedly from one sniffed
  // tap. Guard on status='read' — the ONLY state a legitimate first
  // callback-after-tap-fetch presents ('read' rows come from the withdraw
  // REQUEST, which never bumps replay_state; any 'pending'+'paying'+
  // 'completed' row means a callback was already attempted). Single atomic
  // SQLite statement inside the serialized DO.
  // A claim filed for this counter under another version refuses it too.
  if (findClaim(sql, null, counter)) {
    return Response.json({ claimed: false, reason: "Tap already claimed" }, { status: 409 });
  }

  const now = nowSec();
  const claimed = sql.exec(
    `UPDATE taps SET bolt11 = ?, amount_msat = COALESCE(?, amount_msat), status = 'paying', updated_at = ?
     WHERE counter = ? AND bolt11 IS NULL AND status = 'read'
     RETURNING counter`,
    bolt11 || null,
    amountMsat ?? null,
    now,
    counter
  ).toArray();

  if (claimed.length === 0) {
    return Response.json({ claimed: false, reason: "Tap already claimed" }, { status: 409 });
  }
  writeClaim(sql, currentKeyVersion(sql), counter, "paying", bolt11 || null, amountMsat ?? null);
  return Response.json({ claimed: true });
}

export function handleListTaps(sql: SqlStorage, url: URL): Response {
  let rawLimit = parseInt(url.searchParams.get("limit") || "50", 10);
  if (!Number.isFinite(rawLimit)) rawLimit = 50;
  const limit = Math.max(1, Math.min(rawLimit, 200));
  const taps = sql.exec(
    `SELECT counter, bolt11, status, payment_hash, amount_msat, user_agent, request_url, created_at, updated_at
     FROM taps ORDER BY counter DESC LIMIT ?`,
    limit
  ).toArray();

  const stateRows = sql.exec(
    `SELECT state, latest_issued_version, active_version, activated_at, terminated_at, keys_delivered_at, wipe_keys_fetched_at, key_provenance, key_fingerprint, key_label, first_seen_at
     FROM card_state WHERE singleton = 1`
  ).toArray();
  const cardState: DoCardStateRow | null = (stateRows[0] as DoCardStateRow) || null;

  const events: Record<string, unknown>[] = [];

  if (cardState) {
    if (cardState.keys_delivered_at) {
      events.push({ counter: null, bolt11: null, status: "provisioned", payment_hash: null, amount_msat: null, user_agent: null, request_url: null, created_at: cardState.keys_delivered_at, updated_at: cardState.keys_delivered_at, version: cardState.latest_issued_version });
    }
    if (cardState.activated_at) {
      events.push({ counter: null, bolt11: null, status: "activated", payment_hash: null, amount_msat: null, user_agent: null, request_url: null, created_at: cardState.activated_at, updated_at: cardState.activated_at, version: cardState.active_version });
    }
    if (cardState.terminated_at) {
      events.push({ counter: null, bolt11: null, status: "terminated", payment_hash: null, amount_msat: null, user_agent: null, request_url: null, created_at: cardState.terminated_at, updated_at: cardState.terminated_at, version: null });
    }
    if (cardState.wipe_keys_fetched_at) {
      events.push({ counter: null, bolt11: null, status: "wipe_requested", payment_hash: null, amount_msat: null, user_agent: null, request_url: null, created_at: cardState.wipe_keys_fetched_at, updated_at: cardState.wipe_keys_fetched_at, version: cardState.active_version });
    }
  }

  const merged = [...taps, ...events].sort((a, b) => {
    const timeDiff = ((b.created_at as number) || 0) - ((a.created_at as number) || 0);
    if (timeDiff !== 0) return timeDiff;
    return ((b.counter as number) || 0) - ((a.counter as number) || 0);
  });

  return Response.json({ taps: merged.slice(0, limit) });
}

export function handleAnalytics(sql: SqlStorage): Response {
  const stats = sql.exec(
    `SELECT
       COUNT(*) as totalTaps,
       COALESCE(SUM(CASE WHEN status = 'completed' THEN amount_msat ELSE 0 END), 0) as completedMsat,
       COALESCE(SUM(CASE WHEN status = 'failed' THEN amount_msat ELSE 0 END), 0) as failedMsat,
       COALESCE(SUM(CASE WHEN status = 'pending' THEN amount_msat ELSE 0 END), 0) as pendingMsat,
       COALESCE(SUM(amount_msat), 0) as totalMsat,
       SUM(CASE WHEN status = 'completed' THEN 1 ELSE 0 END) as completedTaps,
       SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) as failedTaps,
       SUM(CASE WHEN status = 'pending' THEN 1 ELSE 0 END) as pendingTaps
     FROM taps`
  ).toArray();

  return Response.json(stats[0] || {
    totalMsat: 0, completedMsat: 0, failedMsat: 0, pendingMsat: 0,
    totalTaps: 0, completedTaps: 0, failedTaps: 0, pendingTaps: 0,
  });
}
