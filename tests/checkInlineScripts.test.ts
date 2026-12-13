import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import {
  INLINE_SCRIPT_BASELINE,
  auditInlineScripts,
  auditInlineScriptsFromMap,
  findInlineScripts,
} from "../scripts/check-innerhtml.js";

function lines(source: string): string[] {
  return findInlineScripts(source).map((v) => `${v.line}:${v.kind}:${v.name}`);
}

describe("findInlineScripts", () => {
  it("flags inline event handlers, whatever the quote style", () => {
    expect(lines('<button id="a" onclick="go()">x</button>')).toEqual(["1:handler:onclick"]);
    expect(lines("<button id='a' onerror='go()'>x</button>")).toEqual(["1:handler:onerror"]);
    expect(lines("<input onfocus = \"go()\" >")).toEqual(["1:handler:onfocus"]);
    expect(lines("<body onload=${start}>")).toEqual(["1:handler:onload"]);
    expect(lines('<div ONCLICK="go()"></div>')).toEqual(["1:handler:onclick"]);
  });

  it("flags a script tag without src, including a multi-line tag and a bare one", () => {
    expect(lines("<script>\nalert(1);\n</script>")).toEqual(["1:script:script"]);
    expect(lines('<script type="module">\nalert(1);\n</script>')).toEqual(["1:script:script"]);
    expect(lines("<script\n  type=\"text/javascript\"\n>code</script>")).toEqual(["1:script:script"]);
  });

  it("allows a script tag that names its source, the form staticScript() and pageShell emit", () => {
    expect(lines('<script src="/static/js/nfc.js?v=abc" defer></script>')).toEqual([]);
    expect(lines('<script\n  src="/static/js/nfc.js?v=abc"\n  defer></script>')).toEqual([]);
    expect(lines('<script src="/static/js/csrf.js?v=${encodeURIComponent(key)}"></script>')).toEqual([]);
  });

  it("does not read handler names out of attribute values, text, or code outside a tag", () => {
    expect(lines('<p title="press onclick= to run">turn on = now</p>')).toEqual([]);
    expect(lines("<p data-note='text onerror=1 inside a value'>x</p>")).toEqual([]);
    expect(
      lines([
        "const handler = () => {",
        "  ndef.onreading = (e) => e.serialNumber;",
        "  const url = '/x?onExisting=UpdateVersion';",
        "  if (a <limit && onload === undefined) return;",
        "};",
      ].join("\n")),
    ).toEqual([]);
  });

  it("does not end a tag at a > inside a quoted value", () => {
    expect(lines('<div title="a > b" onclick="go()">x</div>')).toEqual(["1:handler:onclick"]);
    expect(lines('<div title="a > b" class="c">x</div>')).toEqual([]);
  });

  it("reports the line of each finding", () => {
    expect(
      lines(["<div>", '  <button onclick="a()">1</button>', "<p>text</p>", "<script>x</script>", "</div>"].join("\n")),
    ).toEqual(["2:handler:onclick", "4:script:script"]);
  });
});

describe("inline script audit", () => {
  it("fails on any inline handler or script block in a rendered page", () => {
    const res = auditInlineScriptsFromMap({
      files: { "handlers/a.ts": 'const h = `<button onclick="go()">x</button>`;' },
      baseline: {},
    });
    expect(res.ok).toBe(false);
    expect(res.total).toBe(1);
    expect(res.violations).toHaveLength(2);
    expect(res.violations[0]).toContain("handlers/a.ts:1: inline event handler \"onclick\" on <button>");
    expect(res.violations[1]).toContain("handlers/a.ts: 1 inline script(s) (allowed: 0) — NEW inline script detected!");
  });

  it("is satisfied only by an exact match with the baseline", () => {
    const one = { "routes/x.ts": "<script>a()</script>" };
    const exact = auditInlineScriptsFromMap({ files: one, baseline: { "routes/x.ts": 1 } });
    expect(exact.ok).toBe(true);
    expect(exact.baselined).toHaveLength(1);
    expect(exact.baselined[0]).toContain("routes/x.ts:1: inline <script> block");

    const more = auditInlineScriptsFromMap({
      files: { "routes/x.ts": "<script>a()</script><p onclick=\"b()\">x</p>" },
      baseline: { "routes/x.ts": 1 },
    });
    expect(more.ok).toBe(false);
    expect(more.violations.some((v: string) => v.includes("NEW inline script detected"))).toBe(true);

    const fixed = auditInlineScriptsFromMap({ files: { "routes/x.ts": '<p class="ok">x</p>' }, baseline: { "routes/x.ts": 1 } });
    expect(fixed.ok).toBe(false);
    expect(fixed.violations.some((v: string) => v.includes("lower INLINE_SCRIPT_BASELINE"))).toBe(true);

    const gone = auditInlineScriptsFromMap({ files: {}, baseline: { "routes/x.ts": 1 } });
    expect(gone.ok).toBe(false);
    expect(gone.violations.some((v: string) => v.includes("has no counterpart on disk"))).toBe(true);
  });
});

describe("inline script audit on the repository checkout", () => {
  it("passes: every page script is a static file and every remaining inline block is listed in the baseline", () => {
    const res = auditInlineScripts();
    expect(res.violations).toEqual([]);
    expect(res.ok).toBe(true);
    expect(res.checkedFiles).toBeGreaterThan(50);
    const allowed = Object.values(INLINE_SCRIPT_BASELINE).reduce((sum, n) => sum + n, 0);
    expect(res.total).toBe(allowed);
    expect(res.baselined).toHaveLength(allowed);
  });

  it("fails when a rendered page regresses to an inline handler or an inline block", () => {
    const real = (rel: string): string => readFileSync(new URL(`../${rel}`, import.meta.url), "utf8");
    const cases: Array<[string, string, string]> = [
      ["handlers/reportsHandler.ts", '<button id="print-report-btn" type="button"', ' onclick="window.print()"'],
      ["routes/public.ts", '<button id="btn"', ' onclick="startScan()"'],
      ["handlers/testErrorHandler.ts", "Fire reportClientError</button>", "<script>alert(1)</script>"],
      ["templates/pageShell.ts", '${staticScript("vendor-aes-js.js")}', "<script>alert(1)</script>"],
    ];
    for (const [rel, anchor, injected] of cases) {
      const source = real(rel);
      expect(source).toContain(anchor);
      const mutated = source.replace(anchor, anchor + injected);
      expect(mutated).not.toBe(source);
      const res = auditInlineScriptsFromMap({ files: { [rel]: mutated }, baseline: {} });
      expect(res.ok, rel).toBe(false);
      expect(res.violations.some((v: string) => v.startsWith(`  ${rel}:`)), rel).toBe(true);
    }

    const clean = auditInlineScriptsFromMap({
      files: {
        "handlers/reportsHandler.ts": real("handlers/reportsHandler.ts"),
        "routes/public.ts": real("routes/public.ts"),
        "handlers/testErrorHandler.ts": real("handlers/testErrorHandler.ts"),
        "templates/pageShell.ts": real("templates/pageShell.ts"),
      },
      baseline: {},
    });
    expect(clean.violations).toEqual([]);
  });
});
