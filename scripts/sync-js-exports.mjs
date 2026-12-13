#!/usr/bin/env node
import { existsSync, readFileSync, writeFileSync } from "fs";
import { createHash } from "crypto";
import { basename, join, resolve } from "path";
import { fileURLToPath } from "url";

const DEFAULT_ROOT = join(import.meta.dirname, "..");

export const FILE_ORDER = [
  "vendor-aes-js.js",
  "vendor-qrcodejs.js",
  "nfc.js",
  "nfc-gate.js",
  "tap-input.js",
  "virtual-card-sim.js",
  "virtual-card-widget.js",
  "client-error.js",
  "helpers.js",
  "card-info.js",
  "card-actions.js",
  "programming.js",
  "csrf.js",
  "card-dashboard.js",
  "debug.js",
  "login.js",
  "activate.js",
  "analytics.js",
  "card-audit.js",
  "menu-editor.js",
  "wipe.js",
  "bulk-wipe.js",
  "two-factor.js",
  "bolt11-decode.js",
  "pos.js",
  "topup.js",
  "refund.js",
  "reconciliation.js",
  "void.js",
  "identity.js",
  "sw-register.js",
  "health.js",
  "credential.js",
  "nostr-pairing.js",
  "verify.js",
  "shift-report.js",
  "nfc-uid.js",
  "test-error.js",
];

export function jsName(filename) {
  return basename(filename, ".js")
    .toUpperCase()
    .replace(/-/g, "_") + "_JS";
}

export function normalizeAssetContent(content) {
  return content.replace(/\n$/, "");
}

export function computeAssetHash(content) {
  return createHash("sha256").update(normalizeAssetContent(content), "utf8").digest("hex").slice(0, 12);
}

export function escapeForTemplateLiteral(content) {
  return content
    .replace(/\\/g, "\\\\")
    .replace(/`/g, "\\`")
    .replace(/\$\{/g, "\\${");
}

export function buildExportsContent(entries) {
  const lines = [];
  for (const entry of entries) {
    lines.push(`export const ${entry.constName} = \`${escapeForTemplateLiteral(entry.content)}\`;`);
    lines.push(`export const ${entry.constName}_HASH = "${entry.hash}";`);
    lines.push("");
  }
  return lines.join("\n");
}

export function syncJsExports(rootDir = DEFAULT_ROOT, fileOrder = FILE_ORDER) {
  const jsDir = join(rootDir, "static", "js");
  const exportsFile = join(jsDir, "exports.ts");

  const entries = [];
  for (const filename of fileOrder) {
    const filePath = join(jsDir, filename);
    let content;
    try {
      content = readFileSync(filePath, "utf8");
    } catch {
      console.error(`SKIP: ${filename} not found`);
      continue;
    }

    const normalized = normalizeAssetContent(content);
    const hash = computeAssetHash(normalized);
    const constName = jsName(filename);

    entries.push({ filename, constName, content: normalized, hash });
  }

  const nextContent = buildExportsContent(entries);
  const prevContent = existsSync(exportsFile) ? readFileSync(exportsFile, "utf8") : null;
  const changed = prevContent !== nextContent;
  if (changed) {
    writeFileSync(exportsFile, nextContent, "utf8");
  }

  const reRead = readFileSync(exportsFile, "utf8");
  let mismatches = 0;
  for (const entry of entries) {
    const expected = `\`${escapeForTemplateLiteral(entry.content)}\``;
    if (!reRead.includes(expected.slice(0, 100))) {
      console.error(`MISMATCH: ${entry.filename}`);
      mismatches++;
    }
  }

  return { ok: mismatches === 0, count: entries.length, changed, mismatches };
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const result = syncJsExports();
  if (result.ok) {
    console.log(
      result.changed
        ? `sync-js-exports: ${result.count} files synced to exports.ts`
        : `sync-js-exports: ${result.count} files already up to date`
    );
  } else {
    console.error(`sync-js-exports: ${result.mismatches} mismatches detected!`);
    process.exit(1);
  }
}
