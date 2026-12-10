# STATUS — boltcard campaign (append-only log; the repo mirror docs/engineering-campaign/STATUS.md is the published view)

2026-12-10T18:06:30Z START · known-good commit: f6c4cbe (origin/main) · phase: hour 0-2 ground truth.
2026-12-10T22:32:17Z WAKE after 4h21m lease gap · known-good f6c4cbe · baseline vitest tiers green (unit 2296 / DO 250 / integration 91 / vectors OK), lint red on BUILD_REVISION stamp only, Playwright baseline not yet measured · next: Playwright baseline vs 8891, integration branch, lane dispatch.
2026-12-10T22:40:26Z LANES A1+C1 launched (opencode units bcw-A1, bcw-C1; 2 concurrent lanes max because only ~2.5 GB RAM is free on the host: 20 owner opencode processes hold 13 GB). Playwright baseline: 129 pass / 0 fail / 15 skip, 145 s.
