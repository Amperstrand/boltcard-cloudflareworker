// Ambient typing for the vitest-provided `import.meta.env`. The repo carries no
// @types/node and vite's own client types are not hoisted under pnpm, so the
// producer switch below is declared here instead of importing "vite/client".
interface ImportMetaEnv {
  /** "1" = tests/conformance/tools/workerProducer.test.ts prints the Worker-side outputs as JSON. */
  readonly BCW_EMIT?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}
