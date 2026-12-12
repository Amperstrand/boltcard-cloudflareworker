import { describe, it, expect, vi } from "vitest";
import { TAP_INPUT_JS, POS_JS, TOPUP_JS } from "../static/js/exports.js";
import { renderPosPage } from "../templates/posPage.js";
import { renderTopupPage } from "../templates/topupPage.js";

interface ParseTapSuccess {
  ok: true;
  url: string;
  p: string;
  c: string;
}

interface ParseTapFailure {
  ok: false;
  code: string;
  error: string;
}

type ParseTapResult = ParseTapSuccess | ParseTapFailure;

interface WedgeCaptureHandle {
  clear: () => void;
  focus: () => void;
  setActive: (flag: boolean) => void;
  isInFlight: () => boolean;
  submit: (raw: string) => boolean;
  destroy: () => void;
}

interface TapInputApi {
  MAX_TAP_INPUT_LENGTH: number;
  parseTapUrl: (
    rawInput: unknown,
    opts?: { prefix?: string; suffix?: string; maxLength?: number },
  ) => ParseTapResult;
  createWedgeCapture: (opts: {
    input: FakeInput;
    prefix?: string;
    suffix?: string;
    getPrefix?: () => string;
    getSuffix?: () => string;
    maxLength?: number;
    isBusy?: () => boolean;
    onTap?: (parsed: ParseTapSuccess) => void | Promise<void>;
    onError?: (err: ParseTapFailure) => void;
    onPartial?: (length: number) => void;
    onClear?: () => void;
    onBusy?: () => void;
    onEmptyEscape?: () => void;
  }) => WedgeCaptureHandle;
}

interface FakeInput {
  value: string;
  focused: number;
  listeners: Map<string, Set<(e: Record<string, unknown>) => void>>;
  focus: () => void;
  addEventListener: (type: string, fn: (e: Record<string, unknown>) => void) => void;
  removeEventListener: (type: string, fn: (e: Record<string, unknown>) => void) => void;
  dispatch: (type: string, event?: Record<string, unknown>) => void;
}

function loadTapInput(): TapInputApi {
  const win: { BoltcardTapInput?: TapInputApi; reportClientError?: (err: unknown, ctx: string) => void } = {};
  const run = new Function("window", TAP_INPUT_JS);
  run(win);
  if (!win.BoltcardTapInput) {
    throw new Error("tap-input.js did not attach window.BoltcardTapInput");
  }
  return win.BoltcardTapInput;
}

function makeFakeInput(): FakeInput {
  const listeners = new Map<string, Set<(e: Record<string, unknown>) => void>>();
  return {
    value: "",
    focused: 0,
    listeners,
    focus() {
      this.focused++;
    },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type)!.add(fn);
    },
    removeEventListener(type, fn) {
      listeners.get(type)?.delete(fn);
    },
    dispatch(type, event = {}) {
      for (const fn of listeners.get(type) ?? []) {
        fn(event);
      }
    },
  };
}

