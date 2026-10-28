# @testbed/playwright

Install and pin your own `@playwright/test` dev dependency, then run:

```sh
/home/dsutton/testbed/presets/playwright/install.sh /absolute/path/to/project
```

The installer **vendors** the preset: it copies `package.json`, `index.*` and `README.md` (no `node_modules`, tests or lockfile) into `<projectDir>/vendor/testbed-playwright/`, writes `.testbed-source` there (testbed commit and commit date) and a "generated, do not edit" note at the top of the vendored README, then runs `npm i -D @testbed/playwright@file:./vendor/testbed-playwright`. The dependency is a path relative to the package, so `package.json` and `package-lock.json` contain no machine-specific absolute paths and `npm ci` works in Docker, GitHub Actions, act and Dagger. Commit the `vendor/testbed-playwright` directory (make sure `.gitignore` does not exclude `vendor/`). The preset's own runtime deps (`@axe-core/playwright`, `allure-playwright`) resolve from the npm registry.

`install.sh` also keeps `install-links=true` in the project's `.npmrc` (preserving other lines; never `~/.npmrc`). It is still required: it makes npm copy the vendored directory into `node_modules` instead of symlinking it, so the preset resolves the project's single `@playwright/test`. A symlinked install can load a second Playwright instance; imports detect this and explain how to reinstall. Keep the line for `npm install` / `npm ci` (including CI).

Update path: re-run `install.sh <projectDir>`. It is idempotent and replaces the vendored directory wholesale. To see whether a project is stale without changing it: `/home/dsutton/testbed/presets/playwright/check-drift.sh <projectDir>` (exit 0 = identical, 1 = drift, 2 = not vendored). `tb doctor` should call it.

Node 22+; ESM and CommonJS exports include types, with no build step. CommonJS projects can use `require('@testbed/playwright')` or a `playwright.config.ts` with TypeScript imports, including Next.js projects without `"type": "module"`.

```js
// playwright.config.mjs
import { defineTestbedConfig } from '@testbed/playwright';
export default defineTestbedConfig({ testDir: './e2e' });
```

```js
import { test, expect } from '@testbed/playwright';
test('accessible', async ({ page, axe }) => {
  await page.goto('/');
  await axe.check(page, { disableRules: [] });
});
test('confirmation email', async ({ mailpit }) => {
  const message = await mailpit.waitForMessageTo('user@example.test', { timeout: 10000 });
  expect(message.Subject).toContain('Welcome');
});
```

`axe.check` attaches the complete JSON report and fails for serious/critical violations. Other impacts remain visible in the report. The Mailpit fixture is lazy and requires `TB_SERVICE_MAILPIT_URL` only when used. It returns the full message detail (including Text/HTML), or `null` for a latest-message lookup with no match. HTTP errors fail immediately; waiting for an absent message has a bounded timeout.

`TB_BASE_URL` defaults to `http://127.0.0.1:3000`. Artifacts, HTML, and JUnit go under `TB_RESULTS_DIR` (default `test-results`); Allure reporter is enabled only with `TB_ALLURE_RESULTS_DIR`. Trace/video are retained on failure; screenshots on failure. Run `npx playwright install chromium` first.

Chromium is always enabled. `TB_BROWSERS=firefox,webkit` adds those browsers (install them separately). `visual` runs only `*.visual.spec.*` with Chromium, fixed 1280×720 viewport, light theme, reduced motion, disabled screenshot animations, and a 1% maximum differing pixel ratio. Regular projects exclude visual tests. Consumer-level `use` settings override browser device defaults for regular projects. Visual keeps its fixed device settings; override it explicitly with `projects: [{ name: "visual", use: { viewport: { width: 800, height: 900 } } }]`.

Overrides recursively merge plain objects; arrays replace their defaults. The `projects` array is special: matching names merge recursively, new names append. `webServer` passes through normally; choose a port in 21000–21999 on the shared machine. Use `--project=chromium` or `--project=visual` to select a subset. Baselines are ordinary Playwright snapshots beside the tests; create with `--update-snapshots` and review before committing.

Run all package tests: `npm ci && npm test`. The external-consumer regressions vendor into fresh ESM, CommonJS and workspace projects (asserting no `/home/` or absolute paths in the lockfile and registry-resolved runtime deps), cover idempotent re-install and drift detection, copy a vendored project to a different absolute path and run `npm ci` there, and run run real Chromium/axe tests on an available loopback port in 21000–21999, verify fixture values and explicit visual overrides, and close their servers. Chromium must already be installed.

## Layouts, workspaces and reinstalling

- The duplicate-Playwright check does not depend on the working directory. It flags a problem only when the preset resolved a private `@playwright/test` inside its own directory, or when that copy differs from the package owning the running Playwright CLI. So these all work with a single correct install: `frontend/node_modules/.bin/playwright test -c frontend/playwright.config.ts` from the repo root, running from a subdirectory with `-c ..`, and `npx playwright test` from an npm workspace member with Playwright hoisted to the root.
- npm workspaces: `install.sh <memberDir>` vendors into `<memberDir>/vendor/testbed-playwright`, finds the workspace root (a parent `package.json` whose `workspaces` includes the member), writes `install-links=true` to the root `.npmrc` (npm ignores member `.npmrc` files for workspace installs) and installs with `-w <member>`; the member's dependency is `file:vendor/testbed-playwright`, relative to the member. It refuses to write `~/.npmrc`; existing `.npmrc` lines are preserved.
- The vendored copy is a snapshot. After changing anything in `presets/playwright`, re-run `/home/dsutton/testbed/presets/playwright/install.sh /absolute/path/to/project` (check with `check-drift.sh`).
- `install-links=true` applies to the whole project (or workspace root), so its other `file:` dependencies are also copied rather than symlinked. Re-run `npm install` after editing them, and expect those packages to no longer see live edits.
