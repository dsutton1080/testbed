# Onboarding a project

Testbed is installed at `~/testbed`; `tb` is available through `~/.local/bin`.
Each checkout gets its own environment, database volumes, allocated ports and URL.
Start from the checkout you intend to test, preferably a dedicated worktree.

## 1. Describe the project

```sh
cd /path/to/project
tb init
tb doctor --json
```

`init` writes a starter `testbed.yaml` without overwriting an existing one. Review
the commands, working directories, port arguments and dependencies before running
it. The full schema is in [SPEC.md](../SPEC.md).

For a host-run Node app with a database:

```yaml
version: 1
name: my-app
services:
  postgres: { version: "16", db: app, user: app, password: test-only }
apps:
  web:
    setup: npm ci
    run: npm run dev -- --port {port}
    health: /
    primary: true
    env:
      DATABASE_URL: "{services.postgres.url}"
tests:
  unit: { run: npm test }
  e2e: { run: npx playwright test, needs: up }
```

Adapt the port flag to the framework: Next.js uses `-p {port}`, Vite supports
`--port {port}`, and a custom server may read `PORT` from `apps.web.env` instead.
Add database migration/seed commands to `setup` if the app needs them. `setup`
runs on environment startup, so seeds must tolerate an existing test database.
Use disposable test credentials and data.

`services` can include postgres, redis, mongo, mailpit, wiremock, minio and k6.
See [modules](../modules) for parameters and outputs. Host apps use module `url`;
containers on the Compose network use `internalUrl`. Mongo applications using
transactions (including Prisma) need `mongo: { db: app, replicaSet: rs0 }`.

## 2. Reuse Compose when the project already has it

```yaml
version: 1
name: my-app
compose:
  files: [docker-compose.yml, docker-compose.testbed.yml]
  expose:
    backend: { port: 8000, health: /health/ }
    frontend: 3000
  primary: frontend
  env:
    NEXT_PUBLIC_API_URL: "{apps.backend.url}"
  serviceEnv:
    backend:
      DEBUG: "1"
tests:
  e2e: { cwd: frontend, run: npx playwright test, needs: up }
```

Only list files that exist. A test-specific override is useful for trusted hosts,
CORS, CSRF, development settings and test commands. `compose.env` supplies `${VAR}`
interpolation in Compose files; it does not automatically enter containers.
`compose.serviceEnv` sets the named container's environment directly. Frontend
variables compiled into a build must reach that build through its own build args.

Testbed replaces fixed container names and published ports with isolated names
and loopback ports, scopes volumes/networks and removes production proxy labels.
External volumes/networks and `network_mode` are refused; use a test Compose file
without them. It waits for all ordinary services to run and for configured Docker
healthchecks. Exposed APIs should specify a real health path; `health: false`
disables the extra HTTP check.

## 3. Add the shared browser preset

In the package that owns the Playwright tests:

```sh
npm install --save-dev @playwright/test
~/testbed/presets/playwright/install.sh "$PWD"
npx playwright install chromium
```

```ts
// playwright.config.ts
import { defineTestbedConfig } from '@testbed/playwright';
export default defineTestbedConfig({ testDir: './tests/e2e' });
```

```ts
// tests/e2e/home.spec.ts
import { test, expect } from '@testbed/playwright';
test('home is accessible', async ({ page, axe }) => {
  await page.goto('/');
  await expect(page.locator('body')).toBeVisible();
  await axe.check(page);
});
```

The preset supplies URL configuration, traces, failure screenshots/videos, JUnit,
Allure, accessibility and email helpers. Visual tests use `*.visual.spec.ts`;
review any baseline updates. See the [preset guide](../presets/playwright/README.md)
for workspaces, additional browsers and overrides.

Commit `vendor/testbed-playwright`, `.npmrc`, package files, the manifest, config
and tests. The preset is a relative `file:` dependency and requires
`install-links=true`. Docker dependency stages must copy `.npmrc` and `vendor/`
before `npm ci`; otherwise a deployment build fails even when local tests pass.
Do not use an absolute dependency path into `~/testbed`.

Re-run the installer to update the vendored preset. `tb doctor -C <packageDir>`
checks for drift where that package's `vendor/testbed-playwright` exists.

## 4. Run and inspect

```sh
tb up --json
tb test --json
tb report
tb down
```

Read the routed `url` and `directUrl` from `up` output; do not hardcode a port.
In T3, open that URL with its preview tools. `tb test` starts the environment only
when a suite has `needs: up`; it leaves it running for inspection. Always finish
with `tb down`, including after a failed run. For unattended runs use
`tb test --json --down`: it stops the environment only if that run started it. Ordinary down preserves named
database volumes; `down --volumes` deliberately discards this environment's data.

For failures, inspect `tb logs <app>` and the suite's `stdout.log` in the returned
run directory. `summary.embed.html` can be previewed and rendered inline in T3.
`tb exec -- <command>` injects the current environment's variables. URL variables
are present only while the environment is running.

Choose deliberately whether browser tests exercise the live backend or run a
frontend-only fixture. A live suite needs seeded/authenticated users. A suite that
owns its Playwright `webServer` must not accidentally reuse `TB_BASE_URL` from
another suite's running environment; unset it for that suite when its config uses
the variable to choose between managed and standalone servers.

At most four environments run concurrently. Use `tb ls --json` to inspect them;
do not stop another thread's environment to free capacity. `tb gc` is for saved
environments whose worktrees have been deleted. Shared router/Dagger containers
remain running after project cleanup.

## Pilot projects on this machine

Both pilots are committed locally on `testbed/onboarding`, in separate worktrees;
they have not been merged or pushed as part of this rollout.

| Project | Checkout | Approach |
| --- | --- | --- |
| portfolio | `~/code/.worktrees/portfolio-testbed` | Host Next.js app, Mongo replica set, shared Playwright preset; Dockerfile copies the vendored preset before installing dependencies |
| uplift | `~/code/.worktrees/uplift-testbed` | Existing Compose stack plus a test override; backend, lint, typecheck and frontend-only browser suites |

Uplift's browser suite matches its static CI job and intentionally uses its own
Playwright server. It does not prove authenticated live-backend flows; those need
a separate suite with a seeded account. Portfolio's production Dockerfile change
is part of its onboarding branch and should be included when merging it.

The [hello-app](../examples/hello-app/testbed.yaml) is a smaller working example
with Mailpit. For containerized checks and local GitHub Actions, see
[CI parity](ci-parity.md); those adapters have narrower capabilities than `tb test`.
For preview, agent skills and the nightly schedule, see [T3 integration](t3.md).
