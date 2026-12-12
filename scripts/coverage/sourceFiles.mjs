import { createRequire } from "node:module";
import path from "node:path";
import { COVERAGE_EXCLUDE, COVERAGE_INCLUDE } from "./config.mjs";

/**
 * The same glob libraries Vitest 4 uses to decide which files belong in the
 * coverage report (see `getUntestedFilesByRoot` in vitest's base coverage
 * provider). They are resolved through vitest's own dependency chain so that
 * this listing cannot drift from the runner's and no dependency is added.
 * @param {string} rootDir
 * @returns {{ pm: { isMatch(path: string, patterns: string[], options?: object): boolean }, glob: (patterns: string[], options?: object) => Promise<string[]> } }}
 */
export function loadVitestGlobModules(rootDir) {
  const repoReq = createRequire(path.join(rootDir, "package.json"));
  const vitestPkgPath = repoReq.resolve("vitest/package.json");
  const vitestReq = createRequire(vitestPkgPath);
  return {
    pm: vitestReq("picomatch"),
    glob: vitestReq("tinyglobby").glob,
  };
}

function slash(value) {
  return value.split(path.sep).join("/");
}

/**
 * Source files on disk that `COVERAGE_INCLUDE` matches and `COVERAGE_EXCLUDE`
 * does not, as repo-relative POSIX paths. This is the set a full-tier report
 * must contain.
 * @param {string} rootDir
 * @returns {Promise<string[]>}
 */
export async function listIncludedSourceFiles(rootDir) {
  const { pm, glob } = loadVitestGlobModules(rootDir);
  /** @type {string[]} */
  let includedFiles = await glob(COVERAGE_INCLUDE, {
    cwd: rootDir,
    ignore: [...COVERAGE_EXCLUDE],
    absolute: true,
    dot: true,
    onlyFiles: true,
  });
  includedFiles = includedFiles.filter((file) =>
    pm.isMatch(slash(file), COVERAGE_INCLUDE, {
      contains: true,
      dot: true,
      ignore: COVERAGE_EXCLUDE,
    })
  );
  return includedFiles
    .map((file) => slash(path.relative(rootDir, file)))
    .sort();
}
