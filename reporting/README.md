# Testbed reporting

Node 22 ESM, no build step. Install using `npm ci` in this directory.

- `node src/cli.mjs run /absolute/reports/runs/slug/20261027-120000-abcd`
- `node src/cli.mjs dashboard /absolute/reports`
- `npm test`

Import `buildRunSummary(runDir)` and `buildDashboard(reportsDir)` from `src/index.mjs`. The first returns the aggregated run metadata and writes `run.json`/`summary.html`; the second returns the dashboard filename. Existing run identity metadata is preserved; suite result files are authoritative. A run with no suites is failed, never a false success. Invalid JSON is reported as an error rather than silently hidden.

Allure 3 is a local dependency: when nonempty suite `allure-results/` directories exist, they are passed to its CLI together to build `allure-report/`. Generation failures appear as a warning in the summary without blocking aggregation. HTML summary/dashboard have inline CSS only and work in both themes, including host-injected CSS variables. Linked Playwright/Allure reports retain their own assets.

The dashboard retains the newest 20 completed runs per slug, ordered by `run.json.startedAt` rather than directory IDs or mtime. Only completed (`finishedAt` present), contract-shaped run directories (`yyyymmdd-HHMMSS-xxxx`) are eligible for deletion. Incomplete runs are always preserved, including those younger than 24 hours; unrelated directories are preserved. Directory components are checked with `lstat` and canonical `realpath` containment before deletion; symlinked `runs`, slug, or run directories are refused.

Both functions accept an optional second argument `{ protect: [runDir, ...] }`. The dashboard never deletes protected runs, even outside the newest 20. `buildRunSummary` can render a protected active run without adding `finishedAt`; call it again without protection when the run actually finishes. Pass active run paths when rebuilding reports while other runs overlap.
