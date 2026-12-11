/**
 * Run-time knobs for the ledger model tests.
 *
 * The workers pool does not forward host environment variables, so
 * `tests/ledger/run-ledger-model.sh` writes the overrides it read from the
 * environment (LEDGER_SEED, LEDGER_STRICT, LEDGER_NUM_RUNS, LEDGER_STRESS)
 * into an untracked `ledgerEnv.local.ts` next to this file;
 * `import.meta.glob` picks it up when present and yields nothing otherwise.
 *
 *   LEDGER_SEED=123456     re-run a recorded fast-check seed
 *   LEDGER_STRICT=1        finding reproductions assert the DOCUMENTED
 *                          behaviour (they fail while the finding is open)
 *   LEDGER_NUM_RUNS=200    number of fast-check runs per property
 *   LEDGER_STRESS=1        include the opt-in 1000-operation stress batch
 */
export interface LedgerEnv {
  /** fast-check seed; null = one fresh random seed per run (in every suite title and failure message). */
  seed: number | null;
  strict: boolean;
  numRuns: number | null;
  stress: boolean;
}

const DEFAULTS: LedgerEnv = { seed: null, strict: false, numRuns: null, stress: false };

const local = import.meta.glob("./ledgerEnv.local.ts", { eager: true }) as Record<
  string,
  { LEDGER_ENV?: Partial<LedgerEnv> }
>;

export const LEDGER_ENV: LedgerEnv = {
  ...DEFAULTS,
  ...(local["./ledgerEnv.local.ts"]?.LEDGER_ENV ?? {}),
};