describe("static/js/tap-input.js", () => {
  it("round-trips as valid JavaScript and exports BoltcardTapInput", () => {
    expect(() => new Function(TAP_INPUT_JS)).not.toThrow();
    const api = loadTapInput();
    expect(typeof api.parseTapUrl).toBe("function");
    expect(typeof api.createWedgeCapture).toBe("function");
    expect(api.MAX_TAP_INPUT_LENGTH).toBe(2048);
  });

  describe("parseTapUrl", () => {
    const api = loadTapInput();
    const validP = "A1B2C3D4E5F60718293A4B5C6D7E8F90";
    const validC = "0123456789ABCDEF";

    it("parses valid https and http URLs with p and c", () => {
      const httpsRes = api.parseTapUrl(`https://example.com/?p=${validP}&c=${validC}`);
      expect(httpsRes).toEqual({
        ok: true,
        url: `https://example.com/?p=${validP}&c=${validC}`,
        p: validP,
        c: validC,
      });

      const httpRes = api.parseTapUrl(`http://127.0.0.1:8894/lnurlw?foo=1&p=${validP}&c=${validC}`);
      expect(httpRes).toEqual({
        ok: true,
        url: `http://127.0.0.1:8894/lnurlw?foo=1&p=${validP}&c=${validC}`,
        p: validP,
        c: validC,
      });
    });

    it("strips surrounding whitespace and trailing CR/LF", () => {
      const res = api.parseTapUrl(`  https://example.com/?p=${validP}&c=${validC}\r\n`);
      expect(res.ok).toBe(true);
      if (res.ok) {
        expect(res.p).toBe(validP);
        expect(res.c).toBe(validC);
      }
    });

    it("strips configured prefix and suffix when present and tolerates their absence", () => {
      const withPrefix = api.parseTapUrl(`Bhttps://example.com/?p=${validP}&c=${validC}\r`, {
        prefix: "B",
      });
      expect(withPrefix.ok).toBe(true);

      const withoutPrefix = api.parseTapUrl(`https://example.com/?p=${validP}&c=${validC}`, {
        prefix: "B",
      });
      expect(withoutPrefix.ok).toBe(true);

      const withBoth = api.parseTapUrl(`\x02https://example.com/?p=${validP}&c=${validC}\x03\r\n`, {
        prefix: "\x02",
        suffix: "\x03",
      });
      expect(withBoth.ok).toBe(true);
      if (withBoth.ok) {
        expect(withBoth.p).toBe(validP);
        expect(withBoth.c).toBe(validC);
      }

      const withSemicolon = api.parseTapUrl(`Chttps://example.com/?p=${validP}&c=${validC};`, {
        prefix: "C",
        suffix: ";",
      });
      expect(withSemicolon.ok).toBe(true);
    });

    it("rejects non-http(s) URL schemes", () => {
      for (const bad of [
        `javascript:alert(1)?p=${validP}&c=${validC}`,
        `ftp://example.com/?p=${validP}&c=${validC}`,
        `file:///tmp/card?p=${validP}&c=${validC}`,
        `data:text/plain,?p=${validP}&c=${validC}`,
        `lnurlw://example.com/?p=${validP}&c=${validC}`,
      ]) {
        const res = api.parseTapUrl(bad);
        expect(res.ok, bad).toBe(false);
        if (!res.ok) {
          expect(res.code).toBe("invalid_scheme");
        }
      }
    });

    it("rejects host-only URLs and URLs missing p or c", () => {
      for (const bad of [
        "https://example.com/",
        `https://example.com/?p=${validP}`,
        `https://example.com/?c=${validC}`,
        `https://example.com/?p=&c=${validC}`,
        `https://example.com/?p=%20&c=${validC}`,
        `https://example.com/?p=${validP}&c=`,
      ]) {
        const res = api.parseTapUrl(bad);
        expect(res.ok, bad).toBe(false);
        if (!res.ok) {
          expect(res.code).toBe("missing_params");
        }
      }
    });

    it("rejects unparseable garbage, empty input, control characters, and overly long input", () => {
      const garbage = api.parseTapUrl("not-a-url-at-all");
      expect(garbage).toMatchObject({ ok: false, code: "invalid_url" });

      expect(api.parseTapUrl("")).toMatchObject({ ok: false, code: "empty" });
      expect(api.parseTapUrl("   \r\n")).toMatchObject({ ok: false, code: "empty" });
      expect(api.parseTapUrl(null)).toMatchObject({ ok: false, code: "empty" });

      const withControl = api.parseTapUrl(`https://example.com/?p=${validP}\x07&c=${validC}`);
      expect(withControl).toMatchObject({ ok: false, code: "control_chars" });

      const withEmbeddedNewline = api.parseTapUrl(`https://example.com/?p=${validP}\n&c=${validC}`);
      expect(withEmbeddedNewline).toMatchObject({ ok: false, code: "control_chars" });

      const tooLong = api.parseTapUrl(`https://example.com/?p=${"A".repeat(2100)}&c=${validC}`);
      expect(tooLong).toMatchObject({ ok: false, code: "too_long" });

      const customMax = api.parseTapUrl(`https://example.com/?p=${validP}&c=${validC}`, { maxLength: 20 });
      expect(customMax).toMatchObject({ ok: false, code: "too_long" });
    });
  });

  describe("createWedgeCapture", () => {
    const api = loadTapInput();
    const validUrl = "http://127.0.0.1:8894/?p=A1B2C3D4E5F60718293A4B5C6D7E8F90&c=0123456789ABCDEF";

    it("submits parsed p and c on Enter and clears the field", async () => {
      const input = makeFakeInput();
      const onTap = vi.fn();
      const onError = vi.fn();
      api.createWedgeCapture({ input, onTap, onError });

      input.value = validUrl;
      const prevented = vi.fn();
      input.dispatch("keydown", { key: "Enter", preventDefault: prevented });
      await new Promise((r) => setTimeout(r, 10));

      expect(prevented).toHaveBeenCalledTimes(1);
      expect(input.value).toBe("");
      expect(onError).not.toHaveBeenCalled();
      expect(onTap).toHaveBeenCalledTimes(1);
      expect(onTap).toHaveBeenCalledWith({
        ok: true,
        url: validUrl,
        p: "A1B2C3D4E5F60718293A4B5C6D7E8F90",
        c: "0123456789ABCDEF",
      });
    });

    it("handles partial input without Enter and supports Escape clearing", () => {
      const input = makeFakeInput();
      const onTap = vi.fn();
      const onError = vi.fn();
      const onPartial = vi.fn();
      const onClear = vi.fn();
      const onEmptyEscape = vi.fn();
      api.createWedgeCapture({ input, onTap, onError, onPartial, onClear, onEmptyEscape });

      input.value = "https://example.com/?p=PARTIAL";
      input.dispatch("input");
      expect(onPartial).toHaveBeenCalledWith(input.value.length);
      expect(onTap).not.toHaveBeenCalled();
      expect(onError).not.toHaveBeenCalled();

      input.dispatch("keydown", { key: "Escape" });
      expect(input.value).toBe("");
      expect(onClear).toHaveBeenCalledTimes(1);
      expect(onEmptyEscape).not.toHaveBeenCalled();

      input.dispatch("keydown", { key: "Escape" });
      expect(onEmptyEscape).toHaveBeenCalledTimes(1);
    });

    it("ignores empty Enter events and rejects invalid scans without calling onTap", () => {
      const input = makeFakeInput();
      const onTap = vi.fn();
      const onError = vi.fn();
      api.createWedgeCapture({ input, onTap, onError });

      input.value = "   ";
      input.dispatch("keydown", { key: "Enter" });
      expect(onTap).not.toHaveBeenCalled();
      expect(onError).not.toHaveBeenCalled();

      input.value = "garbage-scan";
      input.dispatch("keydown", { key: "Enter" });
      expect(input.value).toBe("");
      expect(onTap).not.toHaveBeenCalled();
      expect(onError).toHaveBeenCalledWith(expect.objectContaining({ ok: false, code: "invalid_url" }));
    });

    it("reads dynamic prefix/suffix getters and ignores overlapping rapid scans while in flight", async () => {
      const input = makeFakeInput();
      let prefix = "B";
      let resolveFirst!: () => void;
      const onTap = vi.fn(
        () =>
          new Promise<void>((resolve) => {
            resolveFirst = resolve;
          }),
      );
      const onBusy = vi.fn();
      const capture = api.createWedgeCapture({
        input,
        getPrefix: () => prefix,
        onTap,
        onBusy,
      });

      input.value = `B${validUrl}`;
      input.dispatch("keydown", { key: "Enter" });
      expect(capture.isInFlight()).toBe(true);

      input.value = `B${validUrl}`;
      input.dispatch("keydown", { key: "NumpadEnter" });
      expect(onBusy).toHaveBeenCalledTimes(1);
      expect(input.value).toBe("");

      resolveFirst();
      await new Promise((r) => setTimeout(r, 10));
      expect(capture.isInFlight()).toBe(false);
      expect(onTap).toHaveBeenCalledTimes(1);

      prefix = "C";
      input.value = `C${validUrl}`;
      input.dispatch("keydown", { key: "Enter" });
      resolveFirst();
      await new Promise((r) => setTimeout(r, 10));
      expect(onTap).toHaveBeenCalledTimes(2);
    });

    it("caps pathological input length without crashing and still reports too_long on Enter", () => {
      const input = makeFakeInput();
      const onTap = vi.fn();
      const onError = vi.fn();
      api.createWedgeCapture({ input, maxLength: 100, onTap, onError });

      input.value = "x".repeat(5000);
      input.dispatch("input");
      expect(input.value.length).toBe(101);

      input.dispatch("keydown", { key: "Enter" });
      expect(onTap).not.toHaveBeenCalled();
      expect(onError).toHaveBeenCalledWith(expect.objectContaining({ ok: false, code: "too_long" }));
    });

    it("stops handling events after destroy()", () => {
      const input = makeFakeInput();
      const onTap = vi.fn();
      const capture = api.createWedgeCapture({ input, onTap });

      capture.destroy();
      input.value = validUrl;
      input.dispatch("keydown", { key: "Enter" });
      expect(onTap).not.toHaveBeenCalled();
    });
  });
});

