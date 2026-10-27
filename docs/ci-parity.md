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
results directory was supplied. Temporary artifact directories are deliberately
retained for inspection. The artifact server selects an available host port in
21000–21999; act's cache server is disabled to avoid unrestricted random host ports.
There is a small probe/start race; retry if a concurrent process claims that port.
User-supplied act flags can override defaults and must respect the host's port rules.

Act owns and cleans up its own containers. The wrapper adds `--rm` to clean up after
failures too; passing `--reuse` explicitly retains successful jobs. The wrapper cannot
reliably label all containers act creates, including workflow service/action
containers, and does not run broad Docker cleanup commands. Thus act containers are
an explicit exception to testbed's managed-container labeling convention. Act is not
an exact GitHub-hosted runner: macOS/Windows jobs, hosted permissions, OIDC, secrets,
GitHub APIs and some actions need different setup. Supply tokens/secrets with act's
own secret mechanisms; they are never inferred from testbed.

## Dagger module

The module is named `testbed`, using the TypeScript SDK: it keeps implementation in
the CLI's language ecosystem and uses typed container/service builders. The module's
YAML dependency is isolated in `dagger/package.json`; neither CLI handler needs it.
Engine/SDK version is pinned by `dagger/dagger.json` (0.21.11 at installation).

`test` reads the source's `testbed.yaml` and runs suites sequentially. With no `suite`,
it selects suites without `needs: up`; explicitly selecting an up-dependent suite
fails with guidance to use `playwright`. Detection uses each suite's `cwd`: `package.json`
selects `node:22`, otherwise `pyproject.toml`/`requirements.txt` selects `python:3.12`.
Node installs with `npm ci` when a lockfile exists, else `npm install`; Python installs
requirements or the editable package. npm and pip download caches are Dagger cache
volumes. Source `node_modules`, `.venv`, Python bytecode and Git metadata are excluded.
No lint function is provided.

Declared postgres, redis and mongo modules become Dagger services, using their
`version` parameters (defaults 16, 7-alpine and 7 respectively). Postgres honors
`db`, `user`, `password`; Mongo honors `db`. Dagger exposes no host ports for these
services. Service hostname/port/url/internalUrl templates and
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
The engine owns and stops its internal service containers. The engine created during
verification is `dagger-engine-v0.21.11`, labeled `dev.testbed.managed=true` and
`dev.testbed.slug=dagger-engine`, with a persistent Dagger cache volume. It is left
available for reuse; never prune unrelated containers. On a fresh machine Dagger's
automatic engine bootstrap does not set those labels; provision a labeled engine
explicitly if enforcing that convention.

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

Additional checks run during implementation:

```sh
node --test dagger/test-fixtures/commands.test.mjs
~/.local/bin/dagger -m /home/dsutton/testbed/dagger call playwright --source=/home/dsutton/testbed/dagger/test-fixtures/browser --suite=e2e
```

The command tests exercise real act workflow listing, actionable errors, and the
Dagger wrapper's source/suite forwarding while asserting exactly one stdout JSON
object. The browser fixture uses a real Chromium page against a Node HTTP app bound
inside Dagger.

CLI integration contract: the main dispatcher must suppress its own normal output
for `ci`/`dagger` once it has called these handlers, since the handlers already emit
JSON and return the numeric exit code. Printing a dispatcher result afterward would
violate the single-object stdout contract.

Verified results: act 0.2.89; Dagger 0.21.11; TypeScript no-emit check passed;
Node 1/1 passed; Python/Redis 1/1 passed; Chromium/app-service 1/1 passed;
command integration tests 4/4 passed. No act job containers were started.

The act container-label exception above is requested by the implementation brief.
SPEC.md was left for its owner because this implementation owns only dagger/, the
two CLI handlers, and this document. The coordinator should record that exception
in SPEC.md's Deviations section if it is not already recorded there.
