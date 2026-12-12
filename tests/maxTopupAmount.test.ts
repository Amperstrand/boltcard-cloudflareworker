import { describe, it, expect } from "vitest";
import { validateAmount } from "../utils/cardHandler.js";
import type { Env } from "../types/core.js";

// The top-up limit must never disappear because its binding is mistyped.
// Before this test a value such as "1000.0" parsed to null and the cap was
// silently dropped (C2b review, finding 2).

function envWithLimit(value: string | undefined): Env {
  return { MAX_TOPUP_AMOUNT: value } as unknown as Env;
}

describe("validateAmount: MAX_TOPUP_AMOUNT", () => {
  it("no limit bound: the amount passes", () => {
    expect(validateAmount(5000, envWithLimit(undefined))).toBe(5000);
    expect(validateAmount(5000)).toBe(5000);
  });

  it("a plain digit string is enforced", () => {
    const refused = validateAmount(5000, envWithLimit("1000"));
    expect(refused).toBeInstanceOf(Response);
    expect((refused as Response).status).toBe(400);
    expect(validateAmount(1000, envWithLimit("1000"))).toBe(1000);
  });

  it("surrounding whitespace is still enforced", () => {
    const refused = validateAmount(5000, envWithLimit(" 1000 "));
    expect(refused).toBeInstanceOf(Response);
    expect((refused as Response).status).toBe(400);
  });

  for (const unreadable of ["1000.0", "+1000", "1e3", "abc", "0", "-5"]) {
    it(`an unreadable limit (${JSON.stringify(unreadable)}) fails closed with 500`, () => {
      const refused = validateAmount(5000, envWithLimit(unreadable));
      expect(refused).toBeInstanceOf(Response);
      expect((refused as Response).status).toBe(500);
    });
  }
});
