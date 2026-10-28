# Testbed CLI

Requires Node 22+, Docker, Compose >=2.24 (`!reset` support), and Bash on Linux.
Install the only dependency with `npm ci --prefix /home/dsutton/testbed/cli`.
`bin/tb` resolves its own symlink before starting the ESM entry point;
`~/.local/bin/tb` points to that shim.

```
tb init
tb -C /path/to/project up --json
tb url [app] [--direct]
tb env [--shell]
tb exec -- command arg
tb logs [app-or-module] [-f]
tb test [suite...] [--install]
tb report [--open]
tb status
tb ls [--project] [--running]
tb down [--volumes]
tb gc
tb doctor
tb router up|down|reload
tb ci -- [act arguments]
tb dagger <function> [arguments]
```

All commands accept `-C <dir>` and `--json` before or after the command. Arguments
after `--` are passed through literally. JSON stdout contains one object; build,
pull, reporting and adapter diagnostics go to stderr. CI and Dagger adapters live
in `src/commands/{ci,dagger}.mjs` and export `run({projectDir,manifest,env,argv,json})`.
A missing adapter produces an explicit installation error.

Environment JSON includes `slug`, `composeProject`, reserved `ports`, `apps`,
module `services` outputs and lifecycle status. App records include routed `url`,
`directUrl`, port, log path and, for host processes, PID and Linux process identity.
The global `ports.lock` is held only for the maxEnvs check, port allocation and
persisting the reservation; each environment's lifecycle (`up`, `down`, `test`)
holds `locks/<slug>.lock`, so one slug's operations serialize while different
slugs build and start in parallel. Routes have a separate `router.lock`. All are
kernel `flock(2)` locks (util-linux `flock(1)`
locks a descriptor held by the tb process), released automatically when the holder
exits or is killed, so there is no stale-lock recovery and no PID-reuse ambiguity.
Lock files are never deleted; their content only names the current holder.

Host apps run in a transient `systemd-run --user --scope` unit when a user systemd
manager is available (set `TB_NO_SYSTEMD=1` to disable); `tb down` stops the unit,
killing the whole cgroup including `setsid`/double-forked descendants. Sessions
without `XDG_RUNTIME_DIR`/`DBUS_SESSION_BUS_ADDRESS` (common for agents) get them
from `/run/user/$UID/bus`; if `systemctl` still cannot reach the bus, tb kills the
recorded scope cgroup directly and only warns when nothing is left. In every mode tb
also kills same-user processes carrying the app's inherited `TB_PROCESS_TOKEN`,
members of the supervisor's session (while it lives) and their descendants by
parent PID, and verifies none remain; otherwise cleanup fails and the state (PIDs,
ports) is kept. Without systemd, a process that drops the token (`env -i`), calls
`setsid` and outlives its parent cannot be attributed (see SPEC Deviations).
`up` waits until every expected Compose service is running (and healthy when it
has a healthcheck; one-shot services may exit 0) before reporting success, and
checks the same before reusing a running environment. Stale state from a dead
session is cleaned up with a notice and reported as `"recovered": true`.

Generated Compose files live in `envs/<slug>/.state/` under the state directory:
normalized base config, `compose.override.yml` containing `!reset` for original
names/ports, then `compose.ports.yml` publishing only allocated loopback ports.
Module containers share that project. Every container, volume and network
(including `default`, always declared explicitly) receives the testbed labels
`dev.testbed.managed=true`, `dev.testbed.slug=<slug>` and
`dev.testbed.installation=<stateRoot>`. Non-default installations (any other
`XDG_STATE_HOME`) use Compose project `tb-<hash8>-<slug>`. Before `compose up` and
`compose down`, tb inspects the project's containers/networks/volumes and every
volume/network name the project resolves to: anything lacking those labels (a
missing installation label is tolerated only by the default installation) is
refused, neither adopted nor deleted. Plain `down` checks only containers and
networks (it never removes named volumes), so a foreign same-name volume blocks
only `up` and `down --volumes`; a refused `up` releases its port reservation.
`down` runs `compose rm --force --stop --volumes` (removing anonymous volumes such as
`/app/node_modules`) before `compose down`. Empty root-owned mountpoints that Docker
created in the project for anonymous volumes under a bind mount are removed with a
labelled `alpine` helper running `rmdir` (only paths that did not exist before the
env was first created). `compose.serviceEnv` adds per-service container
environment; `compose.env` only feeds interpolation. Module parameter values are `$`-escaped
so Compose does not interpolate them. Containers named `dagger-engine*` are never
stopped or removed by `down`, `gc` or `router down`; `tb doctor` reports them.

