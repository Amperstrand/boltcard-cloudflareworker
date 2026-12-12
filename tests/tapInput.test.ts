import { describe, it, expect, vi } from "vitest";
import { TAP_INPUT_JS } from "../static/js/exports.js";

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
