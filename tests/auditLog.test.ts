import { afterEach, vi } from "vitest";
import { recordAuditEvent, _listAuditEvents, listAuditEventsWithStatus } from "../utils/auditLog.js";
import type { Env } from "../types/core.js";
import { logger } from "../utils/logger.js";

afterEach(() => {
  vi.restoreAllMocks();
});

type KvStore = Record<string, { value: string; opts?: { expirationTtl?: number } }>;

function makeKvEnv(store: KvStore = {} as KvStore): Env & { __store: KvStore } {
  return {
    UID_CONFIG: {
      get: async (key: string) => (store as Record<string, unknown>)[key] != null ? ((store as Record<string, unknown>)[key] as { value: string }).value : null,
      put: async (key: string, val: string, opts?: { expirationTtl?: number }) => { store[key] = { value: val, opts }; },
      list: async ({ prefix, limit } = {} as { prefix?: string; limit?: number }) => {
        const keys = Object.keys(store)
          .filter(k => k.startsWith(prefix || ""))
          .sort()
          .slice(0, limit || 100)
          .map(k => ({ name: k }));
        return { keys, list_complete: true, cursor: null };
      },
    } as unknown as KVNamespace,
    __store: store,
  } as Env & { __store: KvStore };
}

describe("auditLog", () => {
  describe("recordAuditEvent", () => {
    it("stores audit event in KV", async () => {
      const env = makeKvEnv();
      await recordAuditEvent(env, {
        action: "topup",
        uidHex: "ff000000000001",
        operatorShiftId: "shift-123",
        details: { amount: 100, balance: 200 },
      });

      const keys = Object.keys(env.__store).filter(k => k.startsWith("audit_log:"));
      expect(keys).toHaveLength(1);
      const entry = JSON.parse(env.__store[keys[0]!]!.value);
      expect(entry.action).toBe("topup");
      expect(entry.uid).toBe("ff000000000001");
      expect(entry.operator).toBe("shift-123");
      expect(entry.details.amount).toBe(100);
      expect(entry.timestamp).toBeGreaterThan(0);
    });

    it("sets TTL on audit entries", async () => {
      const env = makeKvEnv();
      await recordAuditEvent(env, { action: "refund", uidHex: "ff000000000002" });
      const key = Object.keys(env.__store).find(k => k.startsWith("audit_log:"));
      expect(env.__store[key!]!.opts!.expirationTtl).toBe(90 * 24 * 60 * 60);
    });

    it("silently fails when UID_CONFIG is missing", async () => {
      await expect(recordAuditEvent({} as Env, { action: "test" })).resolves.toBeUndefined();
    });

    it("silently fails on KV write error", async () => {
      const env = { UID_CONFIG: { put: async () => { throw new Error("KV down"); } } } as unknown as Env;
      await expect(recordAuditEvent(env, { action: "test" })).resolves.toBeUndefined();
    });

    it("generates unique IDs for concurrent events", async () => {
      const env = makeKvEnv();
      await Promise.all([
        recordAuditEvent(env, { action: "topup", uidHex: "ff000000000001" }),
        recordAuditEvent(env, { action: "refund", uidHex: "ff000000000002" }),
      ]);
      const keys = Object.keys(env.__store).filter(k => k.startsWith("audit_log:"));
      expect(keys).toHaveLength(2);
    });
  });

  describe("_listAuditEvents", () => {
    it("returns sorted audit events (newest first)", async () => {
      const store: Record<string, string> = {
        "audit_log:1000-aaaa": JSON.stringify({ id: "1000-aaaa", timestamp: 1000, action: "topup" }),
        "audit_log:2000-bbbb": JSON.stringify({ id: "2000-bbbb", timestamp: 2000, action: "refund" }),
        "audit_log:1500-cccc": JSON.stringify({ id: "1500-cccc", timestamp: 1500, action: "pos_charge" }),
      };
      const env = {
        UID_CONFIG: {
          get: async (key: string) => store[key] ?? null,
          list: async () => ({
            keys: Object.keys(store).map(k => ({ name: k })),
            list_complete: true,
            cursor: null,
          }),
        },
      } as unknown as Env;

      const result = await _listAuditEvents(env);
      expect(result.events).toHaveLength(3);
      expect(result.events[0]!.timestamp).toBe(2000);
      expect(result.events[1]!.timestamp).toBe(1500);
      expect(result.events[2]!.timestamp).toBe(1000);
    });

    it("returns empty when no events", async () => {
      const env = makeKvEnv();
      const result = await _listAuditEvents(env);
      expect(result.events).toEqual([]);
    });

    it("skips corrupted entries", async () => {
      const store: Record<string, string> = {
        "audit_log:1000-aaaa": "not-json",
        "audit_log:2000-bbbb": JSON.stringify({ id: "2000-bbbb", timestamp: 2000, action: "topup" }),
      };
      const env = {
        UID_CONFIG: {
          get: async (key: string) => store[key] ?? null,
          list: async () => ({
            keys: Object.keys(store).map(k => ({ name: k })),
            list_complete: true,
            cursor: null,
          }),
        },
      } as unknown as Env;

      const result = await _listAuditEvents(env);
      expect(result.events).toHaveLength(1);
      expect(result.events[0]!.action).toBe("topup");
    });

    it("returns empty when UID_CONFIG is missing", async () => {
      const result = await _listAuditEvents({} as Env);
      expect(result.events).toEqual([]);
    });

    it("handles KV list error gracefully", async () => {
      const env = { UID_CONFIG: { list: async () => { throw new Error("KV down"); } } } as unknown as Env;
      const result = await _listAuditEvents(env);
      expect(result.events).toEqual([]);
    });
  });

  describe("listAuditEventsWithStatus", () => {
    it("lists what the best-effort reader lists", async () => {
      const env = makeKvEnv();
      await recordAuditEvent(env, { action: "topup", uidHex: "04aaaaaaaaaaaa", details: { amount: 100 } });
      await recordAuditEvent(env, { action: "charge", uidHex: "04bbbbbbbbbbbb", details: { amount: 25 } });
      const result = await listAuditEventsWithStatus(env);
      expect(result.events.map((e) => e.action).sort()).toEqual(["charge", "topup"]);
      expect(result).toEqual(await _listAuditEvents(env));
    });

    // A report must not answer "nothing happened" because the store could not be read (D-039).
    it("lets a failed listing through", async () => {
      const env = { UID_CONFIG: { list: async () => { throw new Error("KV down"); } } } as unknown as Env;
      await expect(listAuditEventsWithStatus(env)).rejects.toThrow("KV down");
    });

    // The best-effort reader answers empty for it, where it used to drop the one entry.
    it("answers empty, and says so, when one entry cannot be read", async () => {
      const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
      const env = {
        UID_CONFIG: {
          list: async () => ({ keys: [{ name: "audit_log:1000-aaaa" }, { name: "audit_log:2000-bbbb" }], list_complete: true, cursor: null }),
          get: async (key: string) => {
            if (key === "audit_log:1000-aaaa") throw new Error("KV down");
            return JSON.stringify({ id: "2000-bbbb", timestamp: 2000, action: "topup" });
          },
        },
      } as unknown as Env;
      const result = await _listAuditEvents(env);
      expect(result).toEqual({ events: [], cursor: null });
      expect(warn).toHaveBeenCalledTimes(1);
    });

    // A page that read no event is not a history (issue #201): the public deployment answered an
    // empty "recent activity" once while thousands of events were stored.
    it("lets a page through as a failure when every listed entry reads as nothing", async () => {
      const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
      const env = {
        UID_CONFIG: {
          list: async () => ({ keys: [{ name: "audit_log:1000-aaaa" }, { name: "audit_log:2000-bbbb" }], list_complete: true, cursor: null }),
          get: async () => null,
        },
      } as unknown as Env;
      await expect(listAuditEventsWithStatus(env, { limit: 10 })).rejects.toThrow("none could be read");
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn).toHaveBeenCalledWith("Audit events are listed but none could be read", { listed: 2, missing: 2, malformed: 0, more: false });
    });

    it("lists an empty history only for a listing that ends without listing one entry", async () => {
      const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
      const env = { UID_CONFIG: { list: async () => ({ keys: [], list_complete: true, cursor: null }), get: async () => null } } as unknown as Env;
      await expect(listAuditEventsWithStatus(env, { limit: 10 })).resolves.toEqual({ events: [], cursor: null });
      expect(warn).not.toHaveBeenCalled();
    });

    // A store does not list the keys it stepped over: a page can be empty with more behind it.
    it("follows a page that reads no event when the listing goes on, and lists what the next page holds", async () => {
      const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
      const cursors: unknown[] = [];
      const env = {
        UID_CONFIG: {
          list: async (options: { cursor?: string }) => {
            cursors.push(options.cursor);
            return options.cursor === "c1"
              ? { keys: [{ name: "audit_log:3000-cccc" }], list_complete: true, cursor: "" }
              : { keys: [], list_complete: false, cursor: "c1" };
          },
          get: async () => JSON.stringify({ id: "3000-cccc", timestamp: 3000, action: "topup" }),
        },
      } as unknown as Env;
      await expect(listAuditEventsWithStatus(env, { limit: 10 })).resolves.toEqual({
        events: [{ id: "3000-cccc", timestamp: 3000, action: "topup" }],
        cursor: null,
      });
      expect(cursors).toEqual([undefined, "c1"]);
      expect(warn).not.toHaveBeenCalled();
    });

    it("lets a listing through as a failure when every page it follows reads no event", async () => {
      const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
      let lists = 0;
      const env = {
        UID_CONFIG: {
          list: async () => {
            lists += 1;
            return { keys: [], list_complete: false, cursor: "c" + lists };
          },
          get: async () => null,
        },
      } as unknown as Env;
      await expect(listAuditEventsWithStatus(env, { limit: 10 })).rejects.toThrow("none could be read");
      expect(lists).toBe(4);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn).toHaveBeenCalledWith("Audit events are listed but none could be read", { listed: 0, missing: 0, malformed: 0, more: true });
    });

    it("keeps the cursor of the listing when a page reads events and the listing goes on", async () => {
      const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
      const env = {
        UID_CONFIG: {
          list: async (options: { cursor?: string }) => ({
            keys: options.cursor ? [] : [{ name: "audit_log:3000-cccc" }],
            list_complete: false,
            cursor: "c1",
          }),
          get: async () => JSON.stringify({ id: "3000-cccc", timestamp: 3000, action: "topup" }),
        },
      } as unknown as Env;
      await expect(listAuditEventsWithStatus(env, { limit: 10 })).resolves.toEqual({
        events: [{ id: "3000-cccc", timestamp: 3000, action: "topup" }],
        cursor: "c1",
      });
      expect(warn).not.toHaveBeenCalled();
    });

    it("skips a listed entry that is not an event, keeps the rest, and says so", async () => {
      const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
      const env = {
        UID_CONFIG: {
          list: async () => ({ keys: [{ name: "audit_log:1000-aaaa" }, { name: "audit_log:2000-bbbb" }, { name: "audit_log:2500-bbbb" }, { name: "audit_log:3000-cccc" }], list_complete: true, cursor: "" }),
          get: async (key: string) => {
            if (key === "audit_log:1000-aaaa") return null;
            if (key === "audit_log:2000-bbbb") return "42";
            if (key === "audit_log:2500-bbbb") return "null";
            return JSON.stringify({ id: "3000-cccc", timestamp: 3000, action: "topup" });
          },
        },
      } as unknown as Env;
      const result = await listAuditEventsWithStatus(env, { limit: 10 });
      expect(result.events.map((e) => e.action)).toEqual(["topup"]);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn).toHaveBeenCalledWith("Audit events are listed and some could not be read", { listed: 4, missing: 1, malformed: 2 });
    });

    it("lets a failed entry read through", async () => {
      const env = {
        UID_CONFIG: {
          list: async () => ({ keys: [{ name: "audit_log:1000-aaaa" }], list_complete: true, cursor: null }),
          get: async () => { throw new Error("KV down"); },
        },
      } as unknown as Env;
      await expect(listAuditEventsWithStatus(env)).rejects.toThrow("KV down");
    });
  });
});