interface FullFakeElement {
  id: string;
  value: string;
  textContent: string;
  className: string;
  disabled: boolean;
  dataset: Record<string, string>;
  attrs: Record<string, string>;
  focused: number;
  classList: {
    contains: (cls: string) => boolean;
    add: (cls: string) => void;
    remove: (cls: string) => void;
    toggle: (cls: string, force?: boolean) => void;
  };
  getAttribute: (name: string) => string | null;
  setAttribute: (name: string, value: string) => void;
  replaceChildren: () => void;
  focus: () => void;
  addEventListener: (type: string, fn: (e: Record<string, unknown>) => void) => void;
  removeEventListener: (type: string, fn: (e: Record<string, unknown>) => void) => void;
  dispatch: (type: string, event?: Record<string, unknown>) => void;
}

function makeFullFakeEl(
  id: string,
  initialClasses: string[] = [],
  initialAttrs: Record<string, string> = {},
): FullFakeElement {
  const classes = new Set<string>(initialClasses);
  const attrs: Record<string, string> = { ...initialAttrs };
  const listeners = new Map<string, Set<(e: Record<string, unknown>) => void>>();
  return {
    id,
    value: "",
    textContent: "",
    className: initialClasses.join(" "),
    disabled: false,
    dataset: {},
    attrs,
    focused: 0,
    classList: {
      contains: (cls) => classes.has(cls),
      add: (cls) => { classes.add(cls); },
      remove: (cls) => { classes.delete(cls); },
      toggle: (cls, force) => {
        if (force === undefined) {
          if (classes.has(cls)) classes.delete(cls);
          else classes.add(cls);
        } else if (force) {
          classes.add(cls);
        } else {
          classes.delete(cls);
        }
      },
    },
    getAttribute: (name) => attrs[name] ?? null,
    setAttribute: (name, value) => { attrs[name] = value; },
    replaceChildren: () => {},
    focus() { this.focused++; },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type)!.add(fn);
    },
    removeEventListener(type, fn) {
      listeners.get(type)?.delete(fn);
    },
    dispatch(type, event = {}) {
      for (const fn of listeners.get(type) ?? []) {
        fn(event);
      }
    },
  };
}

