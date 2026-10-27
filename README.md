# testbed

A shared local test environment for every project on this machine. A project opts in
with one `testbed.yaml`; `tb` then gives each project + worktree an isolated environment
(own Compose project, ports, databases, and `http://<slug>.localhost:8700` URL), runs its
test suites, and collects results in one dashboard.

```bash
cd ~/code/<project>
tb init           # writes a starter testbed.yaml
tb up             # start services + apps, print URLs
tb test           # run every suite → reports/runs/<slug>/<runId>/summary.html
tb report --open  # cross-project dashboard
tb down
```

| Piece | Where | Built on |
|---|---|---|
| CLI | `cli/`, `bin/tb` | Node 22, Docker Compose |
| Router (`*.localhost:8700`) | `router/` | Caddy |
| Service modules | `modules/` | postgres, redis, mongo, mailpit, wiremock, minio, k6 |
| UI test preset | `presets/playwright/` | Playwright, axe-core, allure-playwright |
| Reports | `reporting/`, `reports/` | Allure 3 + self-contained summaries |
| CI parity | `dagger/`, `tb ci` | Dagger, act |
| Agent skill | `skills/testbed/` | linked into `~/.claude/skills` and `~/.codex/skills` |

Toolchains per project come from `.mise.toml` when present (`mise` is installed).

Docs: [SPEC.md](SPEC.md) (contract), [docs/onboarding.md](docs/onboarding.md),
[docs/t3.md](docs/t3.md), [docs/ci-parity.md](docs/ci-parity.md).

Machine rules: router binds `127.0.0.1:8700` only (Coolify owns 80/443); allocated ports are
21000–21999; at most 4 envs run at once; tb only touches containers labelled
`dev.testbed.managed=true`.
