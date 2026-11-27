---
name: testbed
description: Run, test, and visually verify any project on this machine that has a testbed.yaml (or onboard one that doesn't). Use when asked to run tests, start the app, check a UI change, reproduce a CI failure, or add e2e/visual/accessibility tests. Gives each worktree its own isolated env (ports, DBs, hostname).
---

# Testbed

`tb` (in `~/.local/bin`, source `~/testbed`) gives every project+worktree an isolated
environment: its own Compose project, ports (21000–21999), and URL
`http://<slug>.localhost:8700`. Contract and details: `~/testbed/SPEC.md`.

## Is this project onboarded?

Look for `testbed.yaml` at the repo root. If missing and the user wants testbed, run
`tb init`, review/edit the generated manifest (services, apps or compose, test suites),
then `tb up` to prove it. Examples: `~/testbed/examples/hello-app/testbed.yaml`,
`~/testbed/docs/onboarding.md`.

## Core loop (always pass --json when you parse output)

```bash
tb up --json            # idempotent; returns apps[].url / directUrl, services
tb test --json          # all suites; or: tb test unit e2e
tb status --json
tb logs <app>           # when health checks or tests fail
tb down                 # when you're finished, unless the user wants it left running
```

- Unattended/batch runs: `tb test --json --down` stops the env afterwards only if this
  run started it (JSON: `startedEnv`, `upId`, `stoppedEnv`), under the same lock, so it
  never stops an env another session is using. If you must stop one later, use
  `tb down --up-id <upId>`. Don't use `createdAt` to tell who started an env: it
  survives restarts.

- Fresh worktree? `tb test` installs a suite dir's locked Node deps itself when
  `node_modules` is missing (suite `install:` or `npm ci`/pnpm/yarn); `--install` forces it.
- Never hardcode ports or `localhost:3000`; read URLs from `tb up --json` / `tb url --json`.
- `tb exec -- <cmd>` runs anything with the env's variables injected (DB URLs etc.).
- Each worktree is a separate env; it's safe to run in parallel with other threads.
- At most 4 envs run at once (shared homelab RAM). If `tb up` refuses, run `tb ls`, and
  `tb gc` to clear stale ones; don't `tb down` an env another live thread owns without asking.
- Never stop or modify Docker containers that lack the `dev.testbed.managed=true` label.

## Verifying UI in T3

1. `tb up --json` → take the primary app's `url` (fall back to `directUrl` if the
   `.localhost` host doesn't load).
2. Open it with the T3 preview tools (`preview_open` with that URL, then
   `preview_snapshot`, `preview_click`, `preview_type`, …). Check both light and dark
   with `preview_set_appearance` when the change is visual. Use
   `preview_recording_start/stop` to capture a flow for the user.
3. Save a screenshot (`preview_snapshot` with `save: true`) and embed it in your reply when
   it helps the user see the result.
4. For regressions that should stay fixed, add a Playwright test (below) instead of only
   checking by hand.

## Reporting results

`tb test` writes `~/testbed/reports/runs/<slug>/<runId>/` with `run.json` and a
self-contained `summary.html` (plus `summary.embed.html` for inline use). In T3, publish `summary.embed.html` inline with `html_render`
(read the file, pass it as `html`) instead of pasting long logs. The cross-project
dashboard is `~/testbed/reports/index.html` (`tb report`).
When a suite fails, read `<suite>/stdout.log` and Playwright traces
(`npx playwright show-trace <trace.zip>`) before guessing.

## Writing UI tests

Use the shared preset so every project gets traces, axe, visual snapshots and reports:

```ts
// playwright.config.ts
import { defineTestbedConfig } from '@testbed/playwright';
export default defineTestbedConfig({ testDir: 'tests/e2e' });

// tests/e2e/home.spec.ts
import { test, expect } from '@testbed/playwright';
test('home is accessible', async ({ page, axe }) => {
  await page.goto('/');
  await axe.check(page);
});
```

Install with `~/testbed/presets/playwright/install.sh <projectDir>` (needs `@playwright/test`
already in the project). It vendors the preset into `vendor/testbed-playwright/` and sets
`install-links=true` in the project's `.npmrc`; commit both. Any Dockerfile/CI that runs
`npm ci` must copy `vendor/` and `.npmrc` before it. Re-run install.sh to update; `tb doctor`
reports drift.
Visual tests: name files `*.visual.spec.ts`; update baselines only when the change is
intentional (`tb exec -- npx playwright test --project=visual --update-snapshots`) and say so.
Email flows: add the `mailpit` service and use the `mailpit` fixture.

## CI parity

- `tb ci` runs the repo's GitHub Actions locally via `act` (reproduce CI failures).
- `tb dagger test` runs suites in clean containers (catches "works on my machine").
See `~/testbed/docs/ci-parity.md`.
