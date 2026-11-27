# Testbed — shared local test environment (v1 spec)

This is the contract every component builds against. If you need to deviate, write the
deviation into this file in the same change and explain why.

## Goals

- Any project on this machine opts in by adding one `testbed.yaml` at its repo root.
- `tb` brings up an **isolated** environment per (project, worktree/branch): its own
  Compose project, its own host ports, its own hostname. Parallel T3 threads on different
  worktrees of the same repo must never collide.
- Shared, reusable pieces live here: service modules, a Playwright preset, reporting.
- Agents (Claude, Codex, T3) can drive everything non-interactively (`--json` output).

## Machine constraints (do not violate)

- Ports 80/443 belong to Coolify's proxy; many 7000–9999 ports are in use by homelab
  services. Never touch or stop existing containers that tb did not create.
- Testbed router listens on **127.0.0.1:8700**. Allocated host ports come from
  **21000–21999**.
- Everything tb creates in Docker carries label `dev.testbed.managed=true` and
  `dev.testbed.slug=<slug>`; Compose project names are prefixed `tb-`.
- Default limit of **4 concurrently running envs** (configurable), since RAM is shared
  with the homelab.
- No sudo. User-level installs only (`~/.local/bin`).

## Layout

```
bin/tb                       executable shim -> node cli/src/main.mjs
cli/                         Node 22 ESM, minimal deps (yaml). No build step.
  src/main.mjs               arg parsing + command dispatch
  src/...                    manifest, slug, ports, state, compose, router, runner modules
  test/                      node:test unit tests (`node --test`)
modules/<name>/module.yml    reusable service definitions (see "Modules")
router/                      Caddy-based router (host network, 127.0.0.1:8700)
presets/playwright/          npm package "@testbed/playwright"
reporting/                   result aggregation + HTML dashboard (Allure + own summary)
dagger/                      Dagger module for containerized CI-parity runs
skills/testbed/SKILL.md      agent instructions (installed to ~/.claude/skills/testbed)
examples/hello-app/          tiny self-test project exercising every feature
docs/                        human docs
reports/                     generated output (gitignored except index)
```

## Identity: slug, hostname, compose project

- `name` comes from the manifest.
- `branch` = `git rev-parse --abbrev-ref HEAD` in the project dir (detached → short sha).
- `slug` = `name` if branch is `main`/`master`, else `name--<branch>` with the branch
  lowercased, non-alphanumerics → `-`, trimmed, max 40 chars (append 6-char sha1 of the
  full worktree path if truncated or on collision with a different worktree path).
- Compose project: `tb-<slug>`. Hostname for app `<app>`: primary app →
  `<slug>.localhost`, others → `<app>.<slug>.localhost`. Full URL
  `http://<host>:8700`. Direct URL `http://127.0.0.1:<port>` is always also reported.

## State

`$XDG_STATE_HOME/testbed` (default `~/.local/state/testbed`; a relative `XDG_STATE_HOME` or
`XDG_CONFIG_HOME` is ignored, per the XDG spec). This directory is the **installation**:

- `envs/<slug>.json`: `{ slug, name, projectDir, branch, composeProject, ports:{key:port},
  apps:{name:{pid?, port, url, directUrl, logFile}}, services:{name:{port?, ...}},
  status, createdAt, updatedAt, upId?, lastError? }`. After a successful `down`, `ports` and
  `services` are `{}`, `upId` is removed and apps keep only `{kind, logFile}` (no port/url).
- `createdAt` survives an ordinary restart (`down` then `up`); only a recovering `up`
  resets it. It does not identify who started an env. `upId` does: every `up` that
  actually starts the env (not one that finds it already running) writes a fresh random
  `upId`. `tb test --json` returns it, and `tb down --up-id <id>` stops the env only if it
  still has that `upId`.
- `logs/<slug>/<app>.log`
- `ports.lock` — global lock held only while checking `maxEnvs`, allocating ports and
  persisting the reservation (never during builds, container starts or health checks).
- `locks/<slug>.lock` — per-environment lifecycle lock: `up`, `down` and `test` of one slug
  serialize (a `tb test` run holds it throughout); different slugs run in parallel. Locks
  are re-entrant within one process (`tb test` → `up`).