Exposed compose services accept `port` or `{ port, health }`; see SPEC.md.
Explicit network/volume names become project-scoped; external resources and
`network_mode` are rejected. Proxy auto-discovery labels for Traefik, Caddy and
Coolify are removed from copied service definitions. Project files stay untouched.
These Compose restrictions are recorded in SPEC.md's Deviations section.

The router uses localhost ports 8700 (HTTP) and 2719 (Caddy admin); generated
routes preserve WebSocket upgrades. A router belongs to one installation (state
directory), recorded as label `dev.testbed.installation`; tb refuses to reload or
remove a router owned by another installation (env cleanup skips it). A separate
installation (e.g. temporary `XDG_STATE_HOME`) must set `routerName`
(`testbed-router-<suffix>`), `routerPort` and `routerAdminPort` (21000–21999) in its
`config.yaml` (tb refuses to run otherwise); the allocator never hands out the router
ports, nor ports reserved in the default installation's state. The router is started
only for environments with apps (a services-only env never needs it). Allocated ports are restricted to 21000–21999,
including when a narrower range is set in user config. Other listeners and
unlabelled Docker resources are never adopted. A shared router persists after
`tb down`; use `tb router down` to remove it once all environments are stopped.

Tests:

```bash
cd /home/dsutton/testbed/cli
node --test
bash test/e2e-smoke.sh
```

Test/exec env: URL variables (`TB_BASE_URL*`, `TB_<APP>_URL`, `TB_SERVICE_*_URL`)
are injected only while the env runs; `TB_ENV_RUNNING` is `1` or `0`. `tb doctor -C
<dir>` runs `presets/playwright/check-drift.sh` when `<dir>/vendor/testbed-playwright`
exists and reports drift as a warning.

The unit tests include a real Compose config merge (no containers started) and
parallel allocator subprocesses. The E2E fixture starts a Python host process,
Redis and `traefik/whoami`, tests router/direct HTTP, injected variables and report
artifacts, then verifies cleanup. It uses isolated temporary config/state/reports
and its own router (`testbed-router-smoke`, 127.0.0.1:21990, admin 21991), so it
runs while the shared router serves real environments and asserts the shared
router's config is unchanged. It also verifies an unlabelled same-name volume is
refused and survives `down --volumes`, and that a `setsid` descendant of a host app
is killed. `test/safety.test.mjs` covers locks, ownership, router identity, process
cleanup, escaping and health checks (a fake `docker` in `test/fixtures/bin` stands in
where live mutation would be unsafe); `test/round2.test.mjs` covers installation isolation (fake and live A/B), the user-bus
and systemd-scope paths, fallback attribution, postgres 16/18 (live when the images
are present locally), anonymous-volume and mountpoint cleanup, refused-up recovery,
lock parallelism, service readiness, serviceEnv, ls/status/down output and env
injection. `test/cli.test.mjs` asserts one JSON object per
`--json` command, `tb test --install` and report-retention safety.
Only Redis is runtime-tested in that smoke; the other module definitions are
validated structurally. Reporting is optional: missing imports or failed report
builds warn while retaining raw result/run JSON. Initial stack detection supplies
common npm/Next/Vite/Python starter commands; review a generated manifest for your
project's actual setup and port flags.
