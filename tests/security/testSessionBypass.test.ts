import { describe, it, expect } from "vitest";
import type { IRequest } from "itty-router";
import type { Env, SessionPayload } from "../../types/core.js";
import { requireOperator, createSession } from "../../middleware/operatorAuth.js";
import { withOperatorAuth } from "../../middleware/withOperatorAuth.js";

function makeRequest(method = "GET", headers: Record<string, string> = {}): IRequest {
  return new Request("https://example.com/operator/pos", { method, headers }) as IRequest;
}

const MALFORMED_SESSIONS: Array<[string, unknown]> = [
  ["string 'true'", "true"],
  ["string '1'", "1"],
  ["JSON string", '{"shiftId":"fake"}'],
  ["boolean true", true],
  ["number 1", 1],
  ["array", ["shift-1"]],
  ["empty object", {}],
  ["empty shiftId", { shiftId: "" }],
  ["whitespace shiftId", { shiftId: "   " }],
  ["numeric shiftId", { shiftId: 42 }],
  ["non-numeric exp", { shiftId: "shift-1", exp: "9999999999" }],
  ["NaN iat", { shiftId: "shift-1", iat: Number.NaN }],
  ["Infinity exp", { shiftId: "shift-1", exp: Number.POSITIVE_INFINITY }],
];

describe("__TEST_OPERATOR_SESSION shape validation", () => {
  it.each(MALFORMED_SESSIONS)(
    "requireOperator refuses malformed binding: %s",
    (_label, badSession) => {
      const env = {
        OPERATOR_PIN: "1234",
        OPERATOR_SESSION_SECRET: "synthetic-secret",
        __TEST_OPERATOR_SESSION: badSession,
      } as unknown as Env;

      const result = requireOperator(makeRequest("GET"), env);
      expect(result.authorized).toBe(false);
      if (!result.authorized) {
        expect(result.response.status).toBe(302);
        expect(result.response.headers.get("Location")).toContain("/operator/login");
      }
    },
  );

  it.each(MALFORMED_SESSIONS)(
    "withOperatorAuth does not skip CSRF when cookie is valid but __TEST_OPERATOR_SESSION is malformed: %s",
    async (_label, badSession) => {
      const env = {
        OPERATOR_PIN: "1234",
        OPERATOR_SESSION_SECRET: "synthetic-secret",
        __TEST_OPERATOR_SESSION: badSession,
      } as unknown as Env;

      const { cookie } = createSession(env, true);
      const cookiePair = cookie.split(";")[0]!;
      const req = makeRequest("POST", { Cookie: cookiePair });

      const wrapped = withOperatorAuth(() => new Response("ok", { status: 200 }));
      const resp = await wrapped(req, env);
      expect(resp.status).toBe(403);
    },
  );

  it("still accepts valid SessionPayload object when WORKER_ENV is not production", async () => {
    const validSession: SessionPayload = {
      iat: Math.floor(Date.now() / 1000),
      exp: Math.floor(Date.now() / 1000) + 3600,
      shiftId: "synthetic-shift-valid",
    };
    const env = {
      __TEST_OPERATOR_SESSION: validSession,
    } as unknown as Env;

    const auth = requireOperator(makeRequest("GET"), env);
    expect(auth.authorized).toBe(true);
    if (auth.authorized) {
      expect(auth.session.shiftId).toBe("synthetic-shift-valid");
    }

    const wrapped = withOperatorAuth((_req, _env, session) => {
      return new Response(session.shiftId, { status: 200 });
    });
    const postResp = await wrapped(makeRequest("POST"), env);
    expect(postResp.status).toBe(200);
    expect(await postResp.text()).toBe("synthetic-shift-valid");
  });

  it("still accepts minimal { shiftId } test object when WORKER_ENV is not production", () => {
    const env = {
      __TEST_OPERATOR_SESSION: { shiftId: "synthetic-minimal-shift" },
    } as unknown as Env;

    const auth = requireOperator(makeRequest("GET"), env);
    expect(auth.authorized).toBe(true);
    if (auth.authorized) {
      expect(auth.session.shiftId).toBe("synthetic-minimal-shift");
    }
  });
});