- A failed `up` that started nothing (e.g. refused by an ownership check) releases its
  reservation (`status: stopped`). An `up` that finds non-`stopped` state which is not
  running (e.g. from a dead session) prints a notice to stderr, cleans up, resets
  `createdAt` and returns `"recovered": true`.
- Installation identity: every Docker resource tb creates (containers, volumes, networks,
  router, helper containers) carries `dev.testbed.installation=<stateRoot>`. A resource is
  owned only if managed+slug+installation match; a missing installation label is accepted
  only by the default installation (resources from before the label existed). Non-default
  installations use Compose project `tb-<8-hex sha256(stateRoot)>-<slug>` (see Deviations)
  and never allocate ports reserved in the default installation's state (when readable).

User config (optional) `~/.config/testbed/config.yaml`:
`{ maxEnvs: 4, portRange: [21000, 21999], routerName: testbed-router, routerPort: 8700,
routerAdminPort: 2719, reportsDir: ~/testbed/reports }`. `routerName` must match
`testbed-router[-x]`; router ports must be 8700/2719 or inside 21000–21999 (the allocator
never hands them out). A non-default state root must use a non-default `routerName` AND
non-default `routerPort`/`routerAdminPort`; tb refuses otherwise, so a scratch installation
can never claim `testbed-router` on 8700/2719 while the real router is absent. The router carries `dev.testbed.installation=<stateRoot>` and tb
refuses to reload/remove a router belonging to another state root. Locks (`ports.lock`,
`locks/<slug>.lock`, `router.lock`, `act.lock`) are kernel `flock` locks released when the
holder dies.

## Manifest: `testbed.yaml`

```yaml
version: 1
name: uplift                     # required, [a-z0-9-]+

services:                        # shared modules from ~/testbed/modules (optional)
  postgres: { version: "16", db: lifeguide, user: lifeguide, password: lifeguide }
  redis: {}
  mailpit: {}

compose:                         # optional: reuse the project's own compose file(s)
  files: [docker-compose.yml]
  expose:                        # compose service -> container port to route/allocate
    backend: { port: 8000, health: /health }   # or just a port number
    frontend: 3000
  primary: frontend
  env:                           # Compose INTERPOLATION vars only (${VAR} in the files)
    NEXT_PUBLIC_API_URL: "{apps.backend.url}"
  serviceEnv:                    # CONTAINER environment, per compose service
    backend: { REDIS_URL: "{services.redis.internalUrl}", DEBUG: "1" }

apps:                            # host processes tb runs (optional, alt to compose)
  web:
    cwd: frontend
    setup: npm ci                # run once per `tb up` before run (optional)
    run: npm run dev -- -p {port}
    health: /                    # HTTP path polled until 2xx/3xx (timeout 120s)
    primary: true
    env:
      API_URL: "{apps.api.url}"
      DATABASE_URL: "{services.postgres.url}"

tests:                           # named suites
  unit:   { cwd: backend, run: pytest -q, install: "pip install -r requirements.txt", image: "python:3.12" }
  e2e:    { cwd: frontend, run: npx playwright test, needs: up }
  visual: { cwd: frontend, run: npx playwright test --project=visual, needs: up }
```

Rules:
- `compose.env` vs `compose.serviceEnv`: `compose.env` is passed only to Compose's
  variable interpolation (it changes `${VAR}` references in the compose files and never
  reaches a container by itself). `compose.serviceEnv.<service>.<VAR>` is written by tb
  into its generated override as that service's `environment:` (merged over the file's
  own environment, tb's value wins). Values are templated, then `$`-escaped (literal data,
  never interpolated). Naming a service that is not in the compose files is an error.
- `up` reports success only when every expected compose service (all services not behind a
  profile) is running, and `healthy` if it has a Docker healthcheck; a service that exited
  with code 0 counts as a completed one-shot. Timeout 180 s, or immediately when a service
  exits non-zero; the error names the services and includes a compose log tail.
  `composeRunningServices` / `composeServices` in `up` and `status` reflect live containers.
