// Integration tests for three operator stories that had no test beyond unit doubles
// (docs/USER-STORIES.md): wiping one card, being locked out after too many login
// attempts, and pinning the accepted host. Each goes through the real router with
// the real Durable Object and the real KV API. The two bindings the repository's deploy
// configuration does not declare (RATE_LIMITS, ALLOWED_HOSTS) are handed to the Worker
// per request, so the rest of the tier keeps its bindings.

import { env } from "cloudflare:test";
import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import {
  apiFetch,
  operatorLogin,
  provisionCard,
  cardTap,
  cardInfo,
  deriveKeys,
  makeUid,
  resetSession,
  virtualTap,
} from "./helpers.js";
import worker from "../../index.js";
import type { Env } from "../../types/core.js";

/** The bindings a test adds to the tier's own for one request. */
type ExtraBindings = Partial<Pick<Env, "RATE_LIMITS" | "ALLOWED_HOSTS">>;

/** One request through the real router, with the tier's bindings plus the ones given. */
async function fetchWithBindings(
  url: string,
  bindings: ExtraBindings,
  init: { method?: string; headers?: Record<string, string>; body?: string } = {},
): Promise<Response> {
  const request = new Request(url, { ...init, redirect: "manual" });
  const ctx = { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext;
  return worker.fetch(request, { ...env, ...bindings }, ctx);
}

interface CardInfoBody {
  state: string;
  terminatedAt?: string | null;
}

describe("wiping one card (docs/USER-STORIES.md, a story that had no test)", () => {
  beforeAll(async () => {
    resetSession();
    await operatorLogin();
  });

  it("GET /wipe?uid=… with an operator session terminates the card and answers the keys that wipe it", async () => {
    const uid = makeUid();
    const card = await provisionCard(uid);
    expect(card.status).toBe(200);
    expect((await cardTap(uid, card.k1, card.k2, 1)).status).toBe(200);
    const active = (await (await cardInfo(uid, card.k1, card.k2, 2)).json()) as CardInfoBody;
    expect(active.state).toBe("active");

    const wipe = await apiFetch(`/wipe?uid=${uid}`);
    expect(wipe.status).toBe(200);
    const keys = (await wipe.json()) as Record<string, unknown>;
    expect(keys.PROTOCOL_NAME).toBe("NEW_BOLT_CARD_RESPONSE");
    expect(keys.CARD_NAME).toBe(`UID ${uid.toUpperCase()}`);
    expect(keys.Version).toBe(1);
    for (const name of ["K0", "K1", "K2", "K3", "K4"]) {
      expect(String(keys[name]), name).toMatch(/^[0-9A-F]{32}$/);
      expect(keys[name.toLowerCase()]).toBe(String(keys[name]).toLowerCase());
    }

    const terminated = (await (await cardInfo(uid, card.k1, card.k2, 3)).json()) as CardInfoBody;
    expect(terminated.state).toBe("terminated");
    expect(terminated.terminatedAt).toBeTruthy();
    const tapAfter = await cardTap(uid, card.k1, card.k2, 4);
    expect(tapAfter.status).toBe(403);
  });

  it("a card that no one provisioned and a tap discovered is terminated by the same request", async () => {
    const uid = makeUid();
    const { k1, k2 } = deriveKeys(uid);
    expect((await cardTap(uid, k1, k2, 1)).status).toBe(200);
    const discovered = (await (await cardInfo(uid, k1, k2, 2)).json()) as CardInfoBody;
    expect(discovered.state).toBe("discovered");

    const wipe = await apiFetch(`/wipe?uid=${uid}`);
    expect(wipe.status).toBe(200);
    expect(((await wipe.json()) as Record<string, unknown>).PROTOCOL_NAME).toBe("NEW_BOLT_CARD_RESPONSE");

    const after = (await (await cardInfo(uid, k1, k2, 3)).json()) as CardInfoBody;
    expect(after.state).toBe("terminated");
    expect((await cardTap(uid, k1, k2, 4)).status).toBe(403);
  });

  it("a card that a tap discovered is stopped by the login page's actions as well, and the audit log says so", async () => {
    const uid = makeUid();
    const { k1, k2 } = deriveKeys(uid);
    expect((await cardTap(uid, k1, k2, 1)).status).toBe(200);
    expect(((await (await cardInfo(uid, k1, k2, 2)).json()) as CardInfoBody).state).toBe("discovered");

    const wiped = await apiFetch("/login", {
      method: "POST",
      contentType: "application/json",
      body: JSON.stringify({ uid, action: "request-wipe" }),
    });
    expect(wiped.status).toBe(200);
    expect(((await wiped.json()) as Record<string, unknown>).cardState).toBe("wipe_requested");
    expect(((await (await cardInfo(uid, k1, k2, 3)).json()) as CardInfoBody).state).toBe("wipe_requested");

    const terminated = await apiFetch("/login", {
      method: "POST",
      contentType: "application/json",
      body: JSON.stringify({ uid, action: "terminate" }),
    });
    expect(terminated.status).toBe(200);
    expect(((await (await cardInfo(uid, k1, k2, 4)).json()) as CardInfoBody).state).toBe("terminated");
    expect((await cardTap(uid, k1, k2, 5)).status).toBe(403);

    const exported = await apiFetch("/operator/audit/export?format=json");
    const own = ((await exported.json()) as Array<{ uid: string | null; action: string; operator: string | null; details: Record<string, unknown> }>).filter((event) => event.uid === uid);
    // The export answers the newest first.
    expect(own.map((event) => [event.action, event.operator, event.details])).toEqual([
      ["terminate", expect.any(String), { via: "login_page", previous_state: "wipe_requested" }],
      ["request_wipe", expect.any(String), { via: "login_page", previous_state: "discovered", version: 1 }],
    ]);
  });

  it("a card that a tap discovered is terminated by the login page's terminate on its own, and the record names that state", async () => {
    const uid = makeUid();
    const { k1, k2 } = deriveKeys(uid);
    expect((await cardTap(uid, k1, k2, 1)).status).toBe(200);
    expect(((await (await cardInfo(uid, k1, k2, 2)).json()) as CardInfoBody).state).toBe("discovered");

    const terminated = await apiFetch("/login", {
      method: "POST",
      contentType: "application/json",
      body: JSON.stringify({ uid, action: "terminate" }),
    });
    expect(terminated.status).toBe(200);
    expect((await cardTap(uid, k1, k2, 3)).status).toBe(403);

    const exported = await apiFetch("/operator/audit/export?format=json");
    const own = ((await exported.json()) as Array<{ uid: string | null; action: string; operator: string | null; details: Record<string, unknown> }>).filter((event) => event.uid === uid);
    expect(own.map((event) => [event.action, event.operator, event.details])).toEqual([
      ["terminate", expect.any(String), { via: "login_page", previous_state: "discovered" }],
    ]);
  });

  it("the wipe page's terminate is in the audit export under the operator's shift, with the card's former state", async () => {
    const uid = makeUid();
    const { k1, k2 } = deriveKeys(uid);
    expect((await cardTap(uid, k1, k2, 1)).status).toBe(200);
    expect((await apiFetch(`/wipe?uid=${uid}`)).status).toBe(200);

    const exported = await apiFetch("/operator/audit/export?format=json");
    const own = ((await exported.json()) as Array<{ uid: string | null; action: string; operator: string | null; details: Record<string, unknown> }>).filter((event) => event.uid === uid);
    expect(own).toEqual([
      { id: expect.any(String), timestamp: expect.any(Number), action: "terminate", uid, operator: expect.any(String), details: { via: "wipe_page", previous_state: "discovered" } },
    ]);
    expect(own[0]?.operator).toBeTruthy();
  });

  it("answers, for a card that is already terminated, the keys of the key version it carried, as it did the first time", async () => {
    const uid = makeUid();
    // Provisioned, activated and stopped on its first key version, then provisioned again and activated
    // on its second: the card carries version 2, and the wipe keys must be those.
    const firstVersion = await provisionCard(uid);
    expect(firstVersion.status).toBe(200);
    expect((await cardTap(uid, firstVersion.k1, firstVersion.k2, 1)).status).toBe(200);
    expect((await apiFetch(`/wipe?uid=${uid}`)).status).toBe(200);
    const reprovisioned = await apiFetch("/operator/cards/batch", {
      method: "POST",
      contentType: "application/json",
      body: JSON.stringify({ action: "reprovision", uids: [uid] }),
    });
    expect(reprovisioned.status).toBe(200);
    expect(((await reprovisioned.json()) as { results: Array<{ status: string; version: number }> }).results).toEqual([
      { uid, status: "reprovisioned", version: 2 },
    ]);
    const secondVersion = deriveKeys(uid, 2);
    expect((await cardTap(uid, secondVersion.k1, secondVersion.k2, 1)).status).toBe(200);
    const active = (await (await cardInfo(uid, secondVersion.k1, secondVersion.k2, 2)).json()) as CardInfoBody;
    expect(active.state).toBe("active");

    const first = await apiFetch(`/wipe?uid=${uid}`);
    expect(first.status).toBe(200);
    const firstKeys = (await first.json()) as Record<string, unknown>;
    expect(firstKeys.Version).toBe(2);
    // K1 does not depend on the key version; K0, K2, K3 and K4 do.
    for (const name of ["k0", "k2", "k3", "k4"] as const) {
      expect(String(firstKeys[name]).toLowerCase(), name).toBe(String(secondVersion[name]).toLowerCase());
    }
    for (const name of ["K0", "K1", "K2", "K3", "K4"]) expect(firstKeys[name], name).toMatch(/^[0-9A-F]{32}$/);

    const again = await apiFetch(`/wipe?uid=${uid}`);
    expect(again.status).toBe(200);
    expect(await again.json()).toEqual(firstKeys);
  });

  it("answers, for a card that carries an older key version than the latest issued, the keys it carries, every time", async () => {
    const uid = makeUid();
    const carried = await provisionCard(uid);
    expect(carried.status).toBe(200);
    expect((await cardTap(uid, carried.k1, carried.k2, 1)).status).toBe(200);
    expect((await apiFetch(`/wipe?uid=${uid}`)).status).toBe(200);
    const reprovisioned = await apiFetch("/operator/cards/batch", {
      method: "POST",
      contentType: "application/json",
      body: JSON.stringify({ action: "reprovision", uids: [uid] }),
    });
    expect(reprovisioned.status).toBe(200);
    // Version 2 was issued, but the card was tapped before it was programmed: it proved version 1.
    expect((await cardTap(uid, carried.k1, carried.k2, 3)).status).toBe(200);
    const active = (await (await cardInfo(uid, carried.k1, carried.k2, 4)).json()) as CardInfoBody & { activeVersion?: number };
    expect(active.state).toBe("active");
    expect(active.activeVersion).toBe(1);

    const first = await apiFetch(`/wipe?uid=${uid}`);
    expect(first.status).toBe(200);
    const firstKeys = (await first.json()) as Record<string, unknown>;
    expect(firstKeys.Version).toBe(1);
    for (const name of ["k0", "k2", "k3", "k4"] as const) {
      expect(String(firstKeys[name]).toLowerCase(), name).toBe(String(deriveKeys(uid, 1)[name]).toLowerCase());
    }
    const again = await apiFetch(`/wipe?uid=${uid}`);
    expect(again.status).toBe(200);
    expect(await again.json()).toEqual(firstKeys);
  });

  it("refuses with 409 a card whose state carries no wipe keys, and leaves it in that state", async () => {
    const uid = makeUid();
    const { k1, k2 } = deriveKeys(uid);
    const marked = await apiFetch(`/api/v1/pull-payments/fUDXsnySxvb5LYZ1bSLiWzLjVuT/boltcards`, {
      method: "POST",
      contentType: "application/json",
      body: JSON.stringify({ UID: uid }),
    });
    expect(marked.status).toBe(200);
    const before = (await (await cardInfo(uid, k1, k2, 1)).json()) as CardInfoBody;
    // Keys were fetched for this card and it was never tapped: it waits for its first tap to go active.
    expect(before.state).toBe("keys_delivered");

    const refused = await apiFetch(`/wipe?uid=${uid}`);
    expect(refused.status).toBe(409);
    expect(await refused.text()).toContain("Card must be active, discovered, terminated, or new to retrieve wipe keys.");

    const after = (await (await cardInfo(uid, k1, k2, 2)).json()) as CardInfoBody;
    expect(after.state).toBe("keys_delivered");
    expect(after.terminatedAt ?? null).toBeNull();
    // The card was left able to go active on its first tap.
    expect((await cardTap(uid, k1, k2, 3)).status).toBe(200);
    const activated = (await (await cardInfo(uid, k1, k2, 4)).json()) as CardInfoBody;
    expect(activated.state).toBe("active");
  });

  it("without an operator session the wipe endpoint redirects to the login, and the card is untouched", async () => {
    const uid = makeUid();
    const card = await provisionCard(uid);
    expect(card.status).toBe(200);
    expect((await cardTap(uid, card.k1, card.k2, 1)).status).toBe(200);

    resetSession();
    try {
      const refused = await apiFetch(`/wipe?uid=${uid}`);
      expect(refused.status).toBe(302);
      expect(refused.headers.get("location")).toContain("/operator/login");
    } finally {
      await operatorLogin();
    }
    const state = (await (await cardInfo(uid, card.k1, card.k2, 2)).json()) as CardInfoBody;
    expect(state.state).toBe("active");
  });
});

describe("being locked out after too many login attempts (docs/USER-STORIES.md, a story that had no test)", () => {
  const ADDRESS = "203.0.113.61";
  const OTHER_ADDRESS = "203.0.113.62";
  const form = { "Content-Type": "application/x-www-form-urlencoded" };

  // The limiters cut their window on the wall clock. Two minutes inside a quarter-hour window keeps
  // every request of this story on one side of a boundary, whichever moment the gate runs. The login
  // counter is the story's whatever the request-wide counter holds (issue #209, rateLimitKeys.test.ts).
  beforeAll(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-15T10:02:00Z"));
  });

  afterAll(() => {
    vi.useRealTimers();
  });

  function login(ip: string, pin: string, bindings: ExtraBindings): Promise<Response> {
    return fetchWithBindings(
      "http://localhost/operator/login",
      bindings,
      { method: "POST", headers: { ...form, "CF-Connecting-IP": ip }, body: `pin=${pin}` },
    );
  }

  it("counts the attempts from one address: the sixth is refused with 429, right PIN or not", async () => {
    const limits: ExtraBindings = { RATE_LIMITS: env.UID_CONFIG };
    for (let attempt = 1; attempt <= 5; attempt++) {
      const wrong = await login(ADDRESS, "0000", limits);
      expect(wrong.status, `attempt ${attempt}`).toBe(200);
    }
    const sixth = await login(ADDRESS, "1234", limits);
    expect(sixth.status).toBe(429);
    const seventh = await login(ADDRESS, "0000", limits);
    expect(seventh.status).toBe(429);
  });

  it("does not hold another address, nor the rate limit, against it", async () => {
    const other = await login(OTHER_ADDRESS, "1234", { RATE_LIMITS: env.UID_CONFIG });
    expect(other.status).toBe(302);
    expect(other.headers.get("location") || "").not.toContain("login");
  });

  it("does not count when no RATE_LIMITS binding is given (the limiter fails open; the deploy configuration decides — SECURITY-FINDINGS OWNER-1)", async () => {
    for (let attempt = 1; attempt <= 7; attempt++) {
      const resp = await login("203.0.113.63", "0000", {});
      expect(resp.status, `attempt ${attempt}`).toBe(200);
    }
  });
});

