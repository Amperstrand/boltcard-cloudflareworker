import type { CardConfig } from "../types/core.js";
import { MAX_BALANCE } from "../utils/constants.js";
import { invalidJsonBodyResponse, parseJsonBody } from "../durableObjects/cardReplay/bodyParse.js";
import { idempotentReplayResponse, lifecycleRefusal, storedIdempotencyKey } from "../durableObjects/cardReplay/balanceHandlers.js";
import { reservedKeysInConfigJson, validateImportDuplicateRowids, validateImportNumericFields, validateImportRequiredFields, validateImportRowidBinds } from "../durableObjects/cardReplay/stateExportHandlers.js";
import type { CardExportData } from "../durableObjects/cardReplay/routes.js";

interface CardState {
  state: string;
  latest_issued_version: number;
  active_version: number | null;
  activated_at: number | null;
  terminated_at: number | null;
  keys_delivered_at: number | null;
  wipe_keys_fetched_at: number | null;
  balance: number;
  key_provenance?: string | null;
  key_fingerprint?: string | null;
  key_label?: string | null;
  first_seen_at?: number | null;
}

interface TapRecord {
  counter: number;
  bolt11: string | null;
  status: string;
  payment_hash: string | null;
  amount_msat: number | null;
  user_agent: string | null;
  request_url: string | null;
  created_at: number;
  updated_at: number;
  /** 1 once a payment request was handed to the backend (FAULT-FINDING-3). */
  transmitted?: number | null;
  /** The key version that wrote the row (C3e); absent on a row restored by /import-state. */
  key_version?: number | null;
}

/** Real DO `tap_claims` row: one withdrawal claim per (key_version, counter) (C3e). */
interface TapClaim {
  bolt11: string | null;
  status: string;
  amount_msat: number | null;
  created_at: number;
  updated_at: number;
}

interface Transaction {
  id: number;
  counter: number | null;
  amount: number;
  balance_after: number;
  created_at: number;
  note: string | null;
  voided_at?: number | null;
  /** Operator page's per-submission idempotency key (FAULT-FINDING-2). */
  idempotency_key?: string | null;
}

interface K1Challenge {
  counter: number;
  created_at: number;
}

/**
 * Faithful mirror of the DO's card_config TABLE row (typed columns + raw
 * config_json string). Route writes (set-config / set-k2 / import-state)
 * keep this row so get-config / export-state can project EXACTLY like
 * durableObjects/cardReplay/configHandlers.ts. Reserved keys (K2 /
 * payment_method / pull_payment_id) can no longer be planted in
 * config_json: set-config strips them via destructure, and import-state
 * rejects them with a 400 (ops#43) — so the extras spread can only carry
 * caller-owned keys over the typed columns. The logical __cardConfigs map
 * stays in sync for external unit-test readers.
 */
interface ConfigRow {
  K2: string | null;
  payment_method: string;
  config_json: string | null;
  pull_payment_id: string | null;
}

// Real DO (configHandlers.handleGetConfig): typed columns first (K2 /
// pull_payment_id only when truthy), then config_json extras spread on
// top — extras keys win, even with falsy values (key stays present).
const projectConfigRow = (row: ConfigRow): Record<string, unknown> => {
  let config: Record<string, unknown> = { payment_method: row.payment_method };
  if (row.K2) config.K2 = row.K2;
  if (row.pull_payment_id) config.pull_payment_id = row.pull_payment_id;
  if (row.config_json) {
    try {
      const extra = JSON.parse(row.config_json) as Record<string, unknown>;
      config = { ...config, ...extra };
    } catch {
      // Real DO: logger.warn + extras dropped; typed columns survive.
    }
  }
  return config;
};

export interface ReplayNamespace {
  newUniqueId: (options?: DurableObjectNamespaceNewUniqueIdOptions) => DurableObjectId;
  idFromName: (name: string) => DurableObjectId;
  idFromString: (id: string) => DurableObjectId;
  get: (id: DurableObjectId, options?: DurableObjectNamespaceGetDurableObjectOptions) => DurableObjectStub<undefined>;
  getByName: (name: string, options?: DurableObjectNamespaceGetDurableObjectOptions) => DurableObjectStub<undefined>;
  jurisdiction: (jurisdiction: DurableObjectJurisdiction) => DurableObjectNamespace<undefined>;
  __counters: Map<string, number>;
  __taps: Map<string, TapRecord>;
  __cardStates: Map<string, CardState>;
  __cardConfigs: Map<string, CardConfig>;
  __transactions: Map<string, Transaction[]>;
  __k1Challenges: Map<string, Map<string, K1Challenge>>;
  __activate: (uid: string, version?: number) => void;
}

