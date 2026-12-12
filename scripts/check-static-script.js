#!/usr/bin/env node
import { readdirSync, readFileSync } from "fs";
import { join, resolve } from "path";
import { fileURLToPath } from "url";

const DEFAULT_ROOT = join(import.meta.dirname, "..");

function hasValidContentHashedScriptSrc(rest, quote, assetFile) {
  if ((quote !== '"' && quote !== "'") || !assetFile) {
    return false;
  }
  const allowed = [
    `src=${quote}/static/js/${assetFile}?v=\${encodeURIComponent(getStaticScriptCacheKey("${assetFile}"))}${quote}`,
    `src=${quote}/static/js/${assetFile}?v=\${encodeURIComponent(getStaticScriptCacheKey('${assetFile}'))}${quote}`,
    `src=${quote}/static/js/${assetFile}?v=\${getStaticScriptCacheKey("${assetFile}")}${quote}`,
    `src=${quote}/static/js/${assetFile}?v=\${getStaticScriptCacheKey('${assetFile}')}${quote}`,
  ];
  return allowed.some((prefix) => rest.startsWith(prefix));
}

function lineNumberAt(content, offset) {
  let line = 1;
  for (let i = 0; i < offset; i++) {
    if (content.charCodeAt(i) === 10) line++;
  }
  return line;
}

function hasValidTailwindCssQuery(query) {
  return (
    query === "?v=${encodeURIComponent(TAILWIND_CSS_HASH)}" ||
    query === "?v=${TAILWIND_CSS_HASH}"
  );
}

export function auditStaticScriptsFromMap({
  templateFiles,
  handlerFiles,
  registryContent,
  syncContent,
}) {
  const violations = [];
  const usedFiles = new Set();

  function checkFile(file, content) {
    const lines = content.split("\n");
    const flaggedScriptLines = new Set();

    function flagScriptLine(lineNum) {
      if (!flaggedScriptLines.has(lineNum)) {
        flaggedScriptLines.add(lineNum);
        violations.push(`  ${file}:${lineNum}: ${lines[lineNum - 1].trim()}`);
      }
    }

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];

      const srcMatches = [
        ...line.matchAll(/\bsrc[ \t]*=[ \t]*(?:(["'`])\/static\/js\/([^"'`?<>]*)|\/static\/js\/([^\s"'`?<>]*))/g),
      ];
      for (const match of srcMatches) {
        const quote = match[1];
        const assetFile = match[2];
        const rest = line.slice(match.index);
        if (!quote || !hasValidContentHashedScriptSrc(rest, quote, assetFile)) {
          flagScriptLine(i + 1);
          break;
        }
      }

      if (line.includes("/static/css/tailwind.css")) {
        const matches = [...line.matchAll(/href=(["'])\/static\/css\/tailwind\.css([^"']*)\1/g)];
        if (matches.length === 0) {
          violations.push(`  ${file}:${i + 1}: ${line.trim()}`);
        } else {
          for (const match of matches) {
            const query = match[2];
            if ((query.length > 0 || file === "pageShell.ts") && !hasValidTailwindCssQuery(query)) {
              violations.push(`  ${file}:${i + 1}: ${line.trim()}`);
              break;
            }
          }
        }
      }
    }

    for (const tagMatch of content.matchAll(/<script\b[^>]*>/gi)) {
      const tag = tagMatch[0];
      const staticJsIdx = tag.indexOf("/static/js/");
      if (staticJsIdx === -1) continue;
      const hasSameLineStaticJsSrc = /\bsrc[ \t]*=[ \t]*(?:["'`]\/static\/js\/|\/static\/js\/)/.test(tag);
      if (!hasSameLineStaticJsSrc) {
        flagScriptLine(lineNumberAt(content, tagMatch.index + staticJsIdx));
      }
    }

    for (const match of content.matchAll(/staticScript\(["']([a-z0-9-]+\.js)["']\)/g)) {
      usedFiles.add(match[1]);
    }
    for (const match of content.matchAll(/getStaticScriptCacheKey\(["']([a-z0-9-]+\.js)["']\)/g)) {
      usedFiles.add(match[1]);
    }
  }

  for (const [file, content] of Object.entries(templateFiles)) {
    checkFile(file, content);
  }
  for (const [file, content] of Object.entries(handlerFiles)) {
    checkFile(file, content);
  }

  const registryFiles = new Set(
    [...registryContent.matchAll(/"([a-z0-9-]+\.js)":\s*\{/g)].map((m) => m[1])
  );
  const syncFiles = new Set(
    [...syncContent.matchAll(/"([a-z0-9-]+\.js)",/g)].map((m) => m[1])
  );

  const registryIssues = [];
  for (const f of usedFiles) {
    if (!registryFiles.has(f)) {
      registryIssues.push(`  ${f} used via staticScript()/getStaticScriptCacheKey() but MISSING from registry.ts`);
    }
    if (!syncFiles.has(f)) {
      registryIssues.push(`  ${f} used via staticScript()/getStaticScriptCacheKey() but MISSING from sync-js-exports.mjs FILE_ORDER`);
    }
  }

  for (const f of registryFiles) {
    if (!syncFiles.has(f)) {
      registryIssues.push(`  ${f} in registry.ts but MISSING from sync-js-exports.mjs FILE_ORDER`);
    }
  }
  for (const f of syncFiles) {
    if (!registryFiles.has(f)) {
      registryIssues.push(`  ${f} in sync-js-exports.mjs FILE_ORDER but MISSING from registry.ts`);
    }
  }

  return {
    ok: violations.length === 0 && registryIssues.length === 0,
    violations,
    registryIssues,
  };
}

export function auditStaticScripts(options = {}) {
  const rootDir = options.rootDir ?? DEFAULT_ROOT;
  const templatesDir = join(rootDir, "templates");
  const handlersDir = join(rootDir, "handlers");

  const templateFiles = {};
  for (const file of readdirSync(templatesDir).filter((f) => f.endsWith(".ts")).sort()) {
    templateFiles[file] = readFileSync(join(templatesDir, file), "utf8");
  }

  const handlerFiles = {};
  for (const file of readdirSync(handlersDir).filter((f) => f.endsWith(".ts")).sort()) {
    handlerFiles[file] = readFileSync(join(handlersDir, file), "utf8");
  }

  const registryContent = readFileSync(join(rootDir, "static", "js", "registry.ts"), "utf8");
  const syncContent = readFileSync(join(rootDir, "scripts", "sync-js-exports.mjs"), "utf8");

  return auditStaticScriptsFromMap({
    templateFiles,
    handlerFiles,
    registryContent,
    syncContent,
  });
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const result = auditStaticScripts();
  if (result.violations.length > 0) {
    console.error(`staticScript audit: ${result.violations.length} violation(s) found\n`);
    for (const v of result.violations) {
      console.error(v);
    }
    console.error(
      '\nFix: use staticScript("file.js") (or getStaticScriptCacheKey("file.js") for non-deferred shell scripts) and TAILWIND_CSS_HASH for tailwind.css.'
    );
    process.exit(1);
  }

  console.log("staticScript audit: all script tags and shell CSS use content-hash cache keys. OK.");

  if (result.registryIssues.length > 0) {
    console.error(`\nRegistry completeness audit: ${result.registryIssues.length} issue(s) found`);
    for (const issue of result.registryIssues) console.error(issue);
    process.exit(1);
  }

  console.log("Registry completeness audit: all staticScript() refs present in registry and sync. OK.");
  process.exit(0);
}
