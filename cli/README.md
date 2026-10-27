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
tb test [suite...]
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
a separate `router.lock`. Stale PID lock recovery is serialized. Processes inherit
a unique token, allowing cleanup of a process group after its original leader has
exited without signalling a reused PID. `up` checks every expected Compose service
before reusing a running environment.

Generated Compose files live in `envs/<slug>/.state/` under the state directory:
normalized base config, `compose.override.yml` containing `!reset` for original
names/ports, then `compose.ports.yml` publishing only allocated loopback ports.
Module containers share that project. Named resources receive both testbed labels.
Explicit network/volume names become project-scoped; external resources and
`network_mode` are rejected. Proxy auto-discovery labels for Traefik, Caddy and
Coolify are removed from copied service definitions. Project files stay untouched.
These Compose restrictions are recorded in SPEC.md's Deviations section.

The router uses localhost ports 8700 (HTTP) and 2719 (Caddy admin); generated
routes preserve WebSocket upgrades. Allocated ports are restricted to 21000–21999,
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
artifacts, then verifies cleanup. It uses isolated temporary config/state/reports,
refuses to replace an already present `testbed-router`, and removes its router.
Only Redis is runtime-tested in that smoke; the other module definitions are
validated structurally. Reporting is optional: missing imports or failed report
builds warn while retaining raw result/run JSON. Initial stack detection supplies
common npm/Next/Vite/Python starter commands; review a generated manifest for your
project's actual setup and port flags.
