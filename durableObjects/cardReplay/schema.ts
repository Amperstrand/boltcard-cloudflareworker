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
  // The settled-invoice lookup of the CLN REST path reads one completed
  // bolt11; without this index it reads every tap of the card (review of C3f,
  // L2). Taps are never pruned, so the scan would grow with the card's age.
  sql.exec(`
    CREATE INDEX IF NOT EXISTS taps_settled_bolt11
      ON taps (bolt11 COLLATE NOCASE)
      WHERE status = 'completed'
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
  // Withdrawal claims and counter marks carry their key version (C3e,
  // docs/engineering-campaign/evidence/C/CLAIMS-LIFECYCLE.md). Nothing
  // deletes a claim or a mark any more: each key version has its own
  // namespace, so a re-programmed card that starts again at counter 1 is not
  // blocked by the claims of its previous keys, and a claim of the previous
  // keys stays refused. All of this is additive and upgrades an existing
  // database in place.
  sql.exec(`
    CREATE TABLE IF NOT EXISTS tap_claims (
      key_version INTEGER NOT NULL,
      counter INTEGER NOT NULL,
      bolt11 TEXT,
      status TEXT NOT NULL DEFAULT 'pending',
      amount_msat INTEGER,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (key_version, counter)
    )
  `);
  sql.exec(`
    CREATE TABLE IF NOT EXISTS counter_marks (
      key_version INTEGER PRIMARY KEY,
      last_counter INTEGER NOT NULL
    )
  `);
  try { sql.exec(`ALTER TABLE taps ADD COLUMN key_version INTEGER`); } catch (_e: unknown) {}
  // A taps row that existed before this change was written by the keys the
  // card held at the time: file it under the card's ACTIVE version, once.
  // Only the active version is known to have made those rows. A card that was
  // re-provisioned has no active version (deliver-keys clears it) and its
  // latest issued version is the NEW one, so filing under it would hand the
  // previous keys' settled taps to the new version (C3e review, finding M1).
  // When no active version is known the row keeps none and counts as a claim
  // for every version: over-refusal only. The marker row turns the backfill
  // into a single pass: the schema init is statements only, nothing is read back.
  sql.exec(`CREATE TABLE IF NOT EXISTS claim_versions (singleton INTEGER PRIMARY KEY CHECK (singleton = 1))`);
  sql.exec(`
    UPDATE taps SET key_version = (SELECT active_version FROM card_state WHERE singleton = 1)
      WHERE key_version IS NULL
        AND NOT EXISTS (SELECT 1 FROM claim_versions)
  `);
  sql.exec(`INSERT INTO claim_versions (singleton) SELECT 1 WHERE NOT EXISTS (SELECT 1 FROM claim_versions)`);
}
