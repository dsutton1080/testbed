# Local tests and CI parity

Use `tb test` for everyday development: host tools (including mise), the live isolated
`tb up` environment, router URLs, and the shared report dashboard. Use `tb ci` when
checking GitHub Actions jobs, matrices, actions and workflow conditions. Use `tb dagger`
for reproducible Node/Python suites and service dependencies in containers without
starting a local Compose environment.

```sh
export PATH="$HOME/.local/bin:$PATH"
tb -C /path/to/project test unit
tb -C /path/to/project ci --list
tb -C /path/to/project ci -- -j unit
tb -C /path/to/project dagger test
tb -C /path/to/project dagger test --suite=unit
tb -C /path/to/project dagger playwright --suite=e2e
# The module also works independently, from any directory:
dagger -m /home/dsutton/testbed/dagger call test --source=/path/to/project --suite=unit
```

The CLI command handlers export `async run({projectDir, manifest, env, argv, json})`
and return an exit code. Both use only Node built-ins. With `--json`, stdout contains
one `{status, exitCode}` object (`passed`/`failed`); act includes `workflows`, and errors
include `error`. Child output goes to stderr, preserving machine-readable stdout.

## act

The installed CLI is `~/.local/bin/act`. `tb ci` requires `.github/workflows/*.yml` or
`*.yaml` (act recurses into subdirectories, and so does the pre-flight). Defaults are `--container-architecture linux/amd64` and
`-P ubuntu-latest=catthehacker/ubuntu:act-latest`. Arguments after `--` pass directly to
act; `--list` is also accepted directly. Supply other runner mappings explicitly.

Artifacts go to `$TB_RESULTS_DIR/act-artifacts`, or a fresh OS temp directory when no
results directory was supplied (retained for inspection). The artifact server uses a free
port in 21000-21999; act's cache server is disabled. `--list`, `--dryrun`, `--graph` start
no containers and skip the lock and pre-flight. tb itself only interprets `--list`/`--dryrun`/
`--graph`, `--no-wait`, `--skip-port-check` and (to find workflows) `-W`/`-C`; everything else
passes to act untouched.

act is a documented exception to testbed's label/port isolation (SPEC "Deviations"): it
names containers by workflow/job, uses host networking, and cannot be namespaced. `tb ci`
therefore enforces:

- **Machine-wide lock** `$XDG_STATE_HOME/testbed/act.lock`, taken with util-linux
  `flock -F` (no fork): `flock` execs tb's helper, which therefore holds the kernel lock.
  act does not inherit descriptors implicitly, so the helper passes the locked descriptor to
  act explicitly as an extra stdio entry (act's fd 4). Both processes hold the same open
  file description: the kernel releases the lock only when the last holder exits, so
  SIGKILLing the helper (e.g. the OOM killer) does not free the lock while act still runs.
  A second run waits and prints the holder (from the sidecar `act.lock.info`, written after
  the lock is acquired); `--no-wait` fails fast with the same report.
- **Signals.** The lock/helper/act chain runs in its own process group. SIGINT, SIGTERM and
  SIGHUP sent to `tb ci` are forwarded to the whole group; after 10 s (the grace period)
  it is SIGKILLed, and `tb ci` does not return until the group is gone. If `tb ci` itself
  is SIGKILLed it cannot forward anything: act keeps running in its group and keeps the lock.
- **Pre-flight** (inside the lock) is deliberately fail-closed and does not try to mirror act's
  workflow/job/event selection. It scans the service `ports:` of EVERY job in EVERY workflow
  file under `.github/workflows` (recursively), under `-W` paths, under act's `-C` directory,
  and in local reusable workflows (`uses: ./path`), regardless of event or `-j`. It refuses
  to start if any host port is already listening or is reserved by a testbed env
  (`$XDG_STATE_HOME/testbed/envs/*.json` `ports`), listing every conflict with workflow, job
  and service. A scalar `ports: "21560:5432"` is accepted. Host ports outside 21000-21999,
  random-port bindings, dynamic (`${{ }}`) ports, UDP ports and remote reusable workflows
  only produce warnings (cannot be checked). `--skip-port-check` disables the pre-flight
  with a loud warning; use it only when you know the ports are safe.
- tb never removes containers itself; `--rm` asks act to clean up its own.

Act is not
an exact GitHub-hosted runner: macOS/Windows jobs, hosted permissions, OIDC, secrets,
GitHub APIs and some actions need different setup. Supply tokens/secrets with act's
own secret mechanisms; they are never inferred from testbed.

## Dagger module

The module is named `testbed`, using the TypeScript SDK: it keeps implementation in
the CLI's language ecosystem and uses typed container/service builders. The module's
YAML dependency is isolated in `dagger/package.json`; neither CLI handler needs it.
Engine/SDK version is pinned by `dagger/dagger.json` (0.21.11 at installation).

`test` reads the source's `testbed.yaml` and runs suites sequentially. With no `suite`,
it selects suites without `needs: up`; each skipped one is listed (by `tb dagger` on stderr
and in the function output) with how to run it. Explicitly selecting an up-dependent suite
fails with guidance to use `playwright`.

Stack detection uses each suite's `cwd`; a suite `install:` string overrides the install
command and a suite `image:` (e.g. `python:3.11`, `tb dagger test` only) overrides the image and
hints the stack. Default image versions come from `.python-version` (Python) and `.nvmrc` /
`.node-version` (Node), suite directory first, then the source root; non-numeric values
(`lts/*`, `system`) are ignored and the defaults `node:22` / `python:3.12` apply. If a suite
directory has both `package.json` and Python markers, the suite's `run` decides (pytest/python/
manage.py/tox/uv run means Python; npm/npx/node/yarn/pnpm/jest/vitest means Node), else Python is
preferred when a Python lockfile or requirements file exists, else Node. The choice and the image
are printed in the function output.
- Node (`node:22`): `packageManager`, else lockfile, picks npm (`npm ci`/`npm install`),
  pnpm (`corepack enable && pnpm i --frozen-lockfile`) or yarn (`--frozen-lockfile` for v1,
  `--immutable` for berry). One cache volume per manager.
