/**
 * Minimal Node typings for tests/vpcsc. The repo has no @types/node (see
 * types/node-globals.d.ts); this adds only what these tests use that no other
 * test directory declares. The rest (existsSync, mkdirSync, mkdtempSync,
 * readFileSync, rmSync, writeFileSync, tmpdir, path.join) is declared by
 * tests/dev/env.d.ts.
 */

declare module "node:fs" {
  export function realpathSync(path: string): string;
  export function symlinkSync(target: string, path: string): void;
}