- Anonymous volumes nested under a bind mount of a project directory (e.g.
  `./frontend:/app` + `/app/.next`) make Docker create root-owned mountpoints in the
  project. `up` records which of those host paths did not exist before the env was first
  created; `down` removes each one that is still an empty, root-owned real directory inside
  the project (see Deviations). Non-empty or pre-existing paths are never touched.
- Suite `image:` (optional string): container image for `tb dagger` runs of that suite.
  Top-level `dagger: { ignore: [glob], include: [glob] }` (both optional string lists).
- `compose` and `apps` may coexist. Anything under `compose.expose` or `apps` is an
  "app": gets a port, a hostname, a router route, and `{apps.<name>.url}`.
- `compose.expose.<svc>` is a container port, or `{ port, health }` where `health` is an
  HTTP path (polled until 2xx/3xx) or `false` (rely only on the Docker healthcheck).
  Default when `health` is omitted: if the container has a Docker healthcheck (compose
  or image), `up --wait` waits for it and tb only checks that the port accepts TCP;
  otherwise tb polls `GET /` and accepts any status < 500.
- `needs: up` → `tb test` brings the env up first if it is not running.
- Templating in any string: `{port}` (current app's port), `{slug}`,
  `{apps.<n>.url|port|directUrl}`, `{services.<n>.<key>}`, `{env.<VAR>}`.
  Unknown placeholders are an error.
- Compose reuse: tb generates `.state/compose.override.yml` (under the env's state dir,
  NOT in the project) that, per service: `container_name: !reset null`,
  `ports: !reset []`, then publishes each `expose` service on `127.0.0.1:<alloc>:<cport>`,
  adds the testbed labels, and sets `restart: "no"`. Project name `tb-<slug>` so volumes
  and networks are namespaced automatically. Service modules are merged into the same
  compose project.

## Modules

`modules/<name>/module.yml`:

```yaml
name: postgres
description: PostgreSQL
params: { version: "16", db: app, user: app, password: app }   # defaults
ports: { main: 5432 }                # container ports that get a host allocation
service:                             # compose service body; {params.x} and {ports.main}
  image: postgres:{params.version}   # ({ports.x} = allocated HOST port)
  environment: { POSTGRES_DB: "{params.db}", ... }
  healthcheck: {...}
  mem_limit: 512m
outputs:                             # available as {services.postgres.<key>}
  host: 127.0.0.1
  port: "{ports.main}"
  url: postgresql://{params.user}:{params.password}@127.0.0.1:{ports.main}/{params.db}
  internalUrl: postgresql://{params.user}:{params.password}@postgres:5432/{params.db}
```

Ship v1 modules: postgres, redis, mongo, mailpit (smtp + ui; ui is routable as an app
named `mailpit`), wiremock (mappings dir param), minio, k6 (run-only, profile `tools`).
Every module must have a healthcheck and a mem_limit.
postgres mounts its named volume at `/var/lib/postgresql` with
`PGDATA=/var/lib/postgresql/<version>/docker` (the postgres:18 layout; 18+ refuses a mount at
`/var/lib/postgresql/data`). Data in volumes created by older tb versions (mounted at
`.../data`) is not migrated; such envs start with an empty cluster.

## CLI (`tb`)

All commands accept `-C <dir>` (default cwd, walk up to find `testbed.yaml`) and `--json`.
Exit code 0 on success, non-zero on failure; `--json` prints exactly one JSON object.

| command | behavior |
|---|---|
| `tb init` | detect stack, write a starter `testbed.yaml` (never overwrite) |
| `tb up` | allocate ports, start modules+compose, start apps (detached, logs to file), wait for health, register routes. Idempotent. Starts the router only if the env has apps. |
| `tb down [--volumes] [--up-id <id>]` | stop everything for this slug (containers with their anonymous volumes; named volumes only with `--volumes`), free ports, remove routes. Never removes the shared router. Plain `down` checks container/network ownership only. With `--up-id`, a running env whose `upId` differs (another session restarted it) is left alone: `stopped: false`, exit 2. |
| `tb status` | this env with live `running`/`composeRunningServices`; `tb ls [--project] [--running]` all envs (`--project`: only envs whose name matches the manifest found from cwd/`-C`). Envs whose projectDir is gone, or whose state says running/starting while nothing is alive, get `stale: true` + `staleReason`. |
| `tb url [app]` | print routed URL (and directUrl with `--direct`) |
| `tb env` | print env vars a test process gets (`--shell` for `export` lines) |
| `tb exec -- <cmd>` | run cmd with env injected |
| `tb logs [app] [-f]` | tail app/compose logs |
| `tb test [suite...] [--down]` | run suites (default all) sequentially, writing results (see Reporting); exit non-zero if any fail. JSON includes `startedEnv` (this run brought the env up for a `needs: up` suite) and `upId`. `--down`: if this run started the env, stop it before releasing the env lock, also when a suite fails or tb gets SIGINT/SIGTERM/SIGHUP (exit 128+signal), and report `stoppedEnv` (plus `downError` and exit 1 if cleanup failed). An env that was already running is left running. SIGKILL cannot be handled. After a signal, a suite command that ignored it may outlive tb. |
| `tb report [--open]` | rebuild dashboard, print path(s) |
| `tb gc` | down envs whose projectDir/worktree no longer exists |
| `tb doctor` | check docker, compose ≥2.24, router, ports, mise/act/dagger presence; if `<dir>/vendor/testbed-playwright` exists, run `presets/playwright/check-drift.sh <dir>` (skipped if absent) and report drift as a warning |
| `tb router up\|down\|reload` | manage router |
| `tb ci [-- act args]` | run the project's GitHub Actions locally via `act` |
| `tb dagger <fn>` | call testbed Dagger functions for this project |

Env injected into tests/exec: `TB_SLUG`, `TB_PROJECT_DIR`, `TB_ENV_RUNNING` (`1`/`0`),
`TB_BASE_URL` (primary app routed URL), `TB_BASE_URL_DIRECT`, `TB_<APP>_URL` (uppercased,
`-`→`_`), `TB_SERVICE_<NAME>_URL`, `TB_RUN_ID`, `TB_RESULTS_DIR`, `TB_ALLURE_RESULTS_DIR`,
`TB_SUITE`. The URL variables (`TB_BASE_URL*`, `TB_<APP>_URL`, `TB_SERVICE_*_URL`) are set
only when the env is actually running (`TB_ENV_RUNNING=1`); otherwise they are omitted,
including copies inherited from the caller's environment.
If the project has `.mise.toml`/`.tool-versions` and `mise` is installed, commands run via
`mise exec --`.

## Reporting

- `TB_RUN_ID` = `<UTC yyyymmdd-HHMMSS>-<4 hex>`.
- Run dir: `<reportsDir>/runs/<slug>/<runId>/`; per suite `<suite>/` with `stdout.log`,
  `result.json` = `{suite, status:"passed"|"failed"|"error", exitCode, durationMs,
  startedAt, finishedAt}`, optional `junit.xml`, `allure-results/`, `playwright-report/`.
- Run-level `run.json` = `{runId, slug, name, branch, commit, startedAt, finishedAt,
  status, suites:[...result.json]}` (`status:"running", finishedAt:null` while in progress;
  such runs are never finalised or pruned) and `summary.html` (self-contained, no external
  assets, uses CSS vars `--foreground --background --success --destructive --muted`
  with fallbacks) plus `summary.embed.html` (same content, no outer padding/background,
  for T3 `html_render`). Both list absolute artifact paths.
- `reporting/` exposes `buildRunSummary(runDir, {protect})` and
  `buildDashboard(reportsDir, {protect})` → `{file, warnings}` (ESM),
  and CLI `node reporting/src/cli.mjs run <runDir>|dashboard <reportsDir>`.
  Dashboard = `<reportsDir>/index.html`: every project/slug, last N runs, pass/fail,
  links to per-run summaries and Allure reports. Allure HTML generated per run when
  `allure-results` exist and the `allure` CLI (Allure 3, npm `allure`) is available.
- Retention (only in `reporting/`): keep the newest 20 *completed* runs per slug by
  `run.json.startedAt`; never follow symlinks; delete via rename into `.trash-*` + re-verify.

## Playwright preset (`@testbed/playwright`)

- `defineTestbedConfig(overrides)` → Playwright config: `baseURL` from
  `TB_BASE_URL` (fallback `http://127.0.0.1:3000`), `trace: 'retain-on-failure'`,
  `screenshot: 'only-on-failure'`, `video: 'retain-on-failure'`, reporters: list +
  html (into `TB_RESULTS_DIR/playwright-report` when set) + junit + allure-playwright
  (when `TB_ALLURE_RESULTS_DIR` set). Projects: `chromium` (default), `firefox`/`webkit`
  opt-in via `TB_BROWSERS`, and `visual` (matches `**/*.visual.spec.*`, fixed viewport,
  `toHaveScreenshot` with sane maxDiffPixelRatio, animations disabled).
- `test` fixture export extending Playwright's with `axe` (`await axe.check(page,
  {disableRules})` fails on serious/critical violations and attaches the report) and
  `mailpit` helper (fetch latest email to an address) when `TB_SERVICE_MAILPIT_URL` set.
- Projects install it with `presets/playwright/install.sh <projectDir>` (see Deviations).

## T3 / agent integration

- `skills/testbed/SKILL.md`: how agents start envs, run tests, open the primary URL in the
  T3 preview, and post `summary.embed.html` via `html_render`.
- `tb up --json` / `tb url --json` outputs are the agent interface; keep them stable.

## Deviations

- Compose reuse is intentionally restricted for this live homelab: external
  networks/volumes and service `network_mode` are rejected. Explicit network and
  volume names are replaced with Compose project-scoped names, and copied service
  labels beginning `traefik.`, `caddy`, or `coolify.` are removed so test containers
  cannot register themselves with the production proxies. Use a test-specific
  Compose file when a project depends on those settings. Source project files are
  never rewritten.

- **`tb ci` (act) is a documented exception to label/port isolation** (orchestrator
  decision after review). act names containers by workflow/job and uses host networking
  for CI parity, so it cannot be namespaced without rewriting workflows. Mitigations,
  which `tb ci` must enforce:
  1. A machine-wide lock (`$XDG_STATE_HOME/testbed/act.lock`, `flock -F`; the locked
     descriptor is passed to act itself so the lock outlives a killed helper): one `tb ci`
     run at a time; a second waits (`--no-wait` fails fast) and reports who holds it.
     Signals to `tb ci` go to the whole process group, escalating to SIGKILL after a grace period.
  2. Pre-flight, fail-closed and independent of act's event/job selection: scan service
     `ports:` of every job in every workflow file (recursively, incl. `-W`/`-C` paths and local
     reusable workflows). Refuse if a host port is listening or reserved in
     `$XDG_STATE_HOME/testbed/envs/*.json`, naming port/workflow/job/service. Host ports outside
     21000–21999 warn. `--skip-port-check` disables it with a loud warning.
  3. act's containers are recognised by name prefix `act-` only for reporting; tb never
     removes them itself (act does its own cleanup).
  Use `tb dagger` when you need a fully isolated containerized run.
- **Dagger engine**: `tb doctor` checks the engine container exists and is labelled
  `dev.testbed.managed=true`; `tb gc` and `tb down` must never stop it.
- **Suite `install:`** (optional string): dependency-install command used by `tb dagger`.
  Overrides stack detection. Host `tb test` runs it (else the lockfile install: `npm ci`,
  `pnpm install --frozen-lockfile` or `yarn install --frozen-lockfile`) when `--install` is
  passed, or automatically when the suite `cwd` has `package.json` but no `node_modules`
  (fresh worktrees). At most once per directory per run, under a machine-wide lock
  (`locks/node-install.lock`). A suite whose `cwd` still has no `node_modules` gets
  `npm_config_cache=<stateRoot>/npm-cache/<slug>` (unless already set), so concurrent runs
  never race on the shared `~/.npm/_npx` cache.
- `tb dagger` resolves `services` params with the CLI's templating and passes them in a
  private temp file (0600, deleted after the call; never on the command line); direct
  `dagger call` gets literal values only. Modules the Dagger module lacks (all but postgres,
  redis, mongo) are skipped with a warning; only suites whose `env`/`run` reference
  `{services.<module>.*}` fail.
- `tb dagger` forwards SIGINT/SIGTERM/SIGHUP to its CLI process group, escalates to
  SIGKILL after 10 seconds (`TB_DAGGER_KILL_GRACE_MS` overrides), and removes the
  private parameter file before returning a cancellation exit code (`128 + signal`).
  The shared engine is left running. SIGKILL of the wrapper cannot perform cleanup.
- **Suite `image:`** (optional): container image for `tb dagger test` (e.g. `python:3.11`),
  overriding stack detection. Default versions come from `.python-version` / `.nvmrc` /
  `.node-version` (else `python:3.12`, `node:22`).
- **`dagger: { ignore: [...], include: [...] }`**: `ignore` adds exclusions; `include` removes
  entries from the default exclusion list (`.git`, `**/dist`, `**/.next`, `**/test-results`,
  `**/playwright-report`, `**/.env`, `**/.env.*`) or re-includes paths (e.g. `**/.env.test`).
  `**/node_modules`, `**/.venv`, `**/venv`, `**/__pycache__` are never includable.
- **`@testbed/playwright` is vendored into consumer repos and needs `install-links=true`.**
  An absolute `file:` path baked machine-specific paths into consumers' package.json/lockfile,
  breaking `npm ci` in Docker, GitHub Actions, act and Dagger. `presets/playwright/install.sh
  <projectDir>` copies the publishable preset files into `<projectDir>/vendor/testbed-playwright/`
  (with `.testbed-source` = testbed commit + date, and a "generated, do not edit" note) and
  installs `@testbed/playwright@file:./vendor/testbed-playwright` (relative; `-w <member>` for npm
  workspaces). Lockfiles contain no absolute paths; the preset's runtime deps resolve from the
  registry. `install-links=true` is still written to the project's `.npmrc` (workspace root for
  workspaces; never `~/.npmrc`) so npm copies rather than symlinks the vendored dir — a symlink
  makes the preset resolve a second `@playwright/test`. Consequences: (1) commit `vendor/`, and
  any Dockerfile/CI step running `npm ci` must have `vendor/` and `.npmrc` present (e.g. copy both
  in a deps stage); (2) the vendored copy is a snapshot — re-run `install.sh` to update;
  `presets/playwright/check-drift.sh <projectDir>` exits 1 on drift, 2 if not installed, and
  `tb doctor` calls it; (3) `install-links=true` also applies to the project's other `file:` deps.
  Duplicate-Playwright detection is cwd-independent.
- **Compose project for non-default installations** is `tb-<8-hex hash of stateRoot>-<slug>`,
  not `tb-<slug>` (Identity section): two installations (e.g. a scratch `XDG_STATE_HOME`
  and the real one) running the same project must never share a Compose project, which
  previously let one recreate and delete the other's containers. The default installation
  keeps `tb-<slug>`. Existing envs keep the `composeProject` recorded in their state.
- **Root-owned mountpoint cleanup** (`down`) runs `rmdir` in a throwaway container
  (`alpine:3.22`, `--rm --network none`, labelled `dev.testbed.managed=true`, slug and
  installation) with only the parent directory bind-mounted, because the user cannot
  remove root-owned directories and tb never uses sudo. `rmdir` cannot remove content.
- **Host-process cleanup limits.** With a systemd user manager, apps run in a transient
  scope; `down` stops the unit and, if the user bus is unreachable, kills the recorded
  scope cgroup (`cgroup.kill`) and treats the bus error as a warning when nothing is left.
  Missing `XDG_RUNTIME_DIR`/`DBUS_SESSION_BUS_ADDRESS` are filled from `/run/user/$UID/bus`.
  Without systemd (`TB_NO_SYSTEMD=1` or no user manager), tb attributes processes by
  inherited `TB_PROCESS_TOKEN`, by the supervisor's session (while it is alive) and by
  parent-PID lineage from those. A process that drops the token (`env -i`), leaves the
  session (`setsid`) AND whose parent already exited cannot be attributed and is not killed;
  tb verifies only what it can attribute.
- **minio module** uses the community `pgsty/minio` image: upstream `minio/minio` and
  `quay.io/minio/minio` images are no longer pullable (checked 2026-10-27).
