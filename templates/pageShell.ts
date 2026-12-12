import { TAILWIND_CSS_HASH } from "../static/tailwind-css.js";
import { getStaticScriptCacheKey, rawHtml, safe, staticScript } from "../utils/rawTemplate.js";
import { getDeployRevision, getJsFingerprint } from "../utils/deployInfo.js";

export { TAILWIND_CSS_HASH };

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
    <div id="nfc-hold-bar" data-nfc-hold-state="released" style="position:fixed;bottom:0.5rem;right:0.5rem;z-index:40;" class="hidden items-center gap-2 rounded-full border border-gray-700 bg-gray-900/90 px-3 py-1 text-xs text-gray-300 shadow-lg"><span id="nfc-hold-status" class="cursor-pointer">NFC: released</span><button id="nfc-hold-toggle" type="button" class="underline hover:text-white">Hold off</button></div>
    ${staticScript("nfc-gate.js")}
  </body>
</html>`;
}
