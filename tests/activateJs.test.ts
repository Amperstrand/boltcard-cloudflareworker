import { afterEach, describe, it, expect, vi } from "vitest";
import { ACTIVATE_JS } from "../static/js/exports.js";
import { handleActivateCardSubmit, ACTIVATE_FORM_NEWER_KEYS_MSG } from "../handlers/activateCardHandler.js";
import { buildCardTestEnv, type TestEnv } from "./testHelpers.js";

const UID = "04a39493cc8680";
const ISSUER_KEY = "00000000000000000000000000000001";

interface FakeElement {
  value: string;
  textContent: string;
  className: string;
  addEventListener: (type: string, handler: (event: { preventDefault: () => void }) => void) => void;
}

/**
 * The activate-card page as the script sees it: only the elements its HTML
 * declares exist, everything else is absent (as `getElementById` answers).
 */
function loadActivateCardPage(env: TestEnv) {
  const handlers = new Map<string, (event: { preventDefault: () => void }) => void>();
  const element = (id: string): FakeElement => ({
    value: "",
    textContent: "",
    className: "",
    addEventListener: (type, handler) => {
      if (type === "submit") handlers.set(id, handler);
    },
  });
  const elements = new Map<string, FakeElement>(["activateForm", "uid", "result", "nfc-status", "nfc-scanning-hint"].map((id) => [id, element(id)]));
  const requests: { url: string; method: string; body: unknown }[] = [];

  const document = {
    getElementById: (id: string) => elements.get(id),
    addEventListener: () => {},
  };
  const createNfcScanner = () => ({ stop: () => {} });
  const run = new Function("document", "window", "createNfcScanner", ACTIVATE_JS);
  run(document, {}, createNfcScanner);

  // The page's `fetch` reaches the real handler with the request the script built.
  vi.stubGlobal("fetch", (url: string, init: RequestInit) => {
    requests.push({ url, method: String(init.method), body: JSON.parse(String(init.body)) });
    return Promise.resolve(
      handleActivateCardSubmit(
        new Request(`https://test.local${url}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: String(init.body) }),
        env as TestEnv,
      ),
    );
  });

  const submit = async (uidValue: string) => {
    elements.get("uid")!.value = uidValue;
    handlers.get("activateForm")!({ preventDefault: () => {} });
    // The handler answers after several awaits; let the page's promise chain settle.
    await new Promise((resolve) => setTimeout(resolve, 50));
  };

  return { submit, result: () => elements.get("result")!, requests };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("static/js/activate.js against the handler's answers", () => {
  it("shows success when the handler accepts the submission", async () => {
    const env = buildCardTestEnv({ uid: UID, issuerKey: ISSUER_KEY, cardState: "new" });
    const page = loadActivateCardPage(env);

    await page.submit(UID);

    const result = page.result();
    expect(
      { className: result.className.includes("text-emerald-300") ? "success" : "error", text: result.textContent },
      "a submission the handler accepts (201, status SUCCESS) must read as a success on the page",
    ).toEqual({ className: "success", text: "Card activated successfully! Card with UID 04a39493cc8680 has been activated with fakewallet payment method." });
  });

  it("shows the handler's reason when the form is refused", async () => {
    const env = buildCardTestEnv({ uid: UID, issuerKey: ISSUER_KEY });
    const state = env.CARD_REPLAY.__cardStates.get(UID)!;
    state.latest_issued_version = 2;
    state.active_version = 2;
    const page = loadActivateCardPage(env);

    await page.submit(UID);

    const result = page.result();
    expect(result.className.includes("text-red-300")).toBe(true);
    expect(result.textContent).toBe(`Error: ${ACTIVATE_FORM_NEWER_KEYS_MSG}`);
  });

  it("posts the normalised UID as JSON to the form route", async () => {
    const env = buildCardTestEnv({ uid: UID, issuerKey: ISSUER_KEY, cardState: "new" });
    const page = loadActivateCardPage(env);

    await page.submit("04:A3:94:93:CC:86:80");

    expect(page.requests).toEqual([{ url: "/experimental/activate/form", method: "POST", body: { uid: UID } }]);
  });

  it("does not post when the UID is not 14 hex characters", async () => {
    const env = buildCardTestEnv({ uid: UID, issuerKey: ISSUER_KEY, cardState: "new" });
    const page = loadActivateCardPage(env);

    await page.submit("ZZZZ");

    expect(page.requests).toEqual([]);
    expect(page.result().textContent).toContain("Error: UID must be exactly 7 bytes");
  });
});