export const makeReplayNamespace = (
  initialCounters: Record<string, number> = {},
  initialCards: Record<string, number> = {}
): ReplayNamespace => {
  const counters = new Map<string, number>(
    Object.entries(initialCounters).map(([uid, value]) => [uid.toLowerCase(), value])
  );
  const taps = new Map<string, TapRecord>();
  const cardStates = new Map<string, CardState>();
  const transactions = new Map<string, Transaction[]>();
  const k1Challenges = new Map<string, Map<string, K1Challenge>>();
  const configRows = new Map<string, ConfigRow>();
  // External unit tests seed __cardConfigs directly with LOGICAL configs;
  // such a write bypasses the route layer, so any route-written row is
  // dropped (the external value becomes the whole truth). Internal route
  // writes go through setLogicalConfig to keep row + logical in sync.
  class LogicalConfigMap extends Map<string, CardConfig> {
    override set(key: string, value: CardConfig): this {
      configRows.delete(key);
      return super.set(key, value);
    }
  }
  const cardConfigs = new LogicalConfigMap();
  const setLogicalConfig = (uid: string, value: CardConfig): void => {
    Map.prototype.set.call(cardConfigs, uid, value);
  };
  // AUTOINCREMENT parity (balanceHandlers): SQLite's sqlite_sequence only
  // ever grows — DELETE + re-INSERT keeps handing out ids beyond any id the
  // table has ever held (import-state DELETEs all rows, then restores
  // explicit ids). Track the high-water mark per uid.
  const txnSeq = new Map<string, number>();

  const nextTxnId = (uid: string): number => {
    const seq = Math.max(txnSeq.get(uid) ?? 0, ...(transactions.get(uid) ?? []).map((t) => t.id));
    txnSeq.set(uid, seq + 1);
    return seq + 1;
  };

  const challengesFor = (uid: string): Map<string, K1Challenge> => {
    let m = k1Challenges.get(uid);
    if (!m) {
      m = new Map<string, K1Challenge>();
      k1Challenges.set(uid, m);
    }
    return m;
  };

  // Real DO (tapHandlers.ts, C3e): withdrawal claims and counter marks carry
  // their key version. `counters` stays the GLOBAL mark (replay_state).
  const tapClaims = new Map<string, Map<string, TapClaim>>();
  const counterMarks = new Map<string, Map<number, number>>();
  const claimsFor = (uid: string): Map<string, TapClaim> => {
    let m = tapClaims.get(uid);
    if (!m) {
      m = new Map<string, TapClaim>();
      tapClaims.set(uid, m);
    }
    return m;
  };
  const marksFor = (uid: string): Map<number, number> => {
    let m = counterMarks.get(uid);
    if (!m) {
      m = new Map<number, number>();
      counterMarks.set(uid, m);
    }
    return m;
  };
  const isClaimed = (row: TapClaim | TapRecord): boolean => Boolean(row.bolt11) || row.status !== "read";
  /** The claim filed for a counter: one version's, or (keyVersion null) any version's. */
  const findClaim = (uid: string, keyVersion: number | null, counter: number): { bolt11: string | null } | null => {
    const claims = claimsFor(uid);
    let mine: TapClaim | undefined;
    if (keyVersion === null) {
      const all = [...claims.entries()]
        .filter(([key, claim]) => Number(key.split(":")[1]) === counter && isClaimed(claim))
        .sort(([keyA, a], [keyB, b]) => a.updated_at - b.updated_at || Number(keyA.split(":")[0]) - Number(keyB.split(":")[0]));
      mine = all[0]?.[1];
    } else {
      const claim = claims.get(`${keyVersion}:${counter}`);
      mine = claim && isClaimed(claim) ? claim : undefined;
    }
    if (mine) return { bolt11: mine.bolt11 };
    // Real DO: a `taps` row counts too — for every version when it has none
    // (restored by /import-state), else for the version written on it.
    const legacy = taps.get(`${uid}:${counter}`);
    if (legacy && isClaimed(legacy) && (keyVersion === null || legacy.key_version == null || legacy.key_version === keyVersion)) {
      return { bolt11: legacy.bolt11 };
    }
    return null;
  };
  const currentKeyVersion = (uid: string): number => {
    const state = cardStates.get(uid);
    return state?.active_version || state?.latest_issued_version || 1;
  };
  const writeClaim = (uid: string, keyVersion: number, counter: number, status: string, bolt11: string | null, amountMsat: number | null): void => {
    const now = Math.floor(Date.now() / 1000);
    const existing = claimsFor(uid).get(`${keyVersion}:${counter}`);
    claimsFor(uid).set(`${keyVersion}:${counter}`, {
      bolt11,
      status,
      amount_msat: amountMsat ?? existing?.amount_msat ?? null,
      created_at: existing?.created_at ?? now,
      updated_at: now,
    });
  };
  const writeTapRow = (
    uid: string,
    counter: number,
    status: string,
    bolt11: string | null,
    amountMsat: number | null,
    userAgent: string | null,
    requestUrl: string | null,
    keyVersion: number
  ): void => {
    const now = Math.floor(Date.now() / 1000);
    taps.set(`${uid}:${counter}`, {
      counter,
      bolt11,
      status,
      payment_hash: null,
      amount_msat: amountMsat,
      user_agent: userAgent,
      request_url: requestUrl,
      created_at: now,
      updated_at: now,
      key_version: keyVersion,
    });
  };
  const raiseGlobalMark = (uid: string, counterValue: number): void => {
    const current = counters.get(uid);
    if (current === undefined || counterValue > current) counters.set(uid, counterValue);
  };

  const allUids = new Set<string>([
    ...counters.keys(),
    ...Object.keys(initialCards).map((u) => u.toLowerCase()),
  ]);
  for (const uid of allUids) {
    const version = initialCards[uid] ?? 1;
    cardStates.set(uid, {
      state: "active",
      latest_issued_version: version,
      active_version: version,
      activated_at: Math.floor(Date.now() / 1000),
      terminated_at: null,
      keys_delivered_at: null,
      wipe_keys_fetched_at: null,
      balance: 0,
    });
  }

  const getDefaultState = (): CardState => ({
    state: "new",
    latest_issued_version: 0,
    active_version: null,
    activated_at: null,
    terminated_at: null,
    keys_delivered_at: null,
    wipe_keys_fetched_at: null,
    balance: 0,
    key_provenance: null,
    key_fingerprint: null,
    key_label: null,
    first_seen_at: null,
  });

  const toId = (name: string): DurableObjectId => name.toLowerCase() as unknown as DurableObjectId;
  const fromId = (id: DurableObjectId): string => String(id).toLowerCase();

  const routeRequest = async (idStr: string, request: Request): Promise<Response> => {
      const url = new URL(request.url);

      if (request.method === "GET" && url.pathname === "/card-state") {
        if (!cardStates.has(idStr)) {
          return Response.json(getDefaultState());
        }
        return Response.json(cardStates.get(idStr));
      }

      if (request.method === "GET" && url.pathname === "/get-config") {
        // Route-written configs project from the faithful card_config row
        // (reserved-key extras override typed columns — see ConfigRow).
        // Externally seeded logical configs (unit tests writing
        // __cardConfigs directly) keep the legacy projection.
        const row = configRows.get(idStr);
        if (row) {
          return Response.json(projectConfigRow(row));
        }
        if (!cardConfigs.has(idStr)) {
          return Response.json(null);
        }
        // Real DO (configHandlers.handleGetConfig): no row → null; a row is
        // projected as {payment_method (defaulted 'fakewallet')} + K2 only
        // when truthy + pull_payment_id only when truthy + config_json
        // extras spread on top. The mock stores the logical config; project
        // it the same way (falsy K2/pull_payment_id must NOT appear).
        const stored = cardConfigs.get(idStr) as unknown as Record<string, unknown>;
        const projected: Record<string, unknown> = {
          payment_method: stored.payment_method || "fakewallet",
        };
        if (stored.K2) projected.K2 = stored.K2;
        if (stored.pull_payment_id) projected.pull_payment_id = stored.pull_payment_id;
        for (const [key, value] of Object.entries(stored)) {
          if (key === "K2" || key === "payment_method" || key === "pull_payment_id") continue;
          projected[key] = value;
        }
        return Response.json(projected);
      }

      if (request.method === "POST" && url.pathname === "/set-config") {
        const config = await parseJsonBody<CardConfig>(request);
        if (config === null) {
          return invalidJsonBodyResponse();
        }
        // Real DO (configHandlers.handleSetConfig): reserved keys are
        // destructured into typed columns and NEVER land in config_json;
        // the remaining extras are stringified. The whole row is replaced
        // (upsert), so an unset K2 column becomes NULL.
        const { K2, payment_method, pull_payment_id, ...rest } = config as unknown as Record<string, unknown>;
        const row: ConfigRow = {
          K2: (K2 as string) || null,
          payment_method: (payment_method as string) || "fakewallet",
          config_json: Object.keys(rest).length > 0 ? JSON.stringify(rest) : null,
          pull_payment_id: (pull_payment_id as string) || null,
        };
        configRows.set(idStr, row);
        setLogicalConfig(idStr, projectConfigRow(row) as unknown as CardConfig);
        return Response.json({ ok: true });
      }

      if (request.method === "POST" && url.pathname === "/set-k2") {
        const body = await parseJsonBody<{ K2: string }>(request);
        if (body === null) {
          return invalidJsonBodyResponse();
        }
        const { K2 } = body;
        // Real DO (configHandlers.handleSetK2): UPDATEs ONLY the K2 column
        // — config_json (and any reserved-key extras inside it) is
        // untouched, so extras keep overriding the new typed K2.
        const row = configRows.get(idStr);
        if (row) {
          const updated: ConfigRow = { ...row, K2: K2 || null };
          configRows.set(idStr, updated);
          setLogicalConfig(idStr, projectConfigRow(updated) as unknown as CardConfig);
          return Response.json({ ok: true });
        }
        const existing = cardConfigs.get(idStr);
        if (existing) {
          setLogicalConfig(idStr, { ...existing, K2: K2 || null });
        } else {
          const fresh: ConfigRow = { K2: K2 || null, payment_method: "fakewallet", config_json: null, pull_payment_id: null };
          configRows.set(idStr, fresh);
          setLogicalConfig(idStr, projectConfigRow(fresh) as unknown as CardConfig);
        }
        return Response.json({ ok: true });
      }

      if (request.method === "GET" && url.pathname === "/balance") {
        const state = cardStates.get(idStr) || getDefaultState();
        return Response.json({ balance: state.balance ?? 0 });
      }

      if (request.method === "GET" && url.pathname === "/transactions") {
        const requestedLimit = parseInt(url.searchParams.get("limit") || "50", 10);
        const limit = Number.isFinite(requestedLimit)
          ? Math.max(1, Math.min(requestedLimit, 200))
          : 50;
        // Real DO: SELECT * (8 columns incl. voided_at, idempotency_key)
        // ORDER BY id DESC.
        const txs = (transactions.get(idStr) || [])
          .slice()
          .sort((a, b) => b.id - a.id)
          .slice(0, limit)
          .map((t) => ({
            id: t.id,
            counter: t.counter,
            amount: t.amount,
            balance_after: t.balance_after,
            created_at: t.created_at,
            note: t.note,
            voided_at: t.voided_at ?? null,
            idempotency_key: t.idempotency_key ?? null,
          }));
        return Response.json({ transactions: txs });
      }

      if (request.method === "POST" && url.pathname === "/debit") {
        const body = await parseJsonBody<{
          counter: number;
          amount: number;
          note: string;
          idempotencyKey?: string | null;
        }>(request);
        if (body === null) {
          return invalidJsonBodyResponse();
        }
        const { counter, amount, note, idempotencyKey } = body;
        if (!Number.isInteger(amount) || amount <= 0) {
          return Response.json(
            { ok: false, reason: "Amount must be a positive integer" },
            { status: 400 }
          );
        }

        // Real DO (balanceHandlers.handleDebit): payment-intent replay FIRST —
        // the real handler's own answer builder (FAULT-FINDING-2) — then the
        // lifecycle gate, where the balance is written (FAULT-FINDING-6a).
        const debitReplay = idempotentReplayResponse(
          (transactions.get(idStr) || []).find((t) => t.idempotency_key != null && t.idempotency_key === idempotencyKey),
          idempotencyKey,
          -amount
        );
        if (debitReplay) return debitReplay;

        const debitRefusal = lifecycleRefusal(cardStates.get(idStr)?.state);
        if (debitRefusal) return debitRefusal;

        const current = cardStates.get(idStr) || getDefaultState();
        const currentBalance = current.balance ?? 0;
        if (currentBalance < amount) {
          return Response.json(
            { ok: false, reason: "Insufficient balance", balance: currentBalance },
            { status: 400 }
          );
        }
        const newBalance = currentBalance - amount;
        const now = Math.floor(Date.now() / 1000);
        cardStates.set(idStr, { ...current, balance: newBalance });

        const existing = transactions.get(idStr) || [];
        const transaction: Transaction = {
          id: nextTxnId(idStr),
          counter: Number.isInteger(counter) ? counter : null,
          amount: -amount,
          balance_after: newBalance,
          created_at: now,
          note: note || null,
          voided_at: null,
          idempotency_key: storedIdempotencyKey(idempotencyKey),
        };
        transactions.set(idStr, [...existing, transaction]);

        // Real DO (balanceHandlers.handleDebit): the response carries only
        // the RETURNING columns — id, amount, balance_after, created_at.
        return Response.json({
          ok: true,
          balance: newBalance,
          transaction: {
            id: transaction.id,
            amount: transaction.amount,
            balance_after: transaction.balance_after,
            created_at: transaction.created_at,
          },
        });
      }

      if (request.method === "POST" && url.pathname === "/credit") {
        const body = await parseJsonBody<{
          amount: number;
          note: string;
          idempotencyKey?: string | null;
        }>(request);
        if (body === null) {
          return invalidJsonBodyResponse();
        }
        const { amount, note, idempotencyKey } = body;
        if (!Number.isInteger(amount) || amount <= 0) {
          return Response.json(
            { ok: false, reason: "Amount must be a positive integer" },
            { status: 400 }
          );
        }

        // Real DO (balanceHandlers.handleCredit): payment-intent replay first
        // (FAULT-FINDING-2), then the same lifecycle gate as /debit
        // (FAULT-FINDING-6a).
        const creditReplay = idempotentReplayResponse(
          (transactions.get(idStr) || []).find((t) => t.idempotency_key != null && t.idempotency_key === idempotencyKey),
          idempotencyKey,
          amount
        );
        if (creditReplay) return creditReplay;

        const creditRefusal = lifecycleRefusal(cardStates.get(idStr)?.state);
        if (creditRefusal) return creditRefusal;

        const current = cardStates.get(idStr) || getDefaultState();
        const currentBalance = current.balance ?? 0;
        if (currentBalance + amount > MAX_BALANCE) {
          return Response.json(
            { ok: false, reason: "Balance would exceed maximum", balance: currentBalance },
            { status: 400 }
          );
        }
        const newBalance = currentBalance + amount;
        const now = Math.floor(Date.now() / 1000);
        cardStates.set(idStr, { ...current, balance: newBalance });

        const existing = transactions.get(idStr) || [];
        const transaction: Transaction = {
          id: nextTxnId(idStr),
          counter: null,
          amount,
          balance_after: newBalance,
          created_at: now,
          note: note || null,
          voided_at: null,
          idempotency_key: storedIdempotencyKey(idempotencyKey),
        };
        transactions.set(idStr, [...existing, transaction]);

        // Real DO (balanceHandlers.handleCredit): RETURNING columns only.
        return Response.json({
          ok: true,
          balance: newBalance,
          transaction: {
            id: transaction.id,
            amount: transaction.amount,
            balance_after: transaction.balance_after,
            created_at: transaction.created_at,
          },
        });
      }

      if (request.method === "POST" && url.pathname === "/void") {
        // Real DO (balanceHandlers.handleVoid): unknown id → 404; already
        // voided → 400; non-debit → 400; else mark voided_at, credit the
        // amount back, insert the compensating txn (note `void:<id>`).
        // Since C3h the Durable Object enforces the route's void rule itself:
        // only a POS charge (negative amount, `pos:` note prefix), and only
        // when the reversal keeps the balance at or below MAX_BALANCE. The
        // predicate is hand-mirrored here — the Durable Object must not
        // import a handler — and pinned to the real one by the /void cases
        // of tests/do/mockConformanceCases.ts.
        const body = await parseJsonBody<{ transactionId: number }>(request);
        if (body === null) {
          return invalidJsonBodyResponse();
        }
        const { transactionId } = body;
        const existing = transactions.get(idStr) || [];
        const txn = existing.find((t) => t.id === transactionId);

        if (!txn) {
          return Response.json({ ok: false, reason: "Transaction not found" }, { status: 404 });
        }
        if (txn.voided_at != null) {
          return Response.json({ ok: false, reason: "Transaction already voided" }, { status: 400 });
        }
        if (!(txn.amount < 0 && typeof txn.note === "string" && txn.note.startsWith("pos:"))) {
          return Response.json({ ok: false, reason: "Only POS charges can be voided" }, { status: 400 });
        }

        const voidAmount = Math.abs(txn.amount);
        const current = cardStates.get(idStr) || getDefaultState();
        const currentBalance = current.balance ?? 0;
        if (currentBalance + voidAmount > MAX_BALANCE) {
          return Response.json({ ok: false, reason: "Balance would exceed maximum", balance: currentBalance }, { status: 400 });
        }
        const newBalance = currentBalance + voidAmount;
        const now = Math.floor(Date.now() / 1000);

        txn.voided_at = now;
        cardStates.set(idStr, { ...current, balance: newBalance });

        const newTransaction: Transaction = {
          id: nextTxnId(idStr),
          counter: null,
          amount: voidAmount,
          balance_after: newBalance,
          created_at: now,
          note: `void:${transactionId}`,
          voided_at: null,
          idempotency_key: null,
        };
        transactions.set(idStr, [...existing, newTransaction]);

        return Response.json({
          ok: true,
          balance: newBalance,
          voidedTransaction: {
            id: txn.id,
            amount: txn.amount,
            balance_after: txn.balance_after,
            note: txn.note,
          },
          newTransaction: {
            id: newTransaction.id,
            amount: newTransaction.amount,
            balance_after: newTransaction.balance_after,
            created_at: newTransaction.created_at,
          },
        });
      }

      if (request.method === "POST" && url.pathname === "/deliver-keys") {
        const current = cardStates.get(idStr) || getDefaultState();
        const now = Math.floor(Date.now() / 1000);
        const newState: CardState = {
          ...current,
          state: "keys_delivered",
          latest_issued_version: current.latest_issued_version + 1,
          keys_delivered_at: now,
          active_version: null,
          activated_at: null,
          terminated_at: null,
          // Real DO (cardStateHandlers.handleDeliverKeys): the conflict
          // UPDATE clears wipe_keys_fetched_at, and first_seen_at is
          // COALESCE(existing, now) — set on the fresh insert path.
          wipe_keys_fetched_at: null,
          balance: current.balance ?? 0,
          first_seen_at: current.first_seen_at ?? now,
        };
        cardStates.set(idStr, newState);
        return Response.json({ ...newState, version: newState.latest_issued_version });
      }

      if (request.method === "POST" && url.pathname === "/activate") {
        const body = await parseJsonBody<{ active_version: number; proves_new_keys?: boolean }>(request);
        if (body === null) {
          return invalidJsonBodyResponse();
        }
        const { active_version, proves_new_keys } = body;
        // Real DO (cardStateHandlers.handleActivate): integer >= 1 or 400.
        if (!Number.isInteger(active_version) || (active_version as number) < 1) {
          return Response.json({ error: "Invalid active_version" }, { status: 400 });
        }
        const current = cardStates.get(idStr) || getDefaultState();
        // Real DO (cardStateHandlers.handleActivate, C3e): an activation
        // deletes no withdrawal claim and no counter mark — they are filed
        // per key version. Only the K1_FRESH challenges (single-use
        // authorizations, not claims) are cleared, and only when the tap
        // proved the newest issued keys, the card is still keys_delivered,
        // and that version is above 1.
        if (proves_new_keys === true && cardStates.has(idStr)
          && current.state === "keys_delivered"
          && current.latest_issued_version === active_version
          && active_version > 1) {
          k1Challenges.delete(idStr);
        }
        const now = Math.floor(Date.now() / 1000);
        const newState: CardState = {
          ...current,
          state: "active",
          // Real DO: fresh INSERT seeds latest_issued_version = active_version;
          // the conflict UPDATE leaves latest_issued_version (and
          // keys_delivered_at / wipe_keys_fetched_at) untouched and only
          // clears terminated_at.
          latest_issued_version: cardStates.has(idStr) ? current.latest_issued_version : active_version,
          active_version,
          activated_at: now,
          terminated_at: null,
          balance: current.balance ?? 0,
        };
        cardStates.set(idStr, newState);
        return Response.json(newState);
      }

      if (request.method === "POST" && url.pathname === "/terminate") {
        const current = cardStates.get(idStr) || getDefaultState();
        const now = Math.floor(Date.now() / 1000);
        const newState: CardState = {
          ...current,
          state: "terminated",
          terminated_at: now,
          balance: current.balance ?? 0,
        };
        cardStates.set(idStr, newState);
        // Real DO (cardStateHandlers.handleTerminate): terminate PRESERVES the tap
        // claims and the counter high-water mark (ledger FINDING-3), so a recorded
        // callback cannot be settled twice. Only the wipe paths clear them.
        return Response.json(newState);
      }

      if (request.method === "POST" && url.pathname === "/request-wipe") {
        // Real DO (cardStateHandlers.handleRequestWipe): UPDATE ... RETURNING
        // the full card_state row; no row → 404 {state:"new"}.
        const current = cardStates.get(idStr);
        if (!current) {
          return Response.json({ state: "new" }, { status: 404 });
        }
        const now = Math.floor(Date.now() / 1000);
        const newState: CardState = {
          ...current,
          state: "wipe_requested",
          wipe_keys_fetched_at: now,
          balance: current.balance ?? 0,
        };
        cardStates.set(idStr, newState);
        return Response.json(newState);
      }

      if (request.method === "POST" && url.pathname === "/k1-issue") {
        const body = await parseJsonBody<{ counterValue: number; maxAgeSec?: number }>(request);
        if (body === null) {
          return invalidJsonBodyResponse();
        }
        const { counterValue, maxAgeSec } = body;
        if (!Number.isInteger(counterValue) || counterValue < 0) {
          return Response.json({ error: "Invalid counter value" }, { status: 400 });
        }
        const now = Math.floor(Date.now() / 1000);
        const challenges = challengesFor(idStr);
        if (Number.isInteger(maxAgeSec) && (maxAgeSec as number) > 0) {
          for (const [k1, ch] of challenges) {
            if (ch.created_at < now - (maxAgeSec as number)) challenges.delete(k1);
          }
        }
        const bytes = new Uint8Array(16);
        crypto.getRandomValues(bytes);
        const k1 = [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
        challenges.set(k1, { counter: counterValue, created_at: now });
        return Response.json({ k1 });
      }

      if (request.method === "POST" && url.pathname === "/k1-verify") {
        const body = await parseJsonBody<{ k1: string; counterValue: number; ttlSeconds?: number }>(request);
        if (body === null) {
          return invalidJsonBodyResponse();
        }
        const { k1, counterValue, ttlSeconds } = body;
        if (typeof k1 !== "string" || k1.length === 0 || !Number.isInteger(counterValue) || counterValue < 0) {
          return Response.json({ valid: false, reason: "Invalid k1 verify request" }, { status: 400 });
        }
        const challenges = challengesFor(idStr);
        const row = challenges.get(k1);
        if (!row) {
          return Response.json({ valid: false, reason: "Unknown or already used k1" });
        }
        if (row.counter !== counterValue) {
          return Response.json({ valid: false, reason: "k1 does not match this card tap" });
        }
        const ttl = Number.isInteger(ttlSeconds) && (ttlSeconds as number) > 0 ? (ttlSeconds as number) : 0;
        const expired = row.created_at + ttl <= Math.floor(Date.now() / 1000);
        challenges.delete(k1);
        if (expired) {
          return Response.json({ valid: false, reason: "k1 challenge expired" });
        }
        return Response.json({ valid: true });
      }

      if (request.method === "POST" && url.pathname === "/check") {
        const body = await parseJsonBody<{ counterValue: number; keyVersion?: number }>(request);
        if (body === null) {
          return invalidJsonBodyResponse();
        }
        const { counterValue, keyVersion } = body;
        if (!Number.isInteger(counterValue) || counterValue < 0) {
          return Response.json({ accepted: false, reason: "Invalid counter value" }, { status: 400 });
        }
        if (keyVersion !== undefined) {
          // Real DO (tapHandlers.checkVersionedCounter, C3e): the mark of ONE key version.
          if (!Number.isInteger(keyVersion) || keyVersion < 1) {
            return Response.json({ accepted: false, reason: "Invalid key version" }, { status: 400 });
          }
          const mark = marksFor(idStr).get(keyVersion) ?? null;
          if (mark !== null && counterValue <= mark) {
            return Response.json({ accepted: false, reason: "Counter replay detected — tap rejected", lastCounter: mark }, { status: 409 });
          }
          marksFor(idStr).set(keyVersion, counterValue);
          raiseGlobalMark(idStr, counterValue);
          return Response.json({ accepted: true, lastCounter: counterValue });
        }
        const lastCounter = counters.has(idStr) ? counters.get(idStr)! : null;

        if (lastCounter !== null && counterValue <= lastCounter) {
          return Response.json(
            {
              accepted: false,
              reason: "Counter replay detected — tap rejected",
              lastCounter,
            },
            { status: 409 }
          );
        }

        counters.set(idStr, counterValue);
        return Response.json({ accepted: true, lastCounter: counterValue });
      }

      if (request.method === "POST" && url.pathname === "/check-readonly") {
        const body = await parseJsonBody<{ counterValue: number; keyVersion?: number }>(request);
        if (body === null) {
          return invalidJsonBodyResponse();
        }
        const { counterValue, keyVersion } = body;
        if (!Number.isInteger(counterValue) || counterValue < 0) {
          return Response.json({ accepted: false, reason: "Invalid counter value" }, { status: 400 });
        }
        if (keyVersion !== undefined) {
          // Real DO (tapHandlers.checkVersionedCounter, C3e): read-only — nothing advances.
          if (!Number.isInteger(keyVersion) || keyVersion < 1) {
            return Response.json({ accepted: false, reason: "Invalid key version" }, { status: 400 });
          }
          const mark = marksFor(idStr).get(keyVersion) ?? null;
          if (mark !== null && counterValue <= mark) {
            return Response.json({ accepted: false, reason: "Counter replay detected — tap rejected", lastCounter: mark }, { status: 409 });
          }
          return Response.json({ accepted: true, lastCounter: mark });
        }
        const lastCounter = counters.has(idStr) ? counters.get(idStr)! : null;

        if (lastCounter !== null && counterValue <= lastCounter) {
          return Response.json(
            {
              accepted: false,
              reason: "Counter replay detected — tap rejected",
              lastCounter,
            },
            { status: 409 }
          );
        }

        return Response.json({ accepted: true, lastCounter });
      }

      if (request.method === "POST" && url.pathname === "/record-read") {
        const body = await parseJsonBody<{
          counterValue: number;
          keyVersion?: number;
          userAgent?: string;
          requestUrl?: string;
        }>(request);
        if (body === null) {
          return invalidJsonBodyResponse();
        }
        const { counterValue, userAgent, requestUrl, keyVersion } = body;
        if (keyVersion !== undefined && (!Number.isInteger(keyVersion) || keyVersion < 1)) {
          return Response.json({ recorded: false, reason: "Invalid key version" }, { status: 400 });
        }
        // Real DO (tapHandlers.handleRecordRead): invalid/absent counter
        // falls back to Date.now() so the read row is still recorded.
        const counter: number =
          Number.isInteger(counterValue) && counterValue >= 0 ? counterValue : Date.now();
        const claimVersion = keyVersion ?? currentKeyVersion(idStr);
        const tapKey = `${idStr}:${counter}`;
        if (!taps.has(tapKey)) {
          const now = Math.floor(Date.now() / 1000);
          taps.set(tapKey, {
            counter,
            bolt11: null,
            status: "read",
            payment_hash: null,
            amount_msat: null,
            user_agent: userAgent || null,
            request_url: requestUrl || null,
            created_at: now,
            updated_at: now,
            key_version: claimVersion,
          });
        }
        // Real DO (C3e): the withdraw request files an UNCLAIMED row under its
        // key version; an existing row is never touched.
        if (!claimsFor(idStr).has(`${claimVersion}:${counter}`)) {
          const now = Math.floor(Date.now() / 1000);
          claimsFor(idStr).set(`${claimVersion}:${counter}`, { bolt11: null, status: "read", amount_msat: null, created_at: now, updated_at: now });
        }
        return Response.json({ recorded: true });
      }

      if (request.method === "POST" && url.pathname === "/record-tap") {
        const body = await parseJsonBody<{
          counterValue: number;
          keyVersion?: number;
          bolt11?: string;
          amountMsat?: number;
          userAgent?: string;
          requestUrl?: string;
        }>(request);
        if (body === null) {
          return invalidJsonBodyResponse();
        }
        const { counterValue, bolt11, amountMsat, userAgent, requestUrl, keyVersion } = body;
        if (!Number.isInteger(counterValue) || counterValue < 0) {
          return Response.json({ accepted: false, reason: "Invalid counter value" }, { status: 400 });
        }
        if (keyVersion !== undefined && (!Number.isInteger(keyVersion) || keyVersion < 1)) {
          return Response.json({ accepted: false, reason: "Invalid key version" }, { status: 400 });
        }
        const lastCounter = counters.has(idStr) ? counters.get(idStr)! : null;

        if (keyVersion !== undefined) {
          // Real DO (tapHandlers.recordVersionedTap, C3e): the claim gate of
          // THIS version comes first and is unconditional; then the mark of
          // this version; nothing is written for a refused request.
          const mark = marksFor(idStr).get(keyVersion) ?? null;
          if (findClaim(idStr, keyVersion, counterValue)) {
            return Response.json({ accepted: false, reason: "Tap already claimed", lastCounter: mark }, { status: 409 });
          }
          if (mark !== null && counterValue <= mark) {
            return Response.json({ accepted: false, reason: "Counter replay detected — tap rejected", lastCounter: mark }, { status: 409 });
          }
          marksFor(idStr).set(keyVersion, counterValue);
          raiseGlobalMark(idStr, counterValue);
          writeClaim(idStr, keyVersion, counterValue, "pending", bolt11 || null, amountMsat || null);
          writeTapRow(idStr, counterValue, "pending", bolt11 || null, amountMsat || null, userAgent || null, requestUrl || null, keyVersion);
          return Response.json({ accepted: true, lastCounter: counterValue, tapRecorded: true });
        }

        // Without a key version (real DO, C3e): the GLOBAL mark, then the
        // claim gate of ANY version — both read before anything is written.
        // A step-1-advanced counter (check at step 1 wrote last_counter ==
        // counterValue) is a 409 here and the callback proceeds via
        // /claim-tap's read-row path.
        if (lastCounter !== null && counterValue <= lastCounter) {
          return Response.json(
            {
              accepted: false,
              reason: "Counter replay detected — tap rejected",
              lastCounter,
            },
            { status: 409 }
          );
        }
        if (findClaim(idStr, null, counterValue)) {
          return Response.json({ accepted: false, reason: "Tap already claimed", lastCounter }, { status: 409 });
        }

        raiseGlobalMark(idStr, counterValue);
        const claimVersion = currentKeyVersion(idStr);
        writeClaim(idStr, claimVersion, counterValue, "pending", bolt11 || null, amountMsat || null);
        writeTapRow(idStr, counterValue, "pending", bolt11 || null, amountMsat || null, userAgent || null, requestUrl || null, claimVersion);

        return Response.json({ accepted: true, lastCounter: counterValue, tapRecorded: true });
      }

      if (request.method === "POST" && url.pathname === "/claim-tap") {
        const body = await parseJsonBody<{
          counter: number;
          keyVersion?: number;
          bolt11?: string;
          amountMsat?: number;
        }>(request);
        if (body === null) {
          return invalidJsonBodyResponse();
        }
        const { counter, bolt11, amountMsat, keyVersion } = body;
        if (!Number.isInteger(counter) || counter < 0) {
          return Response.json({ claimed: false, reason: "Invalid counter" }, { status: 400 });
        }
        if (keyVersion !== undefined && (!Number.isInteger(keyVersion) || keyVersion < 1)) {
          return Response.json({ claimed: false, reason: "Invalid key version" }, { status: 400 });
        }
        const tapKey = `${idStr}:${counter}`;
        const now = Math.floor(Date.now() / 1000);

        if (keyVersion !== undefined) {
          // Real DO (tapHandlers.claimVersionedTap, C3e): the claim of THIS
          // version decides; first callback wins.
          const claim = findClaim(idStr, keyVersion, counter);
          if (claim) {
            return Response.json(
              { claimed: false, reason: "Tap already claimed", ...(claim.bolt11 ? { bolt11: claim.bolt11 } : {}) },
              { status: 409 }
            );
          }
          const existing = claimsFor(idStr).get(`${keyVersion}:${counter}`);
          const status = existing?.status === "read" && !existing.bolt11 ? "paying" : "pending";
          writeClaim(idStr, keyVersion, counter, status, bolt11 || null, amountMsat ?? null);
          // The settlement record is keyed by counter alone.
          const row = taps.get(tapKey);
          taps.set(tapKey, {
            counter,
            bolt11: bolt11 || null,
            status,
            payment_hash: row?.payment_hash ?? null,
            amount_msat: amountMsat ?? row?.amount_msat ?? null,
            user_agent: row?.user_agent ?? null,
            request_url: row?.request_url ?? null,
            created_at: row?.created_at ?? now,
            updated_at: now,
            key_version: keyVersion,
          });
          return Response.json({ claimed: true });
        }

        const tap = taps.get(tapKey);

        if (!tap) {
          // Real DO (C3e): a claim under another version refuses the counter just the same.
          if (findClaim(idStr, null, counter)) {
            return Response.json({ claimed: false, reason: "Tap already claimed" }, { status: 409 });
          }
          const claimVersion = currentKeyVersion(idStr);
          taps.set(tapKey, {
            counter,
            bolt11: bolt11 || null,
            status: "pending",
            payment_hash: null,
            amount_msat: amountMsat ?? null,
            user_agent: null,
            request_url: null,
            created_at: now,
            updated_at: now,
            key_version: claimVersion,
          });
          writeClaim(idStr, claimVersion, counter, "pending", bolt11 || null, amountMsat ?? null);
          return Response.json({ claimed: true });
        }

        if (tap.bolt11) {
          return Response.json(
            { claimed: false, reason: "Tap already claimed", bolt11: tap.bolt11 },
            { status: 409 }
          );
        }

        // Mirror the real DO's #85 first-callback-wins guard
        // (durableObjects/cardReplay/tapHandlers.ts): only a 'read' row (the
        // withdraw REQUEST, never a callback attempt) may be claimed. Any
        // 'pending'/'paying'/'completed'/'failed' row means a callback was
        // already attempted — replay must 409 even amount-only (bolt11 NULL).
        if (tap.status !== "read") {
          return Response.json(
            { claimed: false, reason: "Tap already claimed" },
            { status: 409 }
          );
        }

        // Real DO (C3e): a claim filed for this counter under another version refuses it too.
        if (findClaim(idStr, null, counter)) {
          return Response.json({ claimed: false, reason: "Tap already claimed" }, { status: 409 });
        }

        tap.bolt11 = bolt11 || null;
        tap.amount_msat = amountMsat ?? tap.amount_msat;
        tap.status = "paying";
        tap.updated_at = now;
        taps.set(tapKey, tap);
        writeClaim(idStr, currentKeyVersion(idStr), counter, "paying", bolt11 || null, amountMsat ?? null);

        return Response.json({ claimed: true });
      }

      // Real DO (tapHandlers.handleMarkTransmitted): written before the
      // payment request is sent — parity by construction of the statement
      // (status 'paying' + transmitted 1 in one write; FAULT-FINDING-3).
      if (request.method === "POST" && url.pathname === "/mark-transmitted") {
        const body = await parseJsonBody<{ counter: number }>(request);
        if (body === null) {
          return invalidJsonBodyResponse();
        }
        const { counter } = body;
        if (counter == null || !Number.isInteger(counter)) {
          return Response.json({ error: "Invalid counter" }, { status: 400 });
        }
        const tap = taps.get(`${idStr}:${counter}`);
        if (!tap) {
          return Response.json({ updated: false, error: "Tap not found" }, { status: 404 });
        }
        tap.transmitted = 1;
        tap.status = "paying";
        tap.updated_at = Math.floor(Date.now() / 1000);
        return Response.json({ updated: true });
      }

      // Real DO (tapHandlers.handleFindSettledInvoice, B3 duplicate debit):
      // the earliest `completed` tap of this card carrying exactly this
      // invoice, compared case-insensitively — SQLite's COLLATE NOCASE folds
      // ASCII letters only, so does this.
      if (request.method === "POST" && url.pathname === "/find-settled-invoice") {
        const body = await parseJsonBody<{ bolt11?: unknown }>(request);
        if (body === null) {
          return invalidJsonBodyResponse();
        }
        const foldAscii = (value: string): string => value.replace(/[A-Z]/g, (ch) => ch.toLowerCase());
        const bolt11 = typeof body.bolt11 === "string" ? body.bolt11 : "";
        if (bolt11.length === 0) {
          return Response.json({ error: "Missing bolt11" }, { status: 400 });
        }
        let match: TapRecord | null = null;
        for (const [key, tap] of taps.entries()) {
          if (!key.startsWith(`${idStr}:`) || tap.status !== "completed" || tap.bolt11 == null) continue;
          if (foldAscii(tap.bolt11) !== foldAscii(bolt11)) continue;
          if (!match || tap.counter < match.counter) match = tap;
        }
        return Response.json(match ? { settled: true, counter: match.counter } : { settled: false, counter: null });
      }

      if (request.method === "POST" && url.pathname === "/update-tap-status") {
        const body = await parseJsonBody<{
          counter: number;
          status: string;
          bolt11?: string;
          amountMsat?: number;
        }>(request);
        if (body === null) {
          return invalidJsonBodyResponse();
        }
        const { counter, status, bolt11, amountMsat } = body;

        if (counter == null || !status) {
          return Response.json({ error: "Missing counter or status" }, { status: 400 });
        }

        const validStatuses = ["read", "pending", "paying", "completed", "failed", "expired", "unknown"];
        if (!validStatuses.includes(status)) {
          return Response.json({ error: `Invalid status: ${status}` }, { status: 400 });
        }

        const tapKey = `${idStr}:${counter}`;
        const tap = taps.get(tapKey);

        if (!tap) {
          return Response.json({ updated: false });
        }

        const now = Math.floor(Date.now() / 1000);
        tap.status = status;
        tap.updated_at = now;
        if (bolt11 != null) tap.bolt11 = bolt11;
        if (amountMsat != null) tap.amount_msat = amountMsat;
        taps.set(tapKey, tap);

        return Response.json({ updated: true });
      }

      if (request.method === "GET" && url.pathname === "/analytics") {
        // Real DO (tapHandlers.handleAnalytics): one SQL aggregate.
        // COALESCE wraps only the *Msat sums (→ 0 on empty); the *Taps
        // counts are bare SUM(CASE...) → SQL NULL on an empty table, and
        // 'read'/'paying'/'expired' rows count in NO status bucket (only
        // totalTaps/totalMsat).
        let totalMsat = 0,
          completedMsat = 0,
          failedMsat = 0,
          pendingMsat = 0;
        let totalTaps = 0,
          completedTaps = 0,
          failedTaps = 0,
          pendingTaps = 0;
        for (const [key, tap] of taps) {
          if (key.startsWith(`${idStr}:`)) {
            totalTaps++;
            const amt = tap.amount_msat || 0;
            totalMsat += amt;
            if (tap.status === "completed") {
              completedTaps++;
              completedMsat += amt;
            } else if (tap.status === "failed") {
              failedTaps++;
              failedMsat += amt;
            } else if (tap.status === "pending") {
              pendingTaps++;
              pendingMsat += amt;
            }
          }
        }
        return Response.json({
          totalMsat,
          completedMsat,
          failedMsat,
          pendingMsat,
          totalTaps,
          completedTaps: totalTaps === 0 ? null : completedTaps,
          failedTaps: totalTaps === 0 ? null : failedTaps,
          pendingTaps: totalTaps === 0 ? null : pendingTaps,
        });
      }

      if (request.method === "GET" && url.pathname === "/list-taps") {
        // Real DO (tapHandlers.handleListTaps): limit parsed with a
        // non-finite fallback of 50 then clamped to [1,200]; tap rows are
        // fetched ORDER BY counter DESC LIMIT ?; card-lifecycle pseudo-rows
        // (provisioned/activated/terminated/wipe_requested, sourced from
        // card_state timestamps) are merged in; the merged list is sorted
        // created_at DESC with counter DESC tie-break, then sliced to
        // limit.
        let rawLimit = parseInt(url.searchParams.get("limit") || "50", 10);
        if (!Number.isFinite(rawLimit)) rawLimit = 50;
        const limit = Math.max(1, Math.min(rawLimit, 200));

        // Real DO: SELECT names its columns — `transmitted` is NOT among them
        // (it is export-state only), so the projection must not carry it.
        const tapRows = Array.from(taps.entries())
          .filter(([key]) => key.startsWith(`${idStr}:`))
          .map(([, t]) => ({
            counter: t.counter,
            bolt11: t.bolt11,
            status: t.status,
            payment_hash: t.payment_hash,
            amount_msat: t.amount_msat,
            user_agent: t.user_agent,
            request_url: t.request_url,
            created_at: t.created_at,
            updated_at: t.updated_at,
          }))
          .sort((a, b) => b.counter - a.counter)
          .slice(0, limit);

        const cardState = cardStates.get(idStr);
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

        const merged = [...tapRows, ...events].sort((a, b) => {
          const timeDiff = ((b.created_at as number) || 0) - ((a.created_at as number) || 0);
          if (timeDiff !== 0) return timeDiff;
          return ((b.counter as number) || 0) - ((a.counter as number) || 0);
        });

        return Response.json({ taps: merged.slice(0, limit) });
      }

      if (request.method === "POST" && url.pathname === "/mark-pending") {
        const body = await parseJsonBody<{
          key_provenance?: string;
          key_fingerprint?: string;
          key_label?: string;
        }>(request);
        if (body === null) {
          return invalidJsonBodyResponse();
        }
        const { key_provenance, key_fingerprint, key_label } = body;
        if (cardStates.has(idStr)) {
          return Response.json({
            state: cardStates.get(idStr)!.state,
            already_exists: true,
          });
        }
        const now = Math.floor(Date.now() / 1000);
        cardStates.set(idStr, {
          ...getDefaultState(),
          state: "pending",
          key_provenance: key_provenance || null,
          key_fingerprint: key_fingerprint || null,
          key_label: key_label || null,
          first_seen_at: now,
        });
        return Response.json({
          state: "pending",
          key_provenance: key_provenance || null,
          key_fingerprint: key_fingerprint || null,
          key_label: key_label || null,
          first_seen_at: now,
        });
      }

      if (request.method === "POST" && url.pathname === "/discover") {
        const body = await parseJsonBody<{
          key_provenance?: string;
          key_fingerprint?: string;
          key_label?: string;
          active_version?: number;
        }>(request);
        if (body === null) {
          return invalidJsonBodyResponse();
        }
        const { key_provenance, key_fingerprint, key_label, active_version } = body;
        const version = active_version || 1;
        const now = Math.floor(Date.now() / 1000);

        if (cardStates.has(idStr)) {
          const current = cardStates.get(idStr)!;
          if (current.state === "pending" || current.state === "legacy" || current.state === "new") {
            cardStates.set(idStr, {
              ...current,
              state: "discovered",
              active_version: version,
              key_provenance: key_provenance || current.key_provenance,
              key_fingerprint: key_fingerprint || current.key_fingerprint,
              key_label: key_label || current.key_label,
            });
          }
          return Response.json({ ...cardStates.get(idStr)!, already_exists: true });
        }

        cardStates.set(idStr, {
          ...getDefaultState(),
          state: "discovered",
          latest_issued_version: version,
          active_version: version,
          key_provenance: key_provenance || null,
          key_fingerprint: key_fingerprint || null,
          key_label: key_label || null,
          first_seen_at: now,
        });
        return Response.json({
          state: "discovered",
          latest_issued_version: version,
          active_version: version,
          key_provenance: key_provenance || null,
          key_fingerprint: key_fingerprint || null,
          key_label: key_label || null,
          first_seen_at: now,
        });
      }

      if (request.method === "GET" && url.pathname === "/export-state") {
        // Real DO (stateExportHandlers.handleExportState): table rows or
        // null when the (singleton) row is absent; taps scan in rowid
        // order (= counter ASC, counter IS the rowid alias) and
        // transactions in id ASC; card_config is the raw table row with
        // config_json as a STRING.
        const state = cardStates.get(idStr);
        const config = cardConfigs.get(idStr) as unknown as Record<string, unknown> | undefined;
        const counter = counters.get(idStr);
        const cardTaps = Array.from(taps.entries())
          .filter(([key]) => key.startsWith(`${idStr}:`))
          .map(([, t]) => ({
            counter: t.counter,
            bolt11: t.bolt11,
            status: t.status,
            payment_hash: t.payment_hash,
            amount_msat: t.amount_msat,
            user_agent: t.user_agent,
            request_url: t.request_url,
            created_at: t.created_at,
            updated_at: t.updated_at,
            transmitted: t.transmitted ?? null,
            // Real DO: the export selects the whole `taps` row, so the column
            // C3e added is in it — and /import-state does not restore it
            // (a restored row has no key version and counts for every version).
            key_version: t.key_version ?? null,
          }))
          .sort((a, b) => a.counter - b.counter);
        const cardTxns = (transactions.get(idStr) || [])
          .slice()
          .sort((a, b) => a.id - b.id)
          .map((t) => ({
            id: t.id,
            counter: t.counter,
            amount: t.amount,
            balance_after: t.balance_after,
            created_at: t.created_at,
            note: t.note,
            voided_at: t.voided_at ?? null,
            idempotency_key: t.idempotency_key ?? null,
          }));
        // Route-written configs export the RAW card_config row — the real
        // DO round-trips the stored config_json string verbatim (reserved
        // keys inside, invalid JSON and all); only externally seeded
        // logical configs synthesize a row.
        const rawRow = configRows.get(idStr);
        const configRow = rawRow
          ? {
              singleton: 1,
              K2: rawRow.K2,
              payment_method: rawRow.payment_method,
              config_json: rawRow.config_json,
              pull_payment_id: rawRow.pull_payment_id,
              updated_at: Math.floor(Date.now() / 1000),
            }
          : config
            ? (() => {
                const { K2, payment_method, pull_payment_id, ...rest } = config;
                return {
                  singleton: 1,
                  K2: K2 || null,
                  payment_method: payment_method || "fakewallet",
                  config_json: Object.keys(rest).length > 0 ? JSON.stringify(rest) : null,
                  pull_payment_id: pull_payment_id || null,
                  updated_at: Math.floor(Date.now() / 1000),
                };
              })()
            : null;
        return Response.json({
          version: 1,
          exported_at: Date.now(),
          replay_state: counter !== undefined ? { singleton: 1, last_counter: counter } : null,
          card_state: state ? { singleton: 1, ...state } : null,
          card_config: configRow,
          taps: cardTaps,
          transactions: cardTxns,
        });
      }

      if (request.method === "POST" && url.pathname === "/import-state") {
        const body = await parseJsonBody<Record<string, unknown>>(request);
        if (body === null) {
          return invalidJsonBodyResponse();
        }
        if (body.version !== 1) {
          return Response.json({ error: "Unsupported export version" }, { status: 400 });
        }
        const importedState = body.card_state as Record<string, unknown> | null;
        const importedConfig = body.card_config as Record<string, unknown> | null;
        const importedReplay = body.replay_state as Record<string, unknown> | null;
        const importedTaps = body.taps as Array<Record<string, unknown>> | undefined;
        const importedTxns = body.transactions as Array<Record<string, unknown>> | undefined;

        // ops#42 pre-validate parity, ops#67 dedupe: the real handler's
        // own validator runs here (same predicate, messages, and
        // rowid-then-reserved ordering as handleImportState) — parity by
        // construction, imported instead of hand-synced.
        const rowidError = validateImportRowidBinds(body as unknown as CardExportData);
        if (rowidError !== null) {
          return rowidError;
        }

        // ops#65 pre-validate parity, ops#67 dedupe pattern: the real
        // handler's own required-field validator runs here (same fields
        // and messages as handleImportState — replay_state.last_counter;
        // card_state.state/.latest_issued_version, balance is defaulted
        // ?? 0 and NOT validated; taps[].created_at/.updated_at;
        // transactions[].amount/.balance_after/.created_at). Verified on
        // the real stub: the NOT NULL violation is another escaped jsg
        // class (SQLITE_CONSTRAINT_NOTNULL rejects the stub RPC outside
        // the dispatcher's catch), so this pre-DELETE 400 is the only
        // dispatcher-controlled surface.
        const requiredFieldError = validateImportRequiredFields(body as unknown as CardExportData);
        if (requiredFieldError !== null) {
          return requiredFieldError;
        }

        const numericFieldError = validateImportNumericFields(body as unknown as CardExportData);
        if (numericFieldError !== null) {
          return numericFieldError;
        }

        // ops#71 pre-validate parity, ops#67 dedupe pattern: duplicate
        // effective rowid keys (incl. coercion-equal forms and the
        // body-deterministic taps auto-assign simulation) are rejected
        // with the dispatcher's 400 before any DELETE — the real stub's
        // UNIQUE violation escapes the catch with the import partially
        // applied, and this mock previously 200'd with silent
        // last-write-wins. transactions: explicit-vs-explicit only
        // (AUTOINCREMENT nulls assign from the persisted sequence
        // high-water, invisible to a body-only pass).
        const duplicateRowidError = validateImportDuplicateRowids(body as unknown as CardExportData);
        if (duplicateRowidError !== null) {
          return duplicateRowidError;
        }

        // Real DO (ops#43): reserved keys planted inside config_json are
        // rejected with a 400 BEFORE any table DELETE — a refused import
        // leaves existing state untouched. Unparseable config_json passes
        // the guard and is restored verbatim.
        if (importedConfig) {
          const reserved = reservedKeysInConfigJson(importedConfig.config_json);
          if (reserved.length > 0) {
            return Response.json(
              {
                error: "Reserved keys in card_config.config_json are not importable",
                reserved_keys: reserved,
              },
              { status: 400 }
            );
          }
        }

        // Real DO: DELETEs every table FIRST (restores run in insert
        // order below). All NOT NULL and rowid-alias failure classes are
        // rejected pre-DELETE above (ops#42/ops#65), so no internal-error
        // path remains on this route.
        counters.delete(idStr);
        cardStates.delete(idStr);
        cardConfigs.delete(idStr);
        configRows.delete(idStr);
        for (const key of [...taps.keys()]) {
          if (key.startsWith(`${idStr}:`)) taps.delete(key);
        }
        transactions.set(idStr, []);

        if (importedReplay) {
          counters.set(idStr, Number(importedReplay.last_counter) || 0);
        }
        if (importedState) {
          cardStates.set(idStr, {
            state: String(importedState.state),
            latest_issued_version: Number(importedState.latest_issued_version) || 0,
            active_version: importedState.active_version != null ? Number(importedState.active_version) : null,
            activated_at: importedState.activated_at != null ? Number(importedState.activated_at) : null,
            terminated_at: importedState.terminated_at != null ? Number(importedState.terminated_at) : null,
            keys_delivered_at: importedState.keys_delivered_at != null ? Number(importedState.keys_delivered_at) : null,
            wipe_keys_fetched_at: importedState.wipe_keys_fetched_at != null ? Number(importedState.wipe_keys_fetched_at) : null,
            balance: Number(importedState.balance) || 0,
            key_provenance: (importedState.key_provenance as string) || null,
            key_fingerprint: (importedState.key_fingerprint as string) || null,
            key_label: (importedState.key_label as string) || null,
            first_seen_at: importedState.first_seen_at != null ? Number(importedState.first_seen_at) : null,
          });
        }
        if (importedConfig) {
          // Real DO: the card_config row is restored verbatim — typed
          // columns with their own ?? fallbacks, config_json as the RAW
          // string. Reserved keys inside config_json never reach this
          // point (rejected above, ops#43); non-reserved extras resurface
          // via get-config's extras spread over the typed columns.
          const row: ConfigRow = {
            K2: (importedConfig.K2 as string) ?? null,
            payment_method: String(importedConfig.payment_method ?? "fakewallet"),
            config_json: (importedConfig.config_json as string) ?? null,
            pull_payment_id: (importedConfig.pull_payment_id as string) ?? null,
          };
          configRows.set(idStr, row);
          setLogicalConfig(idStr, projectConfigRow(row) as unknown as CardConfig);
        }
        if (Array.isArray(importedTaps)) {
          for (const t of importedTaps) {
            // INTEGER PRIMARY KEY parity: a NULL counter is auto-assigned
            // as largest-rowid-so-far + 1 (SQLite semantics — a negative
            // explicit counter pulls the next auto-assign DOWN, e.g.
            // [-5, null] lands the null on -4; an empty table counts
            // from 0). Non-integer binds, null required fields, and
            // duplicate effective rowids never reach here — the
            // pre-DELETE validators above reject them with the
            // dispatcher's 400 (ops#42/ops#65/ops#71).
            let tCounter = Number(t.counter);
            if (t.counter == null) {
              let largest: number | null = null;
              for (const key of taps.keys()) {
                if (key.startsWith(`${idStr}:`)) {
                  const k = Number(key.slice(idStr.length + 1));
                  if (Number.isFinite(k)) largest = largest == null ? k : Math.max(largest, k);
                }
              }
              tCounter = (largest ?? 0) + 1;
            }
            taps.set(`${idStr}:${tCounter}`, {
              counter: tCounter,
              bolt11: (t.bolt11 as string) || null,
              status: String(t.status || "pending"),
              payment_hash: (t.payment_hash as string) || null,
              amount_msat: t.amount_msat != null ? Number(t.amount_msat) : null,
              user_agent: (t.user_agent as string) || null,
              request_url: (t.request_url as string) || null,
              created_at: Number(t.created_at) || 0,
              updated_at: Number(t.updated_at) || 0,
              // Real DO (C3c L2): restore preserves taps.transmitted when present
              // (absent/null defaults to null); transactions.idempotency_key is
              // still intentionally not restored.
              transmitted: t.transmitted != null ? Number(t.transmitted) : null,
            });
          }
        }
        if (Array.isArray(importedTxns)) {
          // AUTOINCREMENT parity (ops#65): the table was DELETEd above but
          // sqlite_sequence keeps its high-water mark; a NULL id binds to
          // max(high-water, ids seen so far in this batch) + 1, exactly as
          // SQLite assigns rowids insert-by-insert (verified on the real
          // stub: seeded credit id 1 → imported null id lands on 2).
          let runningMax = txnSeq.get(idStr) ?? 0;
          const txns: Transaction[] = importedTxns.map((t) => {
            const id = t.id != null ? Number(t.id) : runningMax + 1;
            runningMax = Math.max(runningMax, id);
            return {
              id,
              counter: t.counter != null ? Number(t.counter) : null,
              amount: Number(t.amount) || 0,
              balance_after: Number(t.balance_after) || 0,
              created_at: Number(t.created_at) || 0,
              note: (t.note as string) || null,
              voided_at: t.voided_at != null ? Number(t.voided_at) : null,
              // Real DO: the import INSERT names its columns and does not
              // restore idempotency keys (PAYMENT-INTENTS.md §1).
              idempotency_key: null,
            };
          });
          transactions.set(idStr, txns);
          txnSeq.set(idStr, runningMax);
        }

        return Response.json({
          restored: true,
          tables: {
            replay_state: importedReplay ? 1 : 0,
            card_state: importedState ? 1 : 0,
            card_config: importedConfig ? 1 : 0,
            taps: Array.isArray(importedTaps) ? importedTaps.length : 0,
            transactions: Array.isArray(importedTxns) ? importedTxns.length : 0,
          },
        });
      }

      return new Response("Not found", { status: 404 });
  };

  const makeStub = (idStr: string): DurableObjectStub<undefined> => ({
    fetch: async (request: Request): Promise<Response> => {
      // Mirror the real DO dispatcher (durableObjects/CardReplayStore.ts,
      // ops#57 remove disposition): every body-parsing route now uses
      // parseJsonBody() (ops#35 safe-parse), so no SyntaxError can escape
      // a handler and the dispatcher's catch maps any unhandled error to
      // the documented 500. The former SyntaxError→400 mirror branch was
      // removed with the real one — handlers own the 400 directly.
      try {
        return await routeRequest(idStr, request);
      } catch {
        return Response.json({ error: "Internal error" }, { status: 500 });
      }
    },
    // Mirror the typed RPC method (CardReplayStore.getBalanceRpc): null when
    // this card has no state at all; otherwise the number GET /balance answers.
    getBalanceRpc: async (): Promise<{ balance: number } | null> => {
      const state = cardStates.get(idStr);
      return state === undefined ? null : { balance: state.balance ?? 0 };
    },
  }) as unknown as DurableObjectStub<undefined>;

  return {
    newUniqueId: () => toId(`unique-${Date.now()}-${Math.random().toString(36).slice(2)}`),
    idFromName: (name: string) => toId(name),
    idFromString: (id: string) => toId(id),
    get: (id: DurableObjectId) => makeStub(fromId(id)),
    getByName: (name: string) => makeStub(name.toLowerCase()),
    jurisdiction: () => makeReplayNamespace({}, {}) as unknown as DurableObjectNamespace<undefined>,
    __counters: counters,
    __taps: taps,
    __cardStates: cardStates,
    __cardConfigs: cardConfigs,
    __transactions: transactions,
    __k1Challenges: k1Challenges,
    __activate(uid: string, version: number = 1) {
      cardStates.set(uid.toLowerCase(), {
        state: "active",
        latest_issued_version: version,
        active_version: version,
        activated_at: Math.floor(Date.now() / 1000),
        terminated_at: null,
        keys_delivered_at: null,
        wipe_keys_fetched_at: null,
        balance: 0,
        key_provenance: null,
        key_fingerprint: null,
        key_label: null,
        first_seen_at: null,
      });
    },
  };
};
