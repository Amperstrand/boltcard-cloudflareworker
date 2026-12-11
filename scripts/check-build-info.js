#!/usr/bin/env node
import { existsSync, readdirSync, readFileSync } from "fs";
import { join, resolve } from "path";
import { fileURLToPath } from "url";
import {
  FILE_ORDER,
  computeAssetHash,
  escapeForTemplateLiteral,
  jsName,
  normalizeAssetContent,
} from "./sync-js-exports.mjs";

const DEFAULT_ROOT = join(import.meta.dirname, "..");

function escapeRegex(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function auditBuildInfo(options = {}) {
  const rootDir = options.rootDir ?? DEFAULT_ROOT;
  const fileOrder = options.fileOrder ?? FILE_ORDER;
  const issues = [];

  const buildInfoPath = join(rootDir, "utils", "buildInfo.ts");
  if (!existsSync(buildInfoPath)) {
    issues.push("utils/buildInfo.ts is missing");
  } else {
    const buildInfoContent = readFileSync(buildInfoPath, "utf8");
    if (/export\s+const\s+BUILD_REVISION\s*=\s*"[0-9a-f]{7,40}"/.test(buildInfoContent)) {
      issues.push("utils/buildInfo.ts hardcodes a git commit SHA in BUILD_REVISION; inject __BUILD_REVISION__ at build time instead");
    }
    if (!buildInfoContent.includes("__BUILD_REVISION__")) {
      issues.push("utils/buildInfo.ts must read compile-time __BUILD_REVISION__");
    }
    if (!/export\s+const\s+BUILD_REVISION\b/.test(buildInfoContent)) {
      issues.push("utils/buildInfo.ts must export BUILD_REVISION");
    }
    if (!/export\s+const\s+JS_FINGERPRINT\b/.test(buildInfoContent)) {
      issues.push("utils/buildInfo.ts must export JS_FINGERPRINT");
    }
  }

  const rawTemplatePath = join(rootDir, "utils", "rawTemplate.ts");
  if (!existsSync(rawTemplatePath)) {
    issues.push("utils/rawTemplate.ts is missing");
  } else {
    const rawTemplateContent = readFileSync(rawTemplatePath, "utf8");
    if (!rawTemplateContent.includes("getStaticJsHash")) {
      issues.push("utils/rawTemplate.ts must derive staticScript() cache keys from getStaticJsHash()");
    }
  }

  const jsDir = join(rootDir, "static", "js");
  const exportsPath = join(jsDir, "exports.ts");
  const registryPath = join(jsDir, "registry.ts");

  if (!existsSync(exportsPath)) {
    issues.push("static/js/exports.ts is missing");
  }
  if (!existsSync(registryPath)) {
    issues.push("static/js/registry.ts is missing");
  }

  if (existsSync(jsDir)) {
    const diskFiles = readdirSync(jsDir)
      .filter((f) => f.endsWith(".js") && f !== "exports.js")
      .sort();
    const orderSet = new Set(fileOrder);
    for (const f of diskFiles) {
      if (!orderSet.has(f)) {
        issues.push(`static/js/${f} exists on disk but is missing from sync-js-exports.mjs FILE_ORDER`);
      }
    }
  } else {
    issues.push("static/js directory is missing");
  }

  if (issues.length > 0 && (!existsSync(exportsPath) || !existsSync(registryPath))) {
    return { ok: false, checkedFiles: 0, issues };
  }

  const exportsContent = readFileSync(exportsPath, "utf8");
  const registryContent = readFileSync(registryPath, "utf8");

  const registryEntries = new Map();
  for (const match of registryContent.matchAll(
    /"([a-z0-9-]+\.js)":\s*\{\s*content:\s*([A-Z0-9_]+),\s*hash:\s*([A-Z0-9_]+)\s*\}/g
  )) {
    registryEntries.set(match[1], { contentConst: match[2], hashConst: match[3] });
  }

  const orderSet = new Set(fileOrder);
  for (const filename of registryEntries.keys()) {
    if (!orderSet.has(filename)) {
      issues.push(`static/js/registry.ts serves ${filename} which is missing from FILE_ORDER`);
    }
  }

  let checkedFiles = 0;
  for (const filename of fileOrder) {
    const filePath = join(jsDir, filename);
    if (!existsSync(filePath)) {
      issues.push(`static/js/${filename} is listed in FILE_ORDER but missing on disk`);
      continue;
    }

    const raw = readFileSync(filePath, "utf8");
    const normalized = normalizeAssetContent(raw);
    const expectedHash = computeAssetHash(normalized);
    const constName = jsName(filename);
    const expectedHashConst = `${constName}_HASH`;

    const hashRe = new RegExp(`export\\s+const\\s+${escapeRegex(expectedHashConst)}\\s*=\\s*"([^"]+)"`);
    const hashMatch = exportsContent.match(hashRe);
    if (!hashMatch) {
      issues.push(`static/js/exports.ts is missing ${expectedHashConst} for ${filename}`);
    } else if (hashMatch[1] !== expectedHash) {
      issues.push(
        `static/js/exports.ts hash mismatch for ${filename}: stored=${hashMatch[1]}, expected=${expectedHash}`
      );
    }

    const expectedBodyDecl = `export const ${constName} = \`${escapeForTemplateLiteral(normalized)}\`;`;
    if (!exportsContent.includes(expectedBodyDecl)) {
      issues.push(`static/js/exports.ts content mismatch for ${filename} (run \`node scripts/sync-js-exports.mjs\`)`);
    }

    const regEntry = registryEntries.get(filename);
    if (!regEntry) {
      issues.push(`static/js/registry.ts is missing STATIC_JS_FILES entry for ${filename}`);
    } else {
      if (regEntry.contentConst !== constName) {
        issues.push(
          `static/js/registry.ts binds ${filename} content to ${regEntry.contentConst} instead of ${constName}`
        );
      }
      if (regEntry.hashConst !== expectedHashConst) {
        issues.push(
          `static/js/registry.ts binds ${filename} hash to ${regEntry.hashConst} instead of ${expectedHashConst}`
        );
      }
    }

    checkedFiles++;
  }

  return { ok: issues.length === 0, checkedFiles, issues };
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const result = auditBuildInfo();
  if (result.ok) {
    console.log(
      `build-info audit: ${result.checkedFiles} static JS assets match their SHA-256 content hashes and buildInfo uses build-time __BUILD_REVISION__. OK.`
    );
    process.exit(0);
  }
  console.error(`build-info audit: ${result.issues.length} issue(s) found`);
  for (const issue of result.issues) {
    console.error(`  - ${issue}`);
  }
  console.error(`\nFix: run \`node scripts/sync-js-exports.mjs\` if static JS assets changed.`);
  process.exit(1);
}