function loadPosWithWedge(options: {
  supportsNfc?: boolean;
  fetchImpl: (url: string, init?: RequestInit) => Promise<Response>;
  posJs?: string;
}) {
  const elements = new Map<string, FullFakeElement>([
    ["pos-root", makeFullFakeEl("pos-root", [], { "data-currency-label": "credits" })],
    ["result-box", makeFullFakeEl("result-box", ["hidden"])],
    ["result-icon", makeFullFakeEl("result-icon")],
    ["result-title", makeFullFakeEl("result-title")],
    ["result-message", makeFullFakeEl("result-message")],
    ["idempotency-key", makeFullFakeEl("idempotency-key")],
    ["terminal-id", makeFullFakeEl("terminal-id")],
    ["amount-display", makeFullFakeEl("amount-display")],
    ["charge-btn", makeFullFakeEl("charge-btn")],
    ["new-sale-btn", makeFullFakeEl("new-sale-btn", ["hidden"])],
    ["mode-toggle", makeFullFakeEl("mode-toggle")],
    ["toggle-wedge", makeFullFakeEl("toggle-wedge", [], { "aria-pressed": "false" })],
    ["wedge-mode-status", makeFullFakeEl("wedge-mode-status", ["hidden"])],
    ["mode-free", makeFullFakeEl("mode-free", ["flex"])],
    ["mode-menu", makeFullFakeEl("mode-menu", ["hidden"])],
    ["menu-grid", makeFullFakeEl("menu-grid")],
    ["menu-items", makeFullFakeEl("menu-items")],
    ["menu-empty", makeFullFakeEl("menu-empty")],
    ["menu-edit-btn", makeFullFakeEl("menu-edit-btn")],
    ["cart-total", makeFullFakeEl("cart-total")],
    ["cart-count", makeFullFakeEl("cart-count")],
    ["cart-bar", makeFullFakeEl("cart-bar", ["hidden"])],
    ["cart-items", makeFullFakeEl("cart-items")],
    ["cart-clear-btn", makeFullFakeEl("cart-clear-btn")],
    ["tap-overlay", makeFullFakeEl("tap-overlay", [], { "aria-hidden": "true" })],
    ["overlay-amount", makeFullFakeEl("overlay-amount")],
    ["overlay-status", makeFullFakeEl("overlay-status")],
    ["overlay-cancel", makeFullFakeEl("overlay-cancel")],
    ["overlay-mode-badge", makeFullFakeEl("overlay-mode-badge", ["hidden"])],
    ["overlay-nfc-icon", makeFullFakeEl("overlay-nfc-icon")],
    ["overlay-help", makeFullFakeEl("overlay-help")],
    ["wedge-area", makeFullFakeEl("wedge-area", ["hidden"])],
    ["wedge-input", makeFullFakeEl("wedge-input")],
    ["wedge-status", makeFullFakeEl("wedge-status")],
    ["wedge-error", makeFullFakeEl("wedge-error", ["hidden"])],
    ["wedge-prefix", makeFullFakeEl("wedge-prefix")],
    ["wedge-suffix", makeFullFakeEl("wedge-suffix")],
    ["keypad", makeFullFakeEl("keypad")],
  ]);
  elements.get("wedge-input")!.disabled = true;

  const docListeners = new Map<string, Set<(e: Record<string, unknown>) => void>>();
  const doc = {
    getElementById: (id: string) => elements.get(id) ?? null,
    querySelectorAll: () => [],
    addEventListener: (type: string, fn: (e: Record<string, unknown>) => void) => {
      if (!docListeners.has(type)) docListeners.set(type, new Set());
      docListeners.get(type)!.add(fn);
    },
    activeElement: null as unknown,
    body: {},
  };
  for (const el of elements.values()) {
    const realFocus = el.focus.bind(el);
    el.focus = () => {
      realFocus();
      doc.activeElement = el;
    };
  }
  const win: Record<string, unknown> = {
    location: { href: "" },
    addEventListener: () => {},
    reportClientError: () => {},
  };
  const storage = new Map<string, string>();
  const localStorage = {
    getItem: (k: string) => storage.get(k) ?? null,
    setItem: (k: string, v: string) => { storage.set(k, v); },
  };
  let scanCalls = 0;
  let capturedOnTap: ((data: { url: string }) => Promise<void>) | null = null;
  const createNfcScanner = (opts: { onTap?: (data: { url: string }) => Promise<void> }) => {
    capturedOnTap = opts.onTap ?? null;
    return {
      scan: () => {
        scanCalls++;
        return Promise.resolve();
      },
      stop: () => {},
    };
  };
  const browserSupportsNfc = () => Boolean(options.supportsNfc);
  const canAutoStartNfc = () => Promise.resolve(false);
  const fetchWrapper = (url: string, init?: RequestInit) => {
    if (url.startsWith("/api/pos/menu")) {
      return Promise.resolve(new Response(JSON.stringify({ items: [] }), { status: 200 }));
    }
    return options.fetchImpl(url, init);
  };

  new Function("window", TAP_INPUT_JS)(win);
  new Function(
    "document",
    "window",
    "localStorage",
    "createNfcScanner",
    "browserSupportsNfc",
    "canAutoStartNfc",
    "crypto",
    "fetch",
    options.posJs ?? POS_JS,
  )(doc, win, localStorage, createNfcScanner, browserSupportsNfc, canAutoStartNfc, crypto, fetchWrapper);

  const pressKey = (key: string) => {
    elements.get("keypad")!.dispatch("click", {
      target: { closest: () => ({ dataset: { key } }) },
    });
  };
  const enterAmount = (digits: string) => {
    pressKey("clear");
    for (const ch of digits) pressKey(ch);
  };
  const clickCharge = async () => {
    elements.get("charge-btn")!.dispatch("click", {});
    await new Promise((r) => setTimeout(r, 10));
  };
  const wedgeScan = async (raw: string) => {
    const input = elements.get("wedge-input")!;
    input.value = raw;
    input.dispatch("input", {});
    input.dispatch("keydown", { key: "Enter", preventDefault: () => {} });
    await new Promise((r) => setTimeout(r, 25));
  };

  return {
    elements,
    storage,
    setActiveElement: (el: unknown) => { doc.activeElement = el; },
    getScanCalls: () => scanCalls,
    enterAmount,
    clickCharge,
    wedgeScan,
    tapNfc: async (url: string) => {
      await capturedOnTap?.({ url });
      await new Promise((r) => setTimeout(r, 25));
    },
  };
}

