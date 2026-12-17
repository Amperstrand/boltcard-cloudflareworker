// Baseline cruise configuration: measures orphans and cycles without failing
// (the enforceable rule set lives in .dependency-cruiser.cjs).
module.exports = {
  forbidden: [
    {
      name: "orphan",
      comment: "Modules nothing reaches and that are not entries",
      severity: "error",
      from: { orphan: true, pathNot: ["^(index|tools|tests|scripts)"] },
      to: {},
    },
    {
      name: "circular",
      comment: "Circular dependencies",
      severity: "error",
      from: {},
      to: { circular: true },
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
