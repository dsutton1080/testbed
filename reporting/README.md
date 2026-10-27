# Testbed reporting

Node 22 ESM, no build step. Install using `npm ci` in this directory.

- `node src/cli.mjs run /absolute/reports/runs/slug/20261027-120000-abcd`
- `node src/cli.mjs dashboard /absolute/reports`
- `npm test`

Import `buildRunSummary(runDir)` and `buildDashboard(reportsDir)` from `src/index.mjs`. The first returns the aggregated run metadata and writes `run.json`/`summary.html`; the second returns `{ file, warnings }` (the dashboard path and an array of warnings, e.g. skipped symlinks; the CLI prints them to stderr). Existing run identity metadata is preserved; suite result files are authoritative. A run with no suites is failed, never a false success. Invalid JSON is reported as an error rather than silently hidden.

Allure 3 is a local dependency: when nonempty suite `allure-results/` directories exist, they are passed to its CLI together to build `allure-report/`. Generation failures appear as a warning in the summary without blocking aggregation. HTML summary/dashboard have inline CSS only and work in both themes, including host-injected CSS variables. Linked Playwright/Allure reports retain their own assets.

The dashboard retains the newest 20 completed runs per slug, ordered by `run.json.startedAt` rather than directory IDs or mtime. Only completed (non-null `finishedAt`), contract-shaped run directories (`yyyymmdd-HHMMSS-xxxx`) are eligible for deletion. Incomplete runs are always preserved, including those younger than 24 hours; unrelated directories are preserved. Pruning renames the run into `<reportsDir>/.trash-<random>/` (same filesystem), re-verifies with `lstat` + `realpath` that what moved is a real directory inside the reports dir, and only then deletes it; leftover `.trash-*` directories are removed on the next dashboard build and never listed. Directory components are checked with `lstat` and canonical `realpath` containment before deletion; a symlinked `runs` root is refused, while symlinked slug or run entries are skipped with a warning (they never abort the dashboard).

Both functions accept an optional second argument `{ protect: [runDir, ...] }`. The dashboard never deletes protected runs, even outside the newest 20. If `run.json` exists, its `finishedAt` is authoritative: `finishedAt: null` (or absent) means `status: "running"`, shown distinctly in the summary and dashboard, never pruned. The runner must write `finishedAt` when the run ends; `finishedAt` is only inferred from suite results when no `run.json` existed (protected runs without one stay running). Pass active run paths when rebuilding reports while other runs overlap.

Output files per run: `summary.html` is standalone (page padding, background, 1100px max width) for browsing; its relative links work when opened from the run directory. `summary.embed.html` has identical content but no outer horizontal padding, a transparent background and fluid width, for inline rendering (T3 `html_render` takes an HTML string, so pass the contents of `summary.embed.html`). Relative links are dead when rendered inline, so both files end with an "Artifacts" section listing absolute filesystem paths as copyable `<code>` text: the run directory, `stdout.log` of each non-passing suite, each `playwright-report/index.html`, and the Allure report.
