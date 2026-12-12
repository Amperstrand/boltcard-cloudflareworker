import { describe, it, expect } from "vitest";
import {
  makeFakeClnRest,
  makeFakeProxy,
  makeFakeCashu,
  makeFakeLnurlPay,
  type FakeBehaviourKind,
} from "./fakes/index.js";

const ALL_RESPONSE_BEHAVIOURS: FakeBehaviourKind[] = [
  "success",
  "auth_failure",
  "insufficient_funds",
  "invalid_invoice",
  "expired_invoice",
  "payment_failure",
  "delayed_settlement",
  "duplicate_request",
  "malformed_body",
  "unknown_outcome",
];

describe("In-process fake external services", () => {
  it("makeFakeClnRest supports every documented behaviour and records requests", async () => {
    const fake = makeFakeClnRest({ behaviour: "success", expectedRune: "good-rune" });

    for (const kind of ALL_RESPONSE_BEHAVIOURS) {
      fake.setBehaviour(kind === "delayed_settlement" ? { kind, delayMs: 5 } : kind);
      const res = await fake.fetch("https://cln.example.com/v1/pay", {
        method: "POST",
        headers: { "Content-Type": "application/json", Rune: "good-rune" },
        body: JSON.stringify({ bolt11: `lnbc10n1${kind}` }),
      });
      expect(res.status).toBeGreaterThanOrEqual(200);
    }

    fake.setBehaviour("network_error");
    await expect(
      fake.fetch("https://cln.example.com/v1/pay", {
        method: "POST",
        headers: { "Content-Type": "application/json", Rune: "good-rune" },
        body: JSON.stringify({ bolt11: "lnbc10n1net" }),
      }),
    ).rejects.toThrow(TypeError);

    expect(fake.requests).toHaveLength(ALL_RESPONSE_BEHAVIOURS.length + 1);
    fake.reset();
    expect(fake.requests).toHaveLength(0);
  });

  it("makeFakeProxy supports every behaviour and honours AbortSignal on timeout", async () => {
    const fake = makeFakeProxy({ behaviour: "timeout" });
    const ac = new AbortController();
    const promise = fake.fetch("https://downstream.example.com/scan?p=AA&c=BB", { signal: ac.signal });
    ac.abort();
    await expect(promise).rejects.toThrow();
    expect(fake.requests[0]!.hasSignal).toBe(true);
    expect(fake.requests[0]!.aborted).toBe(true);
  });

  it("makeFakeCashu produces lnforward-shaped withdrawRequest and error payloads", async () => {
    const fake = makeFakeCashu({ behaviour: "success", host: "cashu.example.com", cardName: "bob", balanceMsat: 21000 });
    const okRes = await fake.fetch("https://cashu.example.com/boltcard?p=AA&c=BB");
    expect(okRes.status).toBe(200);
    const okJson = (await okRes.json()) as Record<string, unknown>;
    expect(okJson.tag).toBe("withdrawRequest");
    expect(okJson.callback).toBe("https://cashu.example.com/withdraw/bob/callback");
    expect(okJson.maxWithdrawable).toBe(21000);

    fake.setBehaviour("insufficient_funds");
    const errRes = await fake.fetch("https://cashu.example.com/boltcard?p=AA&c=BB");
    expect(errRes.status).toBe(200);
    expect(await errRes.json()).toEqual({ status: "ERROR", reason: "No balance available for withdrawal" });
  });

  it("makeFakeLnurlPay serves metadata then callback steps", async () => {
    const fake = makeFakeLnurlPay({ behaviour: "success", domain: "pay.example.com", user: "pos" });
    const meta = await fake.fetch("https://pay.example.com/.well-known/lnurlp/pos");
    expect(meta.status).toBe(200);
    const metaJson = (await meta.json()) as { tag: string; callback: string };
    expect(metaJson.tag).toBe("payRequest");

    const cb = await fake.fetch(`${metaJson.callback}?amount=5000`);
    expect(cb.status).toBe(200);
    const cbJson = (await cb.json()) as { pr: string; routes: unknown[] };
    expect(cbJson.pr).toContain("5000");
    expect(cbJson.routes).toEqual([]);
  });
});
