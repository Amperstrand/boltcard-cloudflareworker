#!/usr/bin/env node
import { readdirSync, readFileSync } from "fs";
import { join, resolve } from "path";
import { fileURLToPath } from "url";

const DEFAULT_ROOT = join(import.meta.dirname, "..");

/**
 * Every place whose TypeScript can produce a page or a script's address. The lint and its test
 * (tests/staticScriptAddressing.test.ts) read this one list (issue #196). `stylesheet` says whether
 * the stylesheet's address is checked there too: routes/ is left out of that check because one
 * route names the stylesheet's path as its route.
 */
export const PRODUCER_SOURCES = Object.freeze([
  { dir: "templates", stylesheet: true },
  { dir: "handlers", stylesheet: true },
  { dir: "routes", stylesheet: false },
  { dir: "middleware", stylesheet: true },
  { dir: "utils", stylesheet: true },
  { dir: "card", stylesheet: true },
  { dir: "durableObjects", stylesheet: true },
  { rootFiles: true, stylesheet: true },
]);

/** Directories with TypeScript that produce no page and no script's address, and why. */
export const NON_PRODUCER_DIRS = Object.freeze({
  static: "generated script text, the service worker and the asset tables, which name addresses by design",
  tools: "bench and reader tools, served by nothing",
  types: "type declarations",
  tests: "tests spell addresses on purpose",
  scripts: "build and pipeline scripts",
});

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

/**
 * The audit over sources already read: `{ file, content, checksStylesheet }` each. `file` names the
 * source in every violation.
 */
export function auditStaticScriptsFromSources(sources, registryContent, syncContent) {
  const violations = [];
  const usedFiles = new Set();

  function checkFile(file, content, checksStylesheet) {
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

      if (/\bsrc[ \t]*=[ \t]*(?:(["'`])\/static\/js\/|\/static\/js\/)/.test(line)) {
        flagScriptLine(i + 1);
      }

      if (checksStylesheet && line.includes("/static/css/tailwind.css")) {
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

    for (const match of content.matchAll(/(?:staticScript|staticJsUrl|getStaticScriptCacheKey)\(["']([a-z0-9-]+\.js)["']/g)) {
      usedFiles.add(match[1]);
    }
  }

  for (const { file, content, checksStylesheet } of sources) {
    checkFile(file, content, checksStylesheet);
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
      registryIssues.push(`  ${f} used via staticScript()/staticJsUrl() but MISSING from registry.ts`);
    }
    if (!syncFiles.has(f)) {
      registryIssues.push(`  ${f} used via staticScript()/staticJsUrl() but MISSING from sync-js-exports.mjs FILE_ORDER`);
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

/** The audit over named file maps: templates and handlers with the stylesheet check, routes without it, and any other source with it. */
export function auditStaticScriptsFromMap({
  templateFiles,
  handlerFiles,
  routeFiles = {},
  otherFiles = {},
  registryContent,
  syncContent,
}) {
  const sources = [];
  const add = (files, checksStylesheet) => {
    for (const [file, content] of Object.entries(files)) sources.push({ file, content, checksStylesheet });
  };
  add(templateFiles, true);
  add(handlerFiles, true);
  add(routeFiles, false);
  add(otherFiles, true);
  return auditStaticScriptsFromSources(sources, registryContent, syncContent);
}

function readSource(rootDir, source) {
  if (source.rootFiles) {
    return readdirSync(rootDir)
      .filter((file) => file.endsWith(".ts") && !file.endsWith(".d.ts") && !file.endsWith(".config.ts"))
      .sort()
      .map((file) => ({ file, content: readFileSync(join(rootDir, file), "utf8"), checksStylesheet: source.stylesheet }));
  }
  const dir = join(rootDir, source.dir);
  return readdirSync(dir)
    .filter((file) => file.endsWith(".ts"))
    .sort()
    .map((file) => ({
      file: `${source.dir}/${file}`,
      content: readFileSync(join(dir, file), "utf8"),
      checksStylesheet: source.stylesheet,
    }));
}

export function auditStaticScripts(options = {}) {
  const rootDir = options.rootDir ?? DEFAULT_ROOT;
  const sources = PRODUCER_SOURCES.flatMap((source) => readSource(rootDir, source));

  const registryContent = readFileSync(join(rootDir, "static", "js", "registry.ts"), "utf8");
  const syncContent = readFileSync(join(rootDir, "scripts", "sync-js-exports.mjs"), "utf8");

  return auditStaticScriptsFromSources(sources, registryContent, syncContent);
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
      '\nFix: a page script\'s address comes from staticScript("file.js"), staticScript("file.js", { defer: false }) or staticJsUrl("file.js") in utils/rawTemplate.ts; tailwind.css takes TAILWIND_CSS_HASH.'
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
