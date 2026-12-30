// Enforceable architecture rules (dependency-cruiser). Run: npm run lint:arch
//
// Rules are introduced progressively (campaign P2, 2026-12-15/16): every rule
// below passes on the current trunk, so any new violation is a regression a
// pull request introduces. The baseline measurement these rules were written
// against: docs/engineering-campaign/evidence/modernization/ARCHITECTURE-BASELINE.md
module.exports = {
  forbidden: [
    {
      // Layering: the browser-code directory may not import Worker-internal
      // modules (the served scripts are standalone; a leak would bundle
      // Worker code into a page).
      // Every file under static/js is cruised as an entry (the page scripts
      // are loaded by the page directly, so nothing imports them): the
      // no-orphans rule leaves entries alone, hence its pathNot list.
      name: "browser-not-import-worker",
      comment: "static/js is served to browsers and must not reach Worker internals (handlers, durableObjects, card, middleware)",
      severity: "error",
      from: { path: "^static/js/" },
      to: { path: "^(handlers|durableObjects|card|middleware|routes)/" },
    },
    {
      // Layering: the Durable Object layer is below the HTTP layer and must
      // not reach back up into it.
      name: "do-not-import-http-layer",
      comment: "Durable Objects and the card domain stay independent of the HTTP layer",
      severity: "error",
      from: { path: "^(durableObjects|card)/" },
      to: { path: "^(routes|handlers|middleware|templates)/" },
    },
    {
      // The utils layer is the bottom of the graph. The `replayProtection.ts`
      // barrel re-exports the card domain, so importing it is importing that
      // domain: it is counted here. The four modules that do it today predate
      // the rule and are exempt by name; a fifth is a violation.
      name: "utils-not-import-upward",
      comment: "utils/ is a leaf layer: no imports of routes, handlers, middleware, templates, card, durableObjects or the replayProtection.ts barrel",
      severity: "error",
      from: { path: "^utils/", pathNot: "^utils/(cardAuth|cardMatching|history|validateCardTap)\\.ts$" },
      to: { path: "^(routes|handlers|middleware|templates|card|durableObjects|replayProtection\\.ts)" },
    },
    {
      // Templates render handler-provided data; they never talk to storage.
      name: "templates-not-import-card-domain",
      comment: "templates render what handlers give them; they do not talk to card storage",
      severity: "error",
      from: { path: "^templates/" },
      to: { path: "^(card|durableObjects)/" },
    },
    {
      name: "no-circular",
      comment: "circular dependencies (baseline had none; keep it that way)",
      severity: "error",
      from: {},
      to: { circular: true },
    },
    {
      name: "no-orphans",
      comment: "orphaned modules (nothing imports them; they are not entries). Declaration and type-only modules are exempt: dependency-cruiser 18 resolves ambient .d.ts and import-type-only files as orphanable, but the compiler consumes them, not a runtime import (the bump of #249). Same class as the entry roots above.",
      severity: "error",
      from: { orphan: true, pathNot: ["^(index|tools|tests|scripts|static/js)", "\\.d\\.ts$", "^types/"] },
      to: {},
    },
  ],
  options: {
    doNotFollow: { path: "node_modules" },
    tsPreCompilationDeps: true,
    combinedDependencies: true,
    tsConfig: { fileName: "tsconfig.build.json" },
    enhancedResolveOptions: {
      exportsFields: ["exports"],
      conditionNames: ["workerd", "worker", "browser", "import", "default"],
      extensions: [".ts", ".js", ".json"],
    },
  },
};
