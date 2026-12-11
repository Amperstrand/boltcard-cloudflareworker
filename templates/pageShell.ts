import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "../cryptoutils.js";
import { TAILWIND_CSS } from "../static/tailwind-css.js";
import { getStaticScriptCacheKey, rawHtml, safe, staticScript } from "../utils/rawTemplate.js";
import { getDeployRevision, getJsFingerprint } from "../utils/deployInfo.js";

export const TAILWIND_CSS_HASH: string = bytesToHex(
  sha256(new TextEncoder().encode(TAILWIND_CSS))
).slice(0, 12);

interface RenderTailwindPageOptions {
  title: string;
  content: string;
  bodyClass?: string;
  htmlClass?: string;
  styles?: string;
  headScripts?: string;
  metaRobots?: string;
  csrf?: boolean;
}

export function renderTailwindPage({
  title,
  content,
  bodyClass = "",
  htmlClass = "dark",
  styles = "",
  headScripts = "",
  metaRobots = "",
  csrf = false,
}: RenderTailwindPageOptions): string {
  const deployRevision = getDeployRevision();
  const jsFingerprint = getJsFingerprint();
  return rawHtml`<!DOCTYPE html>
<html lang="en" class="${htmlClass}">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    ${metaRobots ? safe(rawHtml`<meta name="robots" content="${metaRobots}" />`) : ""}
    <link rel="manifest" href="/static/manifest.webmanifest" />
    <meta name="theme-color" content="#10b981" />
    <meta name="apple-mobile-web-app-capable" content="yes" />
    <meta name="apple-mobile-web-app-status-bar-style" content="black-translucent" />
    <meta name="apple-mobile-web-app-title" content="Bolt Card" />
    <link rel="apple-touch-icon" href="/static/icons/bolt.svg" />
    <title>${title}</title>
    <meta name="deploy-revision" content="${deployRevision}" />
    <meta name="js-fingerprint" content="${jsFingerprint}" />
    <link rel="stylesheet" href="/static/css/tailwind.css?v=${encodeURIComponent(TAILWIND_CSS_HASH)}" />
    <script src="/static/js/client-error.js?v=${encodeURIComponent(getStaticScriptCacheKey("client-error.js"))}"></script>
    ${staticScript("vendor-aes-js.js")}
    ${staticScript("virtual-card-sim.js")}
    ${staticScript("nfc.js")}
    ${safe(headScripts)}
    ${styles ? safe(rawHtml`<style>${styles}</style>`) : ""}
    ${csrf ? safe(rawHtml`<script src="/static/js/csrf.js?v=${encodeURIComponent(getStaticScriptCacheKey("csrf.js"))}"></script>`) : ""}
  </head>
  <body class="${bodyClass}">
${safe(content)}
    ${staticScript("nfc-gate.js")}
  </body>
</html>`;
}
