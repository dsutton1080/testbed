# @testbed/playwright

Install and pin your own `@playwright/test` dev dependency, then run:

```sh
/home/dsutton/testbed/presets/playwright/install.sh /absolute/path/to/project
```

The installer preserves existing `.npmrc` settings, sets `install-links=true`, and runs `npm i -D @testbed/playwright@file:/home/dsutton/testbed/presets/playwright`. npm must copy this local package into the consumer's `node_modules` so the Playwright peer resolves from that project. A symlinked `file:` install can load a second Playwright instance; imports detect this and explain how to reinstall. Run Playwright from the project root. Keep `install-links=true` for subsequent `npm install` / `npm ci` commands (including CI).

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

Run all package tests: `npm ci && npm test`. The external-consumer regressions install fresh ESM and CommonJS projects, run real Chromium/axe tests on an available loopback port in 21000–21999, verify fixture values and explicit visual overrides, and close their servers. Chromium must already be installed.
