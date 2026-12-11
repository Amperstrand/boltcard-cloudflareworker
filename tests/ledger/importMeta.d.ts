// `import.meta.glob` is statically replaced by the Vite module runner that
// vitest-pool-workers uses; only `vite/client` declares it and that typeset
// is not part of this tsconfig.
interface ImportMeta {
  glob<T = unknown>(pattern: string, options?: { eager?: boolean }): Record<string, T>;
}