- Python (`python:3.12`), first match: `requirements/{test,development,dev,local}.txt`;
  `requirements.txt` plus `requirements-test.txt`/`requirements-dev.txt`; `uv.lock` (uv sync
  --frozen); `pyproject.toml` with `[project]` (`pip install -e '.[test,dev]' || pip install -e .`).
- New consumers vendor `@testbed/playwright` into their repo as described in
  [onboarding](onboarding.md); normal dependency installation resolves that relative path.
  Legacy `@testbed/playwright` declared as `file:/home/dsutton/testbed/presets/playwright` is
  satisfied by mounting the preset at that same absolute path (`tb dagger` passes it as
  `--preset`; direct calls default to the repo's preset), with `install-links=true`.

**Source filtering.** Every `source` argument is filtered at upload time by default (list below):
`**/node_modules`, `**/.venv`, `**/venv`, `**/__pycache__`, `.git`, `**/.env`, `**/.env.*`
(but `.env.example`/`.env.sample` kept), `**/.next`, `**/dist`, `**/test-results`,
`**/playwright-report`. Add project patterns with a top-level manifest key
`dagger: { ignore: [uploads, data] }`, applied as a second filter inside the function.
`dagger: { include: [...] }` removes entries from the default list (e.g. `.git` for
setuptools-scm, `**/dist`, or `**/.env.test`; an entry that is not literally a default is
re-included with a negation). Because the upload filter is static, `tb dagger` then also
passes `--full-source=<dir>` (uploaded excluding only `node_modules`, venvs and `__pycache__`,
which cannot be included) and the defaults are applied inside the function; direct `dagger call`
needs `--full-source` too. Until you opt in, nothing but the strict list is uploaded.
Verified by a test that checks `.env`, nested `.env.local`, `.git`, venvs, `uploads/` and
`data/` are absent in the container.

Declared postgres, redis and mongo modules become Dagger services, using their
`version` parameters (defaults 16, 7-alpine and 7 respectively). Postgres honors
`db`, `user`, `password`; Mongo honors `db`. Dagger exposes no host ports for these
services. Service parameters are resolved by `tb dagger` with the CLI's templating (e.g. `{env.X}`, `{slug}`) and passed as `--service-params=<file>`, a JSON file in a private (0600, in a 0700 temp dir) location that is deleted after the call, so passwords never appear in `ps`; direct `dagger call` uses the literal manifest values (or a file you pass) and errors on any remaining `{...}` placeholder. Service hostname/port/url/internalUrl templates and
`TB_SERVICE_<NAME>_URL` refer to the container network, rather than localhost. Postgres
also exposes db/user/password templates; Mongo exposes db. Unsupported modules (mailpit, minio,
wiremock, k6) are skipped with a warning; only a suite whose `env`/`run` templates reference
`{services.<unsupported>.*}` fails (naming the module). These are deliberately small equivalents of the shared modules, not a
Compose/module.yml interpreter. TCP service readiness is handled by Dagger; tests
should retry if their database needs additional application-level initialization.

`playwright` requires exactly one host-process app marked `primary: true`, and rejects
Compose. It installs the app's Node/Python dependencies, runs optional `setup`, starts
`run` as a Dagger service, then runs the selected suite in
`mcr.microsoft.com/playwright:v1.58.2-noble`. The app must listen on `0.0.0.0:{port}`;
`{port}` is 21000 inside the container only. An optional HTTP `health` path is polled
for up to 120 seconds. Tests receive `TB_BASE_URL`, `TB_BASE_URL_DIRECT`, and
`TB_<APP>_URL`. Match the project's Playwright package version to the image's version,
or pass `--image=mcr.microsoft.com/playwright:v<version>-noble`.

Both functions wire `TB_SLUG` (manifest name), `TB_PROJECT_DIR=/workspace`, `TB_SUITE`,
`TB_RUN_ID=dagger`, `TB_RESULTS_DIR`, and `TB_ALLURE_RESULTS_DIR`. Suite `env` and app
`env` are supported. Supported placeholders are `{slug}`, service outputs,
`{env.<injected-variable>}`, and (for playwright) app outputs and `{port}`. Unknown
reserved placeholders fail. Host environment variables and secrets are not imported
into Dagger. Branch slug routing, mise, arbitrary external env templates, Compose,
multiple apps, pnpm/yarn workspace installation and arbitrary service modules are
outside this module's scope. Project commands may install extra tools themselves.

Dagger returns test stdout and propagates failures. Its results directory lives in the
execution container; automatic report export/dashboard aggregation is not implemented.
Dagger caches successful executions by input, and may replay results on repeated calls.
The engine owns and stops its internal service containers; `tb gc`/`tb down` never stop it.

Cancelling `tb dagger` with SIGINT, SIGTERM or SIGHUP forwards the signal to the
Dagger CLI process group, escalates to SIGKILL after 10 seconds if necessary, and
removes its temporary service-parameter file. Cancellation returns `128 + signal`
even if the child handles the signal and exits successfully. `TB_DAGGER_KILL_GRACE_MS`
can override the grace period. SIGKILL of the wrapper itself cannot run cleanup;
this does not stop or remove the shared Dagger engine.

**Engine labels.** Before each call `tb dagger` inspects `dagger-engine-v<version>`. If it
is missing, tb provisions it itself with `dev.testbed.managed=true` and
`dev.testbed.slug=dagger-engine` (privileged, `--restart unless-stopped`, named cache
volume, also labeled; `docker volume create` is idempotent). If two first runs race, the loser re-inspects and uses the
existing engine. The `dagger` CLI version must equal `engineVersion` in `dagger/dagger.json` (and
the engine image): otherwise tb stops with a clear message. Reason: Dagger would otherwise auto-bootstrap an unlabelled engine, and since tb
creates this container it is entitled to label it. An existing engine that is unlabelled
or stopped is never modified; tb refuses with instructions. **Caveats.** A bare `dagger call` on a machine with no engine auto-bootstraps an UNLABELED engine,
so run `tb dagger` first. A different dagger CLI version bootstraps its own engine and removes
older ones, which would replace the labeled engine; tb refuses to run on a version mismatch, but
direct `dagger` calls do not check. The wrapper defaults
`DAGGER_NO_NAG=1` and `DO_NOT_TRACK=1` (overridable from the environment).

## Verification fixtures

From `/home/dsutton/testbed`:

```sh
~/.local/bin/act --version
~/.local/bin/dagger version
(cd dagger && npx --yes yarn@1.22.22 install --frozen-lockfile && npx tsc --noEmit)
~/.local/bin/dagger -m /home/dsutton/testbed/dagger call test --source=/home/dsutton/testbed/dagger/test-fixtures/node
~/.local/bin/dagger -m /home/dsutton/testbed/dagger call test --source=/home/dsutton/testbed/dagger/test-fixtures/python
```

The Node fixture uses `node --test` and checks Node 22 plus injected suite env. The
Python fixture runs pytest, connects to the bound Redis service, and verifies a
round trip as well as URL template/env parity. The Node fixture also includes a tiny
GitHub Actions workflow for `ci --list` verification without starting act job containers.

Additional checks:

```sh
node --test dagger/test-fixtures/commands.test.mjs   # fake act/docker/dagger on PATH, plus real secret-filter check
dagger -m /home/dsutton/testbed/dagger call test --source=dagger/test-fixtures/python-reqdir   # also python-split, python-pyproject, python-uv, node-pnpm, node-yarn1
dagger -m /home/dsutton/testbed/dagger call playwright --source=dagger/test-fixtures/browser --suite=e2e   # uses the preset
```

The command tests cover missing binaries, exit-code propagation, single-JSON stdout,
argument preservation, the flock lock (including kernel release after SIGKILL, act holding the
lock fd, the lock surviving a SIGKILLed helper, SIGTERM/SIGKILL escalation reaching act),
fail-closed pre-flight (`-j`, events, subdirectories, reusable workflows, reserved env ports),
engine provisioning/refusal/race/version mismatch, skipped-suite listing, service-param
templating via a private file, and (real Dagger) unsupported modules, suite `image:` and
`dagger.include`.
Not covered by a fixture: yarn berry (`--immutable`) and `install:` overrides are untested
against a real project.
