#!/usr/bin/env bash
set -euo pipefail
root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
tb="$root/bin/tb"
fixture="$root/cli/test/fixtures/smoke"
if docker container inspect testbed-router >/dev/null 2>&1; then
  echo 'Smoke requires testbed-router to be absent; existing router left untouched.' >&2
  exit 1
fi
scratch="$(mktemp -d)"
export XDG_STATE_HOME="$scratch/state"
export XDG_CONFIG_HOME="$scratch/config"
mkdir -p "$XDG_CONFIG_HOME/testbed"
printf 'reportsDir: %s/reports\n' "$scratch" > "$XDG_CONFIG_HOME/testbed/config.yaml"
cleanup() {
  result=$?
  if [ "$result" -ne 0 ]; then
    for file in "$scratch/up.json" "$scratch/test.json"; do
      [ ! -f "$file" ] || cat "$file" >&2
    done
  fi
  "$tb" -C "$fixture" down --volumes --json > "$scratch/down.json" 2> "$scratch/cleanup.log" || cat "$scratch/cleanup.log" >&2
  "$tb" router down --json >> "$scratch/cleanup.log" 2>&1 || cat "$scratch/cleanup.log" >&2
  rm -rf "$scratch"
}
trap cleanup EXIT
"$tb" -C "$fixture" up --json > "$scratch/up.json"
node - "$scratch/up.json" <<'NODE'
const assert = require('node:assert/strict');
const fs = require('node:fs');
const state = JSON.parse(fs.readFileSync(process.argv[2]));
assert.equal(state.ok, true); assert.equal(state.status, 'running');
assert.equal(Object.keys(state.ports).length, 3);
assert.ok(Object.values(state.ports).every(p => p >= 21000 && p <= 21999));
NODE
"$tb" -C "$fixture" up --json > "$scratch/up-again.json"
node - "$scratch/up.json" "$scratch/up-again.json" <<'NODE'
const assert = require('node:assert/strict'), fs = require('node:fs');
const a = JSON.parse(fs.readFileSync(process.argv[2])), b = JSON.parse(fs.readFileSync(process.argv[3]));
assert.deepEqual(a.ports, b.ports); assert.equal(a.apps.web.pid, b.apps.web.pid);
NODE
web_port="$(node -e 'console.log(JSON.parse(require("fs").readFileSync(process.argv[1])).apps.web.port)' "$scratch/up.json")"
whoami_port="$(node -e 'console.log(JSON.parse(require("fs").readFileSync(process.argv[1])).apps.whoami.port)' "$scratch/up.json")"
host="$(node -e 'console.log(new URL(JSON.parse(require("fs").readFileSync(process.argv[1])).apps.web.url).host)' "$scratch/up.json")"
curl -fsS "http://127.0.0.1:$web_port/" | grep -q testbed-smoke-ok
curl -fsS -H "Host: $host" http://127.0.0.1:8700/ | grep -q testbed-smoke-ok
curl -fsS "http://127.0.0.1:$whoami_port/" | grep -q Hostname:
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
code="$(curl -s -o /dev/null -w '%{http_code}' -H "Host: $host" http://127.0.0.1:8700/)"
[ "$code" = 404 ]
"$tb" router down --json > /dev/null
if docker ps -aq --filter label=dev.testbed.managed=true --filter label=dev.testbed.slug=router | grep -q .; then
  echo 'Router container was not removed' >&2; exit 1
fi
trap - EXIT
rm -rf "$scratch"
printf 'E2E smoke: PASS (idempotent up, routed/direct HTTP, Redis, test reports, down, no containers or allocated ports left)\n'
