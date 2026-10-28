#!/usr/bin/env bash
# End-to-end smoke test. Uses its own temporary state/config/reports AND its own
# router (testbed-router-smoke on 127.0.0.1:21990, admin 21991), so it can run
# while the shared testbed-router (8700/2719) is serving real environments; the
# shared router's live config is compared before and after.
set -euo pipefail
root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
tb="$root/bin/tb"
fixture="$root/cli/test/fixtures/smoke"
router_name=testbed-router-smoke
router_port=21990
router_admin=21991
if docker container inspect "$router_name" >/dev/null 2>&1; then
  echo "Smoke requires $router_name to be absent; existing container left untouched." >&2
  exit 1
fi
scratch="$(mktemp -d)"
export XDG_STATE_HOME="$scratch/state"
export XDG_CONFIG_HOME="$scratch/config"
export SMOKE_SCRATCH="$scratch"
mkdir -p "$XDG_CONFIG_HOME/testbed"
printf 'reportsDir: %s/reports\nrouterName: %s\nrouterPort: %s\nrouterAdminPort: %s\n' "$scratch" "$router_name" "$router_port" "$router_admin" > "$XDG_CONFIG_HOME/testbed/config.yaml"
shared_config() { curl -s --max-time 3 http://127.0.0.1:2719/config/ || true; }
shared_before="$(shared_config)"
# Non-default installations prefix the compose project with a hash of the state root.
project="$(node --input-type=module -e 'import { composeProjectName } from "'"$root"'/cli/src/state.mjs"; console.log(composeProjectName("tb-smoke"))')"
case "$project" in tb-[0-9a-f]*-tb-smoke) ;; *) echo "unexpected compose project $project" >&2; exit 1;; esac
trap_volume="${project}_redis-data"
created_trap=0
cleanup() {
  result=$?
  if [ "$result" -ne 0 ]; then
    for file in "$scratch/up.json" "$scratch/test.json" "$scratch/trap.json"; do
      [ ! -f "$file" ] || cat "$file" >&2
    done
  fi
  "$tb" -C "$fixture" down --volumes --json > "$scratch/down.json" 2> "$scratch/cleanup.log" || cat "$scratch/cleanup.log" >&2
  "$tb" router down --json >> "$scratch/cleanup.log" 2>&1 || cat "$scratch/cleanup.log" >&2
  if [ "$created_trap" = 1 ]; then docker volume rm "$trap_volume" >/dev/null 2>&1 || true; fi
  if [ -f "$scratch/escaped.pid" ]; then kill -9 "$(cat "$scratch/escaped.pid")" 2>/dev/null || true; fi
  rm -rf "$scratch"
}
trap cleanup EXIT

# 1. An unlabelled volume with the name Compose would use must never be adopted
#    (and therefore never deleted by down --volumes).
if docker volume inspect "$trap_volume" >/dev/null 2>&1; then
  echo "Volume $trap_volume already exists; it is not ours, so the smoke cannot run." >&2
  exit 1
fi
docker volume create "$trap_volume" >/dev/null
created_trap=1
if "$tb" -C "$fixture" up --json > "$scratch/trap.json" 2>/dev/null; then
  echo 'tb up adopted an unlabelled volume' >&2; exit 1
fi
grep -q "Refusing to use or remove volume $trap_volume" "$scratch/trap.json"
docker volume inspect "$trap_volume" >/dev/null
# The refused up released its reservation and plain down is not blocked by it.
"$tb" -C "$fixture" status --json > "$scratch/refused-status.json"
node -e 'const s=JSON.parse(require("fs").readFileSync(process.argv[1])); if (s.status !== "stopped" || Object.keys(s.ports||{}).length) { console.error(s); process.exit(1); }' "$scratch/refused-status.json"
"$tb" -C "$fixture" down --json > /dev/null
if "$tb" -C "$fixture" down --volumes --json > /dev/null 2>&1; then echo 'down --volumes accepted a foreign volume' >&2; exit 1; fi
docker volume inspect "$trap_volume" >/dev/null   # still there after down --volumes
docker volume rm "$trap_volume" >/dev/null
created_trap=0
rm -f "$scratch/escaped.pid"

# 2. Normal lifecycle.
"$tb" -C "$fixture" up --json > "$scratch/up.json"
node - "$scratch/up.json" "$router_port" <<'NODE'
const assert = require('node:assert/strict');
const fs = require('node:fs');
const state = JSON.parse(fs.readFileSync(process.argv[2]));
assert.equal(state.ok, true); assert.equal(state.status, 'running');
assert.equal(Object.keys(state.ports).length, 3);
assert.ok(Object.values(state.ports).every(p => p >= 21000 && p <= 21999));
assert.equal(new URL(state.apps.web.url).port, process.argv[3]);
NODE
"$tb" -C "$fixture" up --json > "$scratch/up-again.json"
node - "$scratch/up.json" "$scratch/up-again.json" <<'NODE'
const assert = require('node:assert/strict'), fs = require('node:fs');
const a = JSON.parse(fs.readFileSync(process.argv[2])), b = JSON.parse(fs.readFileSync(process.argv[3]));
assert.deepEqual(a.ports, b.ports); assert.equal(a.apps.web.pid, b.apps.web.pid);
NODE
[ "$(node -e 'console.log(JSON.parse(require("fs").readFileSync(process.argv[1])).composeProject)' "$scratch/up.json")" = "$project" ]
for v in "${project}_redis-data"; do
  [ "$(docker volume inspect -f '{{index .Labels "dev.testbed.managed"}}/{{index .Labels "dev.testbed.slug"}}/{{index .Labels "dev.testbed.installation"}}' "$v")" = "true/tb-smoke/$XDG_STATE_HOME/testbed" ]
