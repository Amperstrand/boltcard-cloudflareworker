// C3e — the claims schema upgrade, on a real SQLite database.
//
// Rule: docs/engineering-campaign/evidence/C/CLAIMS-LIFECYCLE.md, "C3e design".
//
// The Durable Object's database lives as long as the card does. The upgrade
// adds the key-version tables and column to a database that predates them,
// in place, and a withdrawal that was already settled before the upgrade
// must stay claimed.
//
// Run: npx vitest run tests/claimSchema.test.ts

// @ts-expect-error -- better-sqlite3 has no type declarations
import Database from "better-sqlite3";
import { initCardReplaySchema } from "../durableObjects/cardReplay/schema.js";
import { handleClaimTap, handleRecordTap } from "../durableObjects/cardReplay/tapHandlers.js";

type Row = Record<string, string | number | null>;
type SqliteDatabase = ConstructorParameters<typeof Database>[0] extends never ? never : Database;

/** The slice of SqlStorage the Durable Object uses, over better-sqlite3. A statement runs when `exec` is called, as it does on the real storage. */
function asSqlStorage(db: SqliteDatabase): SqlStorage {
  return {
    exec(query: string, ...bindings: unknown[]) {
      const statement = db.prepare(query);
      const rows: Row[] = statement.reader ? (statement.all(...(bindings as never[])) as Row[]) : [];
      if (!statement.reader) statement.run(...(bindings as never[]));
      return { toArray: () => rows } as unknown as SqlStorageCursor<Record<string, SqlStorageValue>>;
    },
  } as unknown as SqlStorage;
}

/** The schema as it was before C3e: no key versions anywhere. */
function databaseFromBeforeTheChange(): SqliteDatabase {
  const db = new Database(":memory:");
  db.exec(`
    CREATE TABLE replay_state (
      singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
      last_counter INTEGER NOT NULL
    );
    CREATE TABLE taps (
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
    );
    CREATE TABLE card_state (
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
    );
    CREATE TABLE card_config (
      singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
      K2 TEXT,
      payment_method TEXT NOT NULL DEFAULT 'fakewallet',
      config_json TEXT,
      pull_payment_id TEXT,
      updated_at INTEGER
    );
    CREATE TABLE transactions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      counter INTEGER,
      amount INTEGER NOT NULL,
      balance_after INTEGER NOT NULL,
      created_at INTEGER NOT NULL,
      note TEXT
    );
    CREATE TABLE k1_challenges (
      k1 TEXT PRIMARY KEY,
      counter INTEGER NOT NULL,
      created_at INTEGER NOT NULL
    );
  `);
  return db;
}

function insertTap(db: SqliteDatabase, counter: number, bolt11: string | null, status: string): void {
  db.prepare(
    "INSERT INTO taps (counter, bolt11, status, amount_msat, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)"
  ).run(counter, bolt11, status, bolt11 ? 100 : null, 1, 1);
}