describe("pinning the accepted host (docs/USER-STORIES.md, IN-13 through the real router)", () => {
  let uid = "";
  let query = "";

  beforeAll(async () => {
    resetSession();
    uid = makeUid();
    const card = await provisionCard(uid);
    expect(card.status).toBe(200);
    const { pHex, cHex } = virtualTap(uid, 1, card.k1, card.k2);
    query = `/?p=${pHex}&c=${cHex}`;
  });

  const pinned: ExtraBindings = { ALLOWED_HOSTS: "pay.example.com,boltcardpoc.psbt.me" };

  it("with ALLOWED_HOSTS set, a card request under another host is refused with 400", async () => {
    const refused = await fetchWithBindings(`https://other.example${query}`, pinned);
    expect(refused.status).toBe(400);
    expect(await refused.text()).toContain("Host not allowed");
  });

  it("with ALLOWED_HOSTS set, a card request under a listed host is served", async () => {
    for (const host of ["pay.example.com", "boltcardpoc.psbt.me"]) {
      const served = await fetchWithBindings(`https://${host}${query}`, pinned);
      expect(served.status, host).toBe(200);
    }
  });

  it("with ALLOWED_HOSTS unset, a card request under any host is served (the open default)", async () => {
    const served = await fetchWithBindings(`https://other.example${query}`, {});
    expect(served.status).toBe(200);
  });
});
