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
tb ls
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
Global state and lifecycle operations use an exclusive `ports.lock`; routes have
a separate `router.lock`. Both are kernel `flock(2)` locks (util-linux `flock(1)`
locks a descriptor held by the tb process), released automatically when the holder
exits or is killed, so there is no stale-lock recovery and no PID-reuse ambiguity.
Lock files are never deleted; their content only names the current holder.

Host apps run in a transient `systemd-run --user --scope` unit when a user systemd
manager is available (set `TB_NO_SYSTEMD=1` to disable); `tb down` stops the unit,
killing the whole cgroup including `setsid`/double-forked descendants. In every mode
tb also kills all same-user processes carrying the app's inherited
`TB_PROCESS_TOKEN` and verifies none remain; otherwise cleanup fails and the state
(PIDs, ports) is kept. `up` checks every expected Compose service before reusing a
running environment.

Generated Compose files live in `envs/<slug>/.state/` under the state directory:
normalized base config, `compose.override.yml` containing `!reset` for original
names/ports, then `compose.ports.yml` publishing only allocated loopback ports.
Module containers share that project. Every volume and network (including
`default`, always declared explicitly) receives both testbed labels. Before
`compose up` and `compose down`, tb resolves every volume/network name the project
uses and inspects existing ones: anything with that name lacking
`dev.testbed.managed=true` and `dev.testbed.slug=<slug>` is refused (it is neither
adopted nor deleted by `down --volumes`). Module parameter values are `$`-escaped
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
`config.yaml`; the allocator never hands out the router ports. Allocated ports are restricted to 21000–21999,
including when a narrower range is set in user config. Other listeners and
unlabelled Docker resources are never adopted. A shared router persists after
`tb down`; use `tb router down` to remove it once all environments are stopped.

Tests:

```bash
cd /home/dsutton/testbed/cli
node --test
bash test/e2e-smoke.sh
```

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
where live mutation would be unsafe); `test/cli.test.mjs` asserts one JSON object per
`--json` command, `tb test --install` and report-retention safety.
Only Redis is runtime-tested in that smoke; the other module definitions are
validated structurally. Reporting is optional: missing imports or failed report
builds warn while retaining raw result/run JSON. Initial stack detection supplies
common npm/Next/Vite/Python starter commands; review a generated manifest for your
project's actual setup and port flags.