async function post(path: string, body: unknown): Promise<{ status: number; json: Row }> {
  const handler = path === "/record-tap" ? handleRecordTap : handleClaimTap;
  const res = await handler(
    asSqlStorage(db!),
    new Request(`https://card-replay.internal${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    })
  );
  return { status: res.status, json: (await res.json()) as Row };
}

// The one database the request helpers talk to; set by each test.
let db: SqliteDatabase | undefined;

describe("the claims schema upgrade (C3e)", () => {
  afterEach(() => {
    db?.close();
    db = undefined;
  });

  it("upgrades a database from before the change in place, and files its tap rows under the card's current version", () => {
    db = databaseFromBeforeTheChange();
    db.prepare("INSERT INTO card_state (singleton, state, latest_issued_version, active_version, balance) VALUES (1, 'active', 2, 2, 500)").run();
    insertTap(db, 3, "lnbc3", "completed");
    insertTap(db, 4, null, "read");
    insertTap(db, 5, null, "read");
    db.exec("DELETE FROM taps WHERE counter = 5");

    initCardReplaySchema(asSqlStorage(db));

    const columns = (db.prepare("PRAGMA table_info(taps)").all() as Row[]).map((column) => column.name);
    expect(columns).toContain("key_version");
    for (const table of ["tap_claims", "counter_marks", "claim_versions"]) {
      expect(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get(table)).toBeTruthy();
    }
    expect(db.prepare("SELECT counter, key_version FROM taps ORDER BY counter").all()).toEqual([
      { counter: 3, key_version: 2 },
      { counter: 4, key_version: 2 },
    ]);
    // Nothing else was touched.
    expect(db.prepare("SELECT balance, state FROM card_state").get()).toEqual({ balance: 500, state: "active" });
  });

  it("runs the backfill once: a row that arrives afterwards without a version keeps none", () => {
    db = databaseFromBeforeTheChange();
    insertTap(db, 3, "lnbc3", "completed");
    initCardReplaySchema(asSqlStorage(db));

    // What /import-state does: restores a row with no version.
    insertTap(db, 9, "lnbc9", "completed");
    initCardReplaySchema(asSqlStorage(db));

    // No card_state row: no active version is known, so the row is filed under none and
    // counts as a claim for every version (over-refusal only).
    expect(db.prepare("SELECT counter, key_version FROM taps ORDER BY counter").all()).toEqual([
      { counter: 3, key_version: null },
      { counter: 9, key_version: null },
    ]);
  });

  it("a withdrawal settled before the upgrade stays claimed, for the version it was filed with", async () => {
    db = databaseFromBeforeTheChange();
    db.prepare("INSERT INTO card_state (singleton, state, latest_issued_version, active_version) VALUES (1, 'active', 2, 2)").run();
    insertTap(db, 3, "lnbc3", "completed");
    initCardReplaySchema(asSqlStorage(db));

    const settled = { bolt11: "lnbc3-replay", amountMsat: 100 };
    const recorded = await post("/record-tap", { counterValue: 3, keyVersion: 2, ...settled });
    const claimed = await post("/claim-tap", { counter: 3, keyVersion: 2, ...settled });
    // And for a request that does not name a version.
    const unversioned = await post("/claim-tap", { counter: 3, ...settled });

    expect([recorded.status, claimed.status, unversioned.status]).toEqual([409, 409, 409]);
    expect(db.prepare("SELECT bolt11, status FROM taps WHERE counter = 3").get()).toEqual({ bolt11: "lnbc3", status: "completed" });
  });

  it("a card re-provisioned before the upgrade but not yet tapped keeps its old rows out of the new version", async () => {
    // C3e review, finding M1. /deliver-keys sets active_version to NULL and raises
    // latest_issued_version: the rows below were made with the PREVIOUS keys. Filing them
    // under the new version let a callback that authenticates with the old K2 settle a
    // withdrawal a second time.
    db = databaseFromBeforeTheChange();
    db.prepare("INSERT INTO card_state (singleton, state, latest_issued_version, active_version) VALUES (1, 'keys_delivered', 2, NULL)").run();
    insertTap(db, 7, "lnbc7", "completed");
    initCardReplaySchema(asSqlStorage(db));

    expect(db.prepare("SELECT key_version FROM taps WHERE counter = 7").get()).toEqual({ key_version: null });

    const settled = { bolt11: "lnbc7-replay", amountMsat: 100 };
    const asOldKeys = await post("/record-tap", { counterValue: 7, keyVersion: 1, ...settled });
    const asNewKeys = await post("/record-tap", { counterValue: 7, keyVersion: 2, ...settled });
    expect([asOldKeys.status, asNewKeys.status]).toEqual([409, 409]);
    expect(db.prepare("SELECT bolt11, status FROM taps WHERE counter = 7").get()).toEqual({ bolt11: "lnbc7", status: "completed" });
  });

  it("a tap row without a version is a claim for every version", async () => {
    db = databaseFromBeforeTheChange();
    initCardReplaySchema(asSqlStorage(db));
    insertTap(db, 9, "lnbc9", "completed");

    const statuses = [];
    for (const keyVersion of [1, 2, 3]) {
      statuses.push((await post("/claim-tap", { counter: 9, keyVersion, bolt11: "lnbc9-replay", amountMsat: 100 })).status);
    }

    expect(statuses).toEqual([409, 409, 409]);
  });

  it("a fresh database needs no backfill and rejects a key version that is not a positive integer", async () => {
    db = databaseFromBeforeTheChange();
    initCardReplaySchema(asSqlStorage(db));

    const statuses = [0, -1, 1.5, "2"].map(
      (keyVersion) => handleRecordTap(asSqlStorage(db!), new Request("https://card-replay.internal/record-tap", { method: "POST", body: JSON.stringify({ counterValue: 1, keyVersion }) }))
    );
    expect((await Promise.all(statuses)).map((res) => res.status)).toEqual([400, 400, 400, 400]);
    expect(db.prepare("SELECT COUNT(*) AS n FROM tap_claims").get()).toEqual({ n: 0 });
  });
});
