# Engineering campaign — 2026-12

Documents for the autonomous engineering campaign that took the repository from `main@f6c4cbe`
toward a simulator-verified, hardware-test-ready state. Start with `STATUS.md` for where things
stand and `BASELINE.md` for the measured starting point.

| Document | What it holds |
|---|---|
| `STATUS.md` | Append-only status log with the known-good commit at each checkpoint |
| `BASELINE.md` | Measured test results, toolchain, debt and gaps at the starting commit |
| `CAMPAIGN-PLAN.md` | Charter, window, boundaries, lanes, ownership, how work flows |
| `TASKS.md` · `tasks.json` | Backlog with status and acceptance criteria (human and machine readable) |
| `DECISIONS.md` | Engineering decisions with rationale |
| `ARCHITECTURE.md` | Architecture map derived from the code: request lifecycles, Durable Object, state ownership, route/auth table, toolchain, CI |
| `TEST-MATRIX.md` | Test inventory by tier and oracle type, feature and route coverage, skips, gaps |
| `ISSUE-STATUS.md` | Disposition of every open issue and pull request |
| `SECURITY-FINDINGS.md` | Campaign security log: findings, severity, root cause, fix, review |
| `DEPENDENCY-REVIEW.md` | Dependency and supply-chain decisions |
| `PERFORMANCE.md` | Measured timings before and after optimizations |
| `SIMULATOR-FIDELITY.md` | What each simulator level implements, what it does not, and how that is proven |
| `HARDWARE-READINESS.md` | Inventory, test tiers H0–H3, lab procedure |
| `FINAL-REPORT.md` | Executive summary, evidence index, readiness assessments, owner decisions |
| `evidence/<lane>/` | Curated lane evidence (matrices, audits, benchmarks) |

Rules that bind anyone working here are in `../AGENTS.md`; the campaign-specific safety boundaries
are in `CAMPAIGN-PLAN.md`. The most important one: **a push to `main` deploys to production.**
