import { SafeHtml, escapeHtml, safe } from "./escapeHtml.js";
import { getDeployRevision } from "./deployInfo.js";
import { getStaticJsHash } from "../static/js/registry.js";

export function rawHtml(strings: TemplateStringsArray, ...values: unknown[]): string {
  let result = "";
  for (let i = 0; i < strings.raw.length; i++) {
    result += strings.raw[i]!
      .replace(/\\`/g, "`")
      .replace(/\\\$\{/g, "${");
    if (i < values.length) {
      const v = values[i];
      result += v instanceof SafeHtml ? v.html : escapeHtml(v);
    }
  }
  return result;
}

export function getStaticScriptCacheKey(filename: string): string {
  return getStaticJsHash(filename) ?? getDeployRevision();
}

export function staticScript(filename: string): SafeHtml {
  const v = encodeURIComponent(getStaticScriptCacheKey(filename));
  return safe(rawHtml`<script src="/static/js/${filename}?v=${v}" defer></script>`);
}

export { escapeHtml, SafeHtml, safe, jsString } from "./escapeHtml.js";