describe("POS + Top-Up template & script integration with tap-input.js", () => {
  it("renders tap-input.js before pos.js and topup.js with accessible wedge controls on POS", () => {
    const posHtml = renderPosPage({ host: "example.com", currencyLabel: "sats" });
    expect(posHtml.indexOf("/static/js/tap-input.js")).toBeGreaterThan(-1);
    expect(posHtml.indexOf("/static/js/tap-input.js")).toBeLessThan(posHtml.indexOf("/static/js/pos.js"));
    expect(posHtml).toContain('id="toggle-wedge"');
    expect(posHtml).toContain('id="wedge-input"');
    expect(posHtml).toContain('id="wedge-status"');
    expect(posHtml).toContain('aria-live="polite"');
    expect(posHtml).toContain('id="wedge-error"');
    expect(posHtml).toContain('aria-live="assertive"');
    expect(posHtml).toContain('id="wedge-prefix"');
    expect(posHtml).toContain('id="wedge-suffix"');

    const topupHtml = renderTopupPage({ host: "example.com", currencyLabel: "sats" });
    expect(topupHtml.indexOf("/static/js/tap-input.js")).toBeGreaterThan(-1);
    expect(topupHtml.indexOf("/static/js/tap-input.js")).toBeLessThan(topupHtml.indexOf("/static/js/topup.js"));
  });

  it("POS defaults to wedge mode without Web NFC, never auto-submits when idle, and charges on valid scan", async () => {
    const bodies: Record<string, unknown>[] = [];
    const page = loadPosWithWedge({
      supportsNfc: false,
      fetchImpl: async (_url, init) => {
        bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
        return new Response(JSON.stringify({ success: true, amount: 250, balance: 750 }), { status: 200 });
      },
    });

    expect(page.elements.get("toggle-wedge")!.getAttribute("aria-pressed")).toBe("true");
    expect(page.elements.get("wedge-mode-status")!.classList.contains("hidden")).toBe(false);
    expect(page.elements.get("wedge-input")!.disabled).toBe(true);

    page.enterAmount("250");
    await page.wedgeScan("https://example.com/?p=AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA&c=BBBBBBBBBBBBBBBB");
    expect(bodies).toHaveLength(0);

    await page.clickCharge();
    expect(page.getScanCalls()).toBe(0);
    expect(page.elements.get("tap-overlay")!.classList.contains("visible")).toBe(true);
    expect(page.elements.get("wedge-area")!.classList.contains("hidden")).toBe(false);
    expect(page.elements.get("wedge-input")!.disabled).toBe(false);
    expect(page.elements.get("wedge-input")!.focused).toBeGreaterThan(0);

    await page.wedgeScan("garbage-input");
    expect(bodies).toHaveLength(0);
    expect(page.elements.get("wedge-error")!.classList.contains("hidden")).toBe(false);
    expect(page.elements.get("wedge-error")!.textContent).toContain("Invalid card URL");
    expect(page.elements.get("amount-display")!.textContent).toBe("250");
    expect(page.elements.get("overlay-amount")!.textContent).toBe("250 credits");

    await page.wedgeScan("javascript:alert(1)?p=AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA&c=BBBBBBBBBBBBBBBB");
    expect(bodies).toHaveLength(0);
    expect(page.elements.get("wedge-error")!.textContent).toContain("Unsupported URL scheme");

    await page.wedgeScan("https://example.com/");
    expect(bodies).toHaveLength(0);
    expect(page.elements.get("wedge-error")!.textContent).toContain("missing p or c");

    const prefixEl = page.elements.get("wedge-prefix")!;
    prefixEl.value = "B";
    prefixEl.dispatch("input", {});
    const suffixEl = page.elements.get("wedge-suffix")!;
    suffixEl.value = ";";
    suffixEl.dispatch("input", {});
    expect(page.storage.get("pos_wedge_prefix")).toBe("B");
    expect(page.storage.get("pos_wedge_suffix")).toBe(";");

    await page.wedgeScan("Bhttps://example.com/?p=AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA&c=BBBBBBBBBBBBBBBB;\r\n");
    expect(bodies).toHaveLength(1);
    expect(bodies[0]).toMatchObject({
      p: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
      c: "BBBBBBBBBBBBBBBB",
      amount: 250,
    });
    expect(page.elements.get("result-title")!.textContent).toBe("Payment approved");
    expect(page.elements.get("amount-display")!.textContent).toBe("250");
    expect(page.elements.get("tap-overlay")!.classList.contains("visible")).toBe(false);
    expect(page.elements.get("tap-overlay")!.classList.contains("wedge-mode")).toBe(false);
  });

  it("POS drops focus from a keypad key after a pointer click, so a reader's Enter cannot repeat it", async () => {
    const page = loadPosWithWedge({
      supportsNfc: false,
      fetchImpl: async () => new Response(JSON.stringify({ success: true }), { status: 200 }),
    });
    let blurs = 0;
    const clickKey = (key: string, detail: number) => {
      page.elements.get("keypad")!.dispatch("click", {
        detail,
        target: {
          closest: () => ({
            dataset: { key },
            blur: () => {
              blurs++;
            },
          }),
        },
      });
    };

    clickKey("2", 1);
    clickKey("5", 1);
    clickKey("0", 1);
    expect(page.elements.get("amount-display")!.textContent).toBe("250");
    expect(blurs).toBe(3);

    clickKey("0", 0);
    expect(blurs).toBe(3);
    expect(page.elements.get("amount-display")!.textContent).toBe("2,500");
  });

  it("POS marks the overlay as wedge-mode only while a USB reader charge is armed, and ships the rule that hides the NFC icon", async () => {
    const fetchImpl = async () => new Response(JSON.stringify({ success: true }), { status: 200 });
    const page = loadPosWithWedge({ supportsNfc: false, fetchImpl });
    const overlay = page.elements.get("tap-overlay")!;
    expect(overlay.classList.contains("wedge-mode")).toBe(false);

    page.enterAmount("100");
    await page.clickCharge();
    expect(overlay.classList.contains("wedge-mode")).toBe(true);
    expect(overlay.classList.contains("visible")).toBe(true);

    page.elements.get("new-sale-btn")!.dispatch("click", {});
    expect(overlay.classList.contains("wedge-mode")).toBe(false);

    const nfcPage = loadPosWithWedge({ supportsNfc: true, fetchImpl });
    nfcPage.enterAmount("100");
    await nfcPage.clickCharge();
    expect(nfcPage.getScanCalls()).toBe(1);
    expect(nfcPage.elements.get("tap-overlay")!.classList.contains("wedge-mode")).toBe(false);

    expect(renderPosPage({ host: "example.com", currencyLabel: "sats" })).toContain(
      "#tap-overlay.wedge-mode #overlay-nfc-icon { display: none; }",
    );
  });

  it("POS retries focus on the capture field while the browser refuses it, then stops once it lands", async () => {
    const armAndCountAcceptedFocus = async (posJs?: string) => {
      const page = loadPosWithWedge({
        supportsNfc: false,
        posJs,
        fetchImpl: async () => new Response(JSON.stringify({ success: true }), { status: 200 }),
      });
      const input = page.elements.get("wedge-input")!;
      const acceptedFocus = input.focus;
      let refused = 2;
      input.focus = () => {
        if (refused > 0) {
          refused--;
          return;
        }
        acceptedFocus();
      };
      page.enterAmount("100");
      await page.clickCharge();
      await new Promise((r) => setTimeout(r, 200));
      return input.focused;
    };

    expect(await armAndCountAcceptedFocus()).toBe(1);

    const retryLine = "setTimeout(function() { focusWedgeInput(remaining - 1); }, 30);";
    const withoutRetry = POS_JS.replace(retryLine, "");
    expect(withoutRetry).not.toBe(POS_JS);
    expect(await armAndCountAcceptedFocus(withoutRetry)).toBe(0);
  });

  it("POS keeps NFC as the default input when Web NFC exists and remembers an explicit USB reader choice", async () => {
    const fetchImpl = async () => new Response(JSON.stringify({ success: true }), { status: 200 });
    const withNfc = loadPosWithWedge({ supportsNfc: true, fetchImpl });
    const toggle = withNfc.elements.get("toggle-wedge")!;
    expect(toggle.classList.contains("hidden")).toBe(false);
    expect(toggle.getAttribute("aria-pressed")).toBe("false");
    expect(withNfc.elements.get("wedge-mode-status")!.classList.contains("hidden")).toBe(true);

    toggle.dispatch("click", {});
    expect(toggle.getAttribute("aria-pressed")).toBe("true");
    expect(withNfc.storage.get("pos_input_mode")).toBe("wedge");

    toggle.dispatch("click", {});
    expect(toggle.getAttribute("aria-pressed")).toBe("false");
    expect(withNfc.storage.get("pos_input_mode")).toBe("nfc");

    withNfc.enterAmount("100");
    await withNfc.clickCharge();
    expect(withNfc.getScanCalls()).toBe(1);
    expect(withNfc.elements.get("wedge-area")!.classList.contains("hidden")).toBe(true);

    const forced = loadPosWithWedge({ supportsNfc: false, fetchImpl });
    expect(forced.elements.get("toggle-wedge")!.classList.contains("hidden")).toBe(true);
  });

  it("POS Escape clears partial wedge input first and cancels charge on second Escape", async () => {
    const page = loadPosWithWedge({
      supportsNfc: false,
      fetchImpl: async () => new Response(JSON.stringify({ success: true }), { status: 200 }),
    });

    page.enterAmount("100");
    await page.clickCharge();
    const wedgeInput = page.elements.get("wedge-input")!;
    wedgeInput.value = "https://example.com/?p=PARTIAL";
    wedgeInput.dispatch("input", {});
    expect(page.elements.get("wedge-status")!.textContent).toContain("Reading card data");

    wedgeInput.dispatch("keydown", { key: "Escape", preventDefault: () => {} });
    expect(wedgeInput.value).toBe("");
    expect(page.elements.get("tap-overlay")!.classList.contains("visible")).toBe(true);

    wedgeInput.dispatch("keydown", { key: "Escape", preventDefault: () => {} });
    expect(page.elements.get("tap-overlay")!.classList.contains("visible")).toBe(false);
    expect(page.elements.get("result-title")!.textContent).toBe("Cancelled");
    expect(page.elements.get("amount-display")!.textContent).toBe("100");
  });

  it("Top-Up page uses tap-input.js and rejects non-http(s) wedge URLs without fetching", async () => {
    const bodies: Record<string, unknown>[] = [];
    const elements = new Map<string, FullFakeElement>([
      ["result-box", makeFullFakeEl("result-box", ["hidden"])],
      ["result-icon", makeFullFakeEl("result-icon")],
      ["result-title", makeFullFakeEl("result-title")],
      ["result-message", makeFullFakeEl("result-message")],
      ["amount-display", makeFullFakeEl("amount-display")],
      ["keypad", makeFullFakeEl("keypad")],
      ["nfc-tap-btn", makeFullFakeEl("nfc-tap-btn")],
      ["wedge-area", makeFullFakeEl("wedge-area", ["hidden"])],
      ["wedge-input", makeFullFakeEl("wedge-input")],
      ["nfc-btn-area", makeFullFakeEl("nfc-btn-area")],
      ["toggle-wedge", makeFullFakeEl("toggle-wedge")],
      ["logout-btn", makeFullFakeEl("logout-btn")],
      ["idempotency-key", makeFullFakeEl("idempotency-key")],
    ]);
    const doc = { getElementById: (id: string) => elements.get(id) ?? null };
    const win: Record<string, unknown> = { location: { href: "" }, addEventListener: () => {}, reportClientError: () => {} };
    new Function("window", TAP_INPUT_JS)(win);
    new Function(
      "document",
      "window",
      "createNfcScanner",
      "browserSupportsNfc",
      "canAutoStartNfc",
      "crypto",
      "fetch",
      TOPUP_JS,
    )(
      doc,
      win,
      () => ({ scan: () => Promise.resolve(), stop: () => {} }),
      () => false,
      () => Promise.resolve(false),
      crypto,
      async (_url: string, init: RequestInit) => {
        bodies.push(JSON.parse(String(init.body)) as Record<string, unknown>);
        return new Response(JSON.stringify({ success: true, amount: 500, balance: 500 }), { status: 200 });
      },
    );

    const press = (key: string) =>
      elements.get("keypad")!.dispatch("click", { target: { closest: () => ({ dataset: { key } }) } });
    press("5");
    press("0");
    press("0");

    const wedgeInput = elements.get("wedge-input")!;
    wedgeInput.value = "javascript:alert(1)?p=AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA&c=BBBBBBBBBBBBBBBB";
    wedgeInput.dispatch("keydown", { key: "Enter", preventDefault: () => {} });
    await new Promise((r) => setTimeout(r, 20));
    expect(bodies).toHaveLength(0);
    expect(elements.get("result-title")!.textContent).toBe("Invalid card read");
    expect(elements.get("result-message")!.textContent).toContain("Unsupported URL scheme");

    wedgeInput.value = "https://example.com/?p=AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA&c=BBBBBBBBBBBBBBBB\r\n";
    wedgeInput.dispatch("keydown", { key: "Enter", preventDefault: () => {} });
    await new Promise((r) => setTimeout(r, 25));
    expect(bodies).toHaveLength(1);
    expect(bodies[0]).toMatchObject({
      p: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
      c: "BBBBBBBBBBBBBBBB",
      amount: 500,
    });
    expect(elements.get("result-title")!.textContent).toBe("Top-up successful");
  });
});