done
# Anonymous volumes (whoami's /anon-cache) must not leak past down.
anon_volumes="$(docker ps -q --filter "label=com.docker.compose.project=$project" | xargs docker inspect -f '{{range .Mounts}}{{if eq .Type "volume"}}{{.Name}} {{end}}{{end}}' | tr ' ' '\n' | grep -v '_redis-data$' | grep . || true)"
[ -n "$anon_volumes" ] || { echo 'expected anonymous volumes in the smoke project' >&2; exit 1; }
[ "$(docker network inspect -f '{{index .Labels "dev.testbed.managed"}}/{{index .Labels "dev.testbed.slug"}}' "${project}_default")" = "true/tb-smoke" ]
[ "$(docker inspect -f '{{index .Config.Labels "dev.testbed.installation"}}' "$router_name")" = "$XDG_STATE_HOME/testbed" ]
web_port="$(node -e 'console.log(JSON.parse(require("fs").readFileSync(process.argv[1])).apps.web.port)' "$scratch/up.json")"
whoami_port="$(node -e 'console.log(JSON.parse(require("fs").readFileSync(process.argv[1])).apps.whoami.port)' "$scratch/up.json")"
host="$(node -e 'console.log(new URL(JSON.parse(require("fs").readFileSync(process.argv[1])).apps.web.url).hostname)' "$scratch/up.json")"
curl -fsS "http://127.0.0.1:$web_port/" | grep -q testbed-smoke-ok
curl -fsS -H "Host: $host" "http://127.0.0.1:$router_port/" | grep -q testbed-smoke-ok
curl -fsS "http://127.0.0.1:$whoami_port/" | grep -q Hostname:
escaped="$(cat "$scratch/escaped.pid")"
kill -0 "$escaped"
"$tb" -C "$fixture" test --json > "$scratch/test.json"
node - "$scratch/test.json" <<'NODE'
const fs = require('node:fs'), assert = require('node:assert/strict'), path = require('node:path');
const run = JSON.parse(fs.readFileSync(process.argv[2]));
assert.equal(run.status, 'passed'); assert.equal(run.suites.length, 1);
for (const f of ['run.json', 'smoke/result.json', 'smoke/stdout.log', 'smoke/junit.xml']) assert.ok(fs.existsSync(path.join(run.runDir, f)), f);
NODE
"$tb" -C "$fixture" down --volumes --json > "$scratch/down.json"
node - "$scratch/up.json" "$scratch/down.json" <<'NODE'
const assert = require('node:assert/strict'), fs = require('node:fs'), net = require('node:net'), cp = require('node:child_process');
const up = JSON.parse(fs.readFileSync(process.argv[2])), down = JSON.parse(fs.readFileSync(process.argv[3]));
assert.equal(down.status, 'stopped'); assert.deepEqual(down.ports, {});
const containers = cp.execFileSync('docker', ['ps', '-aq', '--filter', `label=com.docker.compose.project=${up.composeProject}`], {encoding:'utf8'}).trim();
assert.equal(containers, '');
Promise.all(Object.values(up.ports).map(port => new Promise((resolve, reject) => { const server = net.createServer(); server.once('error', reject); server.listen(port, '0.0.0.0', () => server.close(resolve)); }))).catch(e => { console.error(e); process.exitCode = 1; });
NODE
if kill -0 "$escaped" 2>/dev/null && ! grep -q '^[^)]*) Z' "/proc/$escaped/stat" 2>/dev/null; then
  echo "Detached descendant $escaped survived tb down" >&2; exit 1
fi
! docker volume inspect "${project}_redis-data" >/dev/null 2>&1
for v in $anon_volumes; do
  if docker volume inspect "$v" >/dev/null 2>&1; then echo "anonymous volume $v leaked past tb down" >&2; exit 1; fi
done
code="$(curl -s -o /dev/null -w '%{http_code}' -H "Host: $host" "http://127.0.0.1:$router_port/")"
[ "$code" = 404 ]
"$tb" router down --json > /dev/null
if docker ps -aq --filter "name=^${router_name}\$" | grep -q .; then
  echo 'Smoke router container was not removed' >&2; exit 1
fi
shared_after="$(shared_config)"
if [ "$shared_before" != "$shared_after" ]; then
  echo 'Shared testbed-router config changed during the smoke run' >&2; exit 1
fi
trap - EXIT
rm -rf "$scratch"
printf 'E2E smoke: PASS (unlabelled volume refused+kept, refused up released ports, idempotent up, labelled volume/network/router, routed/direct HTTP, Redis, test reports, setsid descendant killed, anonymous volumes removed, down, shared router untouched)\n'
