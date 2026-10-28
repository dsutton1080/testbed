# MongoDB module

The default `mongo: {}` remains a standalone MongoDB 7 server. Opt into
transactions (including Prisma's MongoDB writes) with:

```yaml
services:
  mongo:
    db: portfolio
    replicaSet: rs0
```

`replicaSet` defaults to an empty string. Names accept letters, digits, `_`, and
`-`. The stock image entrypoint still prepares permissions and drops privileges.
The healthcheck initiates a single-node set only for `NotYetInitialized` (code
94), then waits for a writable primary; subsequent checks/restarts do not reset
its configuration or data. To switch an existing standalone volume into replica
mode, stop it and bring it back with the parameter enabled.

The advertised member is `mongo:27017`, which is stable on the isolated Compose
network. The host-facing output is
`mongodb://127.0.0.1:<allocated port>/<db>?directConnection=true`. The query option
is necessary: a host client must stay on the published loopback port rather than
try to discover the container-only member hostname. Both output URLs include
this option, which is also valid for standalone servers. Do not strip it from
host Prisma connection strings. No authentication is configured; published ports
remain loopback-only as enforced by the CLI.

Verified during portfolio onboarding on 2026-10-27:

- A temporary `mongo: {}` manifest started healthy; `db.hello()` had no `setName`
  and `db.adminCommand({ping: 1})` returned `ok: 1`.
- A host Prisma client using the standalone URL successfully ran
  `$runCommandRaw({ping: 1})`.
- `replicaSet: rs0` started healthy; host `prisma db push` created collections and
  a unique index, and `scripts/seed-admin.mjs` performed a transactional upsert.
- The portfolio browser suite signed in with the seeded administrator.

Only operate on containers labelled `dev.testbed.managed=true`; allocate host
ports through `tb` in 21000–21999. Clean up fixtures with `tb down --volumes`.
