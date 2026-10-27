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
`*.yaml`. Defaults are `--container-architecture linux/amd64` and
`-P ubuntu-latest=catthehacker/ubuntu:act-latest`. Arguments after `--` pass directly to
act; `--list` is also accepted directly. Supply other runner mappings explicitly.

Artifacts go to `$TB_RESULTS_DIR/act-artifacts`, or a fresh OS temp directory when no
results directory was supplied (retained for inspection). The artifact server uses a free
port in 21000-21999; act's cache server is disabled. `--list`, `--dryrun`, `--graph` start
no containers and skip the lock and pre-flight.

act is a documented exception to testbed's label/port isolation (SPEC "Deviations"): it
names containers by workflow/job, uses host networking, and cannot be namespaced. `tb ci`
therefore enforces:

- **Machine-wide lock** `$XDG_STATE_HOME/testbed/act.lock`, taken with util-linux
  `flock`: `tb ci` runs act as a child of `flock`, so the kernel releases the lock when the
  holder dies (even SIGKILL; act inherits the descriptor, so an orphaned act keeps it held).
  A second run waits and prints the holder (from the sidecar `act.lock.info`, written after
  the lock is acquired); `--no-wait` fails fast with the same report.
- **Pre-flight** (inside the lock) parses the selected workflows (honouring `-W`, `-j`, the
  event argument and `needs`) and refuses to start if any service `ports:` host binding is
  already listening, naming the port, workflow, job and service. Host ports outside
  21000-21999, random-port bindings and dynamic (`${{ }}`) ports only produce warnings.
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

Stack detection uses each suite's `cwd`; a suite `install:` string overrides it (SPEC).
- Node (`node:22`): `packageManager`, else lockfile, picks npm (`npm ci`/`npm install`),
  pnpm (`corepack enable && pnpm i --frozen-lockfile`) or yarn (`--frozen-lockfile` for v1,
  `--immutable` for berry). One cache volume per manager.
- Python (`python:3.12`), first match: `requirements/{test,development,dev}.txt`;
  `requirements.txt` plus `requirements-test.txt`/`requirements-dev.txt`; `uv.lock` (uv sync
  --frozen); `pyproject.toml` with `[project]` (`pip install -e '.[test,dev]' || pip install -e .`).
- `@testbed/playwright` declared as `file:/home/dsutton/testbed/presets/playwright` is
  satisfied by mounting the preset at that same absolute path (`tb dagger` passes it as
  `--preset`; direct calls default to the repo's preset), with `install-links=true`.

**Source filtering.** Every `source` argument is filtered at upload time by default:
`**/node_modules`, `**/.venv`, `**/venv`, `**/__pycache__`, `.git`, `**/.env`, `**/.env.*`
(but `.env.example`/`.env.sample` kept), `**/.next`, `**/dist`, `**/test-results`,
`**/playwright-report`. Add project patterns with a top-level manifest key
`dagger: { ignore: [uploads, data] }`, applied as a second filter inside the function.
Verified by a test that checks `.env`, nested `.env.local`, `.git`, venvs, `uploads/` and
`data/` are absent in the container.

Declared postgres, redis and mongo modules become Dagger services, using their
`version` parameters (defaults 16, 7-alpine and 7 respectively). Postgres honors
`db`, `user`, `password`; Mongo honors `db`. Dagger exposes no host ports for these
services. Service parameters are resolved by `tb dagger` with the CLI's templating (e.g. `{env.X}`, `{slug}`) and passed as `--service-params` JSON; direct `dagger call` uses the literal manifest values and errors on any remaining `{...}` placeholder. Service hostname/port/url/internalUrl templates and
`TB_SERVICE_<NAME>_URL` refer to the container network, rather than localhost. Postgres
also exposes db/user/password templates; Mongo exposes db. Unsupported modules fail
explicitly. These are deliberately small equivalents of the shared modules, not a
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

**Engine labels.** Before each call `tb dagger` inspects `dagger-engine-v<version>`. If it
is missing, tb provisions it itself with `dev.testbed.managed=true` and
`dev.testbed.slug=dagger-engine` (privileged, `--restart unless-stopped`, named cache
volume). Reason: Dagger would otherwise auto-bootstrap an unlabelled engine, and since tb
creates this container it is entitled to label it. An existing engine that is unlabelled
or stopped is never modified; tb refuses with instructions. The wrapper defaults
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
argument preservation, the flock lock (including kernel release after SIGKILL), pre-flight,
engine provisioning/refusal, skipped-suite listing and service-param templating.
Not covered by a fixture: yarn berry (`--immutable`) and `install:` overrides are untested
against a real project.
