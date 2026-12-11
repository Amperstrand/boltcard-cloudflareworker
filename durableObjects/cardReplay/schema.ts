export const CARD_STATE_COLS = "state, latest_issued_version, active_version, activated_at, terminated_at, keys_delivered_at, wipe_keys_fetched_at, balance, key_provenance, key_fingerprint, key_label, first_seen_at";

export function initCardReplaySchema(sql: SqlStorage): void {
  sql.exec(`
    CREATE TABLE IF NOT EXISTS replay_state (
      singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
      last_counter INTEGER NOT NULL
    )
  `);
  sql.exec(`
    CREATE TABLE IF NOT EXISTS taps (
      counter INTEGER PRIMARY KEY,
      bolt11 TEXT,
      status TEXT NOT NULL DEFAULT 'pending',
      payment_hash TEXT,
      amount_msat INTEGER,
      user_agent TEXT,
      request_url TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      transmitted INTEGER
    )
  `);
  // Settlement record (FAULT-FINDING-3, PAYMENT-INTENTS.md §2): 1 once a
  // payment request for this tap has been handed to the outbound call, NULL
  // before — written BEFORE the call, so a crash leaves "sent, no outcome"
  // distinguishable from "nothing sent". Additive and in-place.
  try { sql.exec(`ALTER TABLE taps ADD COLUMN transmitted INTEGER`); } catch (_e: unknown) {}
  sql.exec(`
    CREATE TABLE IF NOT EXISTS card_state (
      singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
      state TEXT NOT NULL DEFAULT 'new',
      latest_issued_version INTEGER NOT NULL DEFAULT 0,
      active_version INTEGER,
      activated_at INTEGER,
      terminated_at INTEGER,
      keys_delivered_at INTEGER,
      wipe_keys_fetched_at INTEGER,
      balance INTEGER NOT NULL DEFAULT 0,
      key_provenance TEXT,
      key_fingerprint TEXT,
      key_label TEXT,
      first_seen_at INTEGER
    )
  `);
  sql.exec(`
    CREATE TABLE IF NOT EXISTS card_config (
      singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
      K2 TEXT,
      payment_method TEXT NOT NULL DEFAULT 'fakewallet',
      config_json TEXT,
      pull_payment_id TEXT,
      updated_at INTEGER
    )
  `);
  try { sql.exec(`ALTER TABLE card_state ADD COLUMN key_provenance TEXT`); } catch (_e: unknown) {}
  try { sql.exec(`ALTER TABLE card_state ADD COLUMN key_fingerprint TEXT`); } catch (_e: unknown) {}
  try { sql.exec(`ALTER TABLE card_state ADD COLUMN key_label TEXT`); } catch (_e: unknown) {}
  try { sql.exec(`ALTER TABLE card_state ADD COLUMN first_seen_at INTEGER`); } catch (_e: unknown) {}
  sql.exec(`
    CREATE TABLE IF NOT EXISTS transactions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      counter INTEGER,
      amount INTEGER NOT NULL,
      balance_after INTEGER NOT NULL,
      created_at INTEGER NOT NULL,
      note TEXT,
      idempotency_key TEXT
    )
  `);
  try { sql.exec(`ALTER TABLE transactions ADD COLUMN voided_at INTEGER`); } catch (_e: unknown) {}
  // Payment intents (FAULT-FINDING-2, PAYMENT-INTENTS.md §1): the operator
  // page's per-submission idempotency key lives on the transaction it
  // produced — one applied operation per key. Additive: an existing database
  // gains the column in place. The partial unique index covers keyed rows
  // only, so rows written before the migration (no key) never collide.
  try { sql.exec(`ALTER TABLE transactions ADD COLUMN idempotency_key TEXT`); } catch (_e: unknown) {}
  sql.exec(`
    CREATE UNIQUE INDEX IF NOT EXISTS transactions_idempotency_key
      ON transactions (idempotency_key)
      WHERE idempotency_key IS NOT NULL
  `);
  // K1_FRESH (audit #13): server-stored withdraw challenges — 16 random
  // bytes hex per issue, single-use (deleted on verify), TTL-checked by the
  // caller (Go default 60s). Keyed by k1 so wallet re-queries of step 1
  // leave earlier outstanding challenges valid (the Go reference keeps one
  // payment row per Response()).
  sql.exec(`
    CREATE TABLE IF NOT EXISTS k1_challenges (
      k1 TEXT PRIMARY KEY,
      counter INTEGER NOT NULL,
      created_at INTEGER NOT NULL
    )
  `);
}
