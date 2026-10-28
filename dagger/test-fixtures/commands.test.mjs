import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, chmodSync, symlinkSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const repo = fileURLToPath(new URL('../../', import.meta.url));
const fixtures = `${repo}dagger/test-fixtures/`;
const sh = (dir, name, body) => { const f = join(dir, name); writeFileSync(f, `#!/bin/sh\n${body}\n`); chmodSync(f, 0o755); };
const tmp = () => mkdtempSync(join(tmpdir(), 'tb-cmd-test-'));

// Run a command handler in a child node process, as `tb` would, returning exit code and streams.
function invoke(command, projectDir, argv, env = {}, opts = {}) {
  if (!projectDir.startsWith('/')) projectDir = fixtures + projectDir;
  const code = `import {run} from './cli/src/commands/${command}.mjs'; import {readManifest} from './cli/src/manifest.mjs'; const projectDir = ${JSON.stringify(projectDir)}; const manifest = await readManifest(projectDir).catch(() => undefined); process.exitCode = await run({projectDir, manifest, env: ${JSON.stringify(env)}, argv: ${JSON.stringify(argv)}, json: true});`;
  return new Promise(resolve => {
    // Child process env must carry HOME/PATH too: os.homedir() reads the process's own HOME.
    const child = spawn(process.execPath, ['--input-type=module', '-e', code], { cwd: repo, env: { ...process.env, ...env }, ...opts });
    let stdout = '', stderr = '';
    child.stdout.on('data', d => stdout += d); child.stderr.on('data', d => stderr += d);
    child.on('close', status => {
      const lines = stdout.trim().split('\n');
      assert.equal(lines.length, 1, `stdout must be exactly one JSON object: ${stdout}`);
      resolve({ code: status, value: JSON.parse(lines[0]), stderr });
    });
  });
}

// Sandbox: private HOME and XDG_STATE_HOME, PATH containing only chosen tools.
function sandbox(tools = ['flock', 'sh', 'cat', 'sleep', 'true', 'mkdir', 'readlink', 'stat', 'rm', 'dirname', 'mv']) {
  const dir = tmp(), bin = join(dir, 'bin');
  mkdirSync(bin); mkdirSync(join(dir, 'home')); mkdirSync(join(dir, 'state'));
  for (const t of tools) for (const p of ['/usr/bin', '/bin']) if (existsSync(`${p}/${t}`)) { symlinkSync(`${p}/${t}`, join(bin, t)); break; }
  return { dir, bin, env: { PATH: bin, HOME: join(dir, 'home'), XDG_STATE_HOME: join(dir, 'state'), FAKE_DIR: dir } };
}
const project = (workflow) => {
  const dir = tmp(); mkdirSync(join(dir, '.github/workflows'), { recursive: true });
  writeFileSync(join(dir, '.github/workflows/ci.yml'), workflow);
  return dir;
};
const simple = 'name: ci\non: push\njobs:\n  unit:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo hi\n';
const withPort = port => `name: ci\non: push\njobs:\n  unit:\n    runs-on: ubuntu-latest\n    services:\n      db:\n        image: postgres:16\n        ports: ['${port}:5432']\n    steps:\n      - run: echo hi\n`;
const listen = port => new Promise(r => { const s = createServer(); s.listen(port, '127.0.0.1', () => r(s)); });
const fakeAct = (box, code = 0) => sh(box.bin, 'act', `printf '%s\\n' "$@" > "$FAKE_DIR/act.args"; exit ${code}`);

test('ci --list emits one JSON object and lists real workflow', async () => {
  const result = await invoke('ci', 'node', ['--', '--list']);
  assert.equal(result.code, 0);
  assert.deepEqual(result.value, { status: 'passed', exitCode: 0, workflows: ['test.yml'] });
});
test('ci missing workflows fails with actionable JSON error', async () => {
  const result = await invoke('ci', 'python', []);
  assert.equal(result.code, 1);
  assert.match(result.value.error, /No GitHub Actions workflows/);
});
test('ci: missing act binary gives an actionable error', async () => {
  const box = sandbox();
  const result = await invoke('ci', project(simple), [], box.env);
  assert.equal(result.code, 1);
  assert.match(result.value.error, /act is not installed/);
});
test('ci: missing flock binary gives an actionable error', async () => {
  const box = sandbox(['sh', 'true']); fakeAct(box);
  const result = await invoke('ci', project(simple), [], box.env);
  assert.equal(result.code, 1);
  assert.match(result.value.error, /flock is not installed/);
});
test('ci: nonzero act exit is propagated, stdout stays one object', async () => {
  const box = sandbox(); fakeAct(box, 7);
  const result = await invoke('ci', project(simple), [], box.env);
  assert.equal(result.code, 7);
  assert.deepEqual(result.value, { status: 'failed', exitCode: 7, workflows: ['ci.yml'] });
});
test('ci: user arguments are preserved after the safe defaults', async () => {
  const box = sandbox(); fakeAct(box);
  const result = await invoke('ci', project(simple), ['--', '-j', 'unit', 'push', '--env', 'A=b c'], box.env);
  assert.equal(result.code, 0);
  const args = readFileSync(join(box.dir, 'act.args'), 'utf8').split('\n');
  assert.deepEqual(args.slice(-6, -1), ['-j', 'unit', 'push', '--env', 'A=b c']);
  assert.ok(args.includes('--network') && args.includes('--rm') && args.includes('--no-cache-server'));
  const port = Number(args[args.indexOf('--artifact-server-port') + 1]);
  assert.ok(port >= 21000 && port <= 21999);
});
test('ci: --no-wait fails fast naming the holder; lock is kernel-released when the holder dies', async () => {
  const box = sandbox(); fakeAct(box);
  const lock = join(box.env.XDG_STATE_HOME, 'testbed', 'act.lock');
  mkdirSync(join(box.env.XDG_STATE_HOME, 'testbed'), { recursive: true });
  writeFileSync(join(box.env.XDG_STATE_HOME, 'testbed', 'act.lock.info'), JSON.stringify({ pid: 4242, projectDir: '/some/other/project', startedAt: 'then' }));
  const holder = spawn('flock', [lock, 'sleep', '60'], { detached: true, stdio: 'ignore' });
  await new Promise(r => setTimeout(r, 300));
  const dir = project(simple);
  const blocked = await invoke('ci', dir, ['--no-wait'], box.env);
  assert.equal(blocked.code, 1);
  assert.match(blocked.value.error, /act lock held by PID 4242, \/some\/other\/project/);
  assert.equal(existsSync(join(box.dir, 'act.args')), false);
  process.kill(-holder.pid, 'SIGKILL');   // simulate a crash: no cleanup runs
  await new Promise(r => setTimeout(r, 300));
  const freed = await invoke('ci', dir, ['--no-wait'], box.env);
  assert.equal(freed.code, 0, JSON.stringify(freed.value));
});
test('ci: a waiting run proceeds once the holder releases', async () => {
  const box = sandbox(); fakeAct(box);
  const lock = join(box.env.XDG_STATE_HOME, 'testbed', 'act.lock');
  mkdirSync(join(box.env.XDG_STATE_HOME, 'testbed'), { recursive: true });
  const holder = spawn('flock', [lock, 'sleep', '2'], { stdio: 'ignore' });
  await new Promise(r => setTimeout(r, 300));
  const started = Date.now();
  const result = await invoke('ci', project(simple), [], box.env);
  assert.equal(result.code, 0);
  assert.ok(Date.now() - started > 1000, 'should have waited for the holder');
  assert.match(result.stderr, /Waiting for act lock/);
  holder.kill();
});
test('ci: pre-flight refuses a service host port that is already listening', async () => {
  const box = sandbox(); fakeAct(box);
  const server = await listen(21877);
  try {
    const result = await invoke('ci', project(withPort(21877)), [], box.env);
    assert.equal(result.code, 1);
    assert.match(result.value.error, /Host port 21877 is already listening \(.*ci\.yml, job unit, service db\)/);
    assert.equal(existsSync(join(box.dir, 'act.args')), false, 'act must not start');
  } finally { server.close(); }
});
test('ci: pre-flight warns for host ports outside 21000-21999 but proceeds', async () => {
  const box = sandbox(); fakeAct(box);
  const result = await invoke('ci', project(withPort(15999)), [], box.env);
  assert.equal(result.code, 0);
  assert.match(result.stderr, /host port 15999 .* outside 21000/);
});

// ---- pre-flight: scans every job of every workflow, regardless of event / -j ----
const wf = (on, jobs) => `name: x\non: ${on}\njobs:\n${jobs}`;
const jobWithPort = (id, ports, extra = '') => `  ${id}:\n    runs-on: ubuntu-latest\n${extra}    services:\n      db:\n        image: postgres:16\n        ports: ${ports}\n    steps:\n      - run: echo hi\n`;
test('ci: pre-flight sees the e2e job even with -j e2e, another event, and value-taking flags', async () => {
  const box = sandbox(); fakeAct(box);
  const server = await listen(21877);
  try {
    const dir = project(wf('pull_request', jobWithPort('unit', "['21878:5432']") + jobWithPort('e2e', "['21877:5432']")));
    const result = await invoke('ci', dir, ['--', '-j', 'e2e', '-a', 'someone', '--network', 'host', '--container-cap-add', 'NET_ADMIN', '--input-file', 'x'], box.env);
    assert.equal(result.code, 1);
    assert.match(result.value.error, /Host port 21877 is already listening \(\.github\/workflows\/ci\.yml, job e2e, service db\)/);
    assert.equal(existsSync(join(box.dir, 'act.args')), false);
    const noEvent = await invoke('ci', project(wf('workflow_dispatch', jobWithPort('e2e', "['21877:5432']"))), [], box.env);
    assert.equal(noEvent.code, 1);
  } finally { server.close(); }
});
test('ci: pre-flight covers subdirectory workflows, local reusable workflows, -W paths and scalar ports', async () => {
  const box = sandbox(); fakeAct(box);
  const server = await listen(21877);
  try {
    const sub = project(simple); mkdirSync(join(sub, '.github/workflows/nested'), { recursive: true });
    writeFileSync(join(sub, '.github/workflows/nested/n.yml'), wf('push', jobWithPort('n', '"21877:5432"')));   // scalar string
    const r1 = await invoke('ci', sub, [], box.env);
    assert.equal(r1.code, 1); assert.match(r1.value.error, /nested\/n\.yml, job n/);
    const reuse = project(wf('push', '  call:\n    uses: ./ci-lib/r.yml\n')); mkdirSync(join(reuse, 'ci-lib'));
    writeFileSync(join(reuse, 'ci-lib/r.yml'), wf('workflow_call', jobWithPort('inner', "['21877:5432']")));
    const r2 = await invoke('ci', reuse, [], box.env);
    assert.equal(r2.code, 1); assert.match(r2.value.error, /ci-lib\/r\.yml, job inner/);
    const w = project(simple); mkdirSync(join(w, 'other'));
    writeFileSync(join(w, 'other/o.yml'), wf('push', jobWithPort('o', "['21877:5432']")));
    const r3 = await invoke('ci', w, ['--', '-W', 'other/o.yml'], box.env);
    assert.equal(r3.code, 1); assert.match(r3.value.error, /other\/o\.yml, job o/);
  } finally { server.close(); }
});
test('ci: pre-flight refuses ports reserved by tb envs even when not listening, and lists every conflict', async () => {
  const box = sandbox(); fakeAct(box);
  mkdirSync(join(box.env.XDG_STATE_HOME, 'testbed/envs'), { recursive: true });
  writeFileSync(join(box.env.XDG_STATE_HOME, 'testbed/envs/foo.json'), JSON.stringify({ slug: 'foo', ports: { 'services.postgres.main': 21555 } }));
  const dir = project(wf('push', jobWithPort('a', "['21555:5432']") + jobWithPort('b', "['21556-21557:5432']")));
  const server = await listen(21557);
  try {
    const r = await invoke('ci', dir, [], box.env);
    assert.equal(r.code, 1);
    assert.match(r.value.error, /Host port 21555 is reserved by testbed env foo .*job a/);
    assert.match(r.value.error, /Host port 21557 is already listening .*job b/);
  } finally { server.close(); }
});
test('ci: --skip-port-check warns loudly, proceeds, and is not passed to act', async () => {
  const box = sandbox(); fakeAct(box);
  const server = await listen(21877);
  try {
    const r = await invoke('ci', project(withPort(21877)), ['--skip-port-check'], box.env);
    assert.equal(r.code, 0, JSON.stringify(r.value));
    assert.match(r.stderr, /WARNING: --skip-port-check/);
    assert.ok(!readFileSync(join(box.dir, 'act.args'), 'utf8').includes('skip-port-check'));
  } finally { server.close(); }
});

// ---- process control: signals reach act; the lock is held by act itself ----
function startCi(box, dir, argv = []) {
  const code = `import {run} from './cli/src/commands/ci.mjs'; process.exitCode = await run({projectDir: ${JSON.stringify(dir)}, env: {}, argv: ${JSON.stringify(argv)}, json: true});`;
  const child = spawn(process.execPath, ['--input-type=module', '-e', code], { cwd: repo, env: { ...process.env, ...box.env, TB_CI_KILL_GRACE_MS: '700' } });
  const done = new Promise(r => child.on('close', (status, signal) => r({ status, signal })));
  return { child, done };
}
const waitFor = async (f, ms = 8000) => { const end = Date.now() + ms; while (!f()) { if (Date.now() > end) throw new Error('timeout'); await new Promise(r => setTimeout(r, 50)); } };
const alive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };
const sleepingAct = (box, pre = '') => sh(box.bin, 'act', `${pre}echo $$ > "$FAKE_DIR/act.pid.tmp"; for f in /proc/$$/fd/*; do readlink "$f"; done > "$FAKE_DIR/act.fds"; mv "$FAKE_DIR/act.pid.tmp" "$FAKE_DIR/act.pid"; exec sleep 30`);
const lockHeld = lock => spawnSync('flock', ['-n', lock, 'true']).status !== 0;

test('ci: SIGTERM to tb ci stops act', async () => {
  const box = sandbox(); sleepingAct(box);
  const { child, done } = startCi(box, project(simple));
  await waitFor(() => existsSync(join(box.dir, 'act.pid')));
  const actPid = Number(readFileSync(join(box.dir, 'act.pid'), 'utf8'));
  assert.ok(alive(actPid));
  child.kill('SIGTERM');
  await done;
  assert.equal(alive(actPid), false, 'act must be dead after SIGTERM to tb');
});
test('ci: an act that ignores SIGTERM is SIGKILLed after the grace period', async () => {
  const box = sandbox(); sleepingAct(box, "trap '' TERM INT HUP; ");
  const { child, done } = startCi(box, project(simple));
  await waitFor(() => existsSync(join(box.dir, 'act.pid')));
  const actPid = Number(readFileSync(join(box.dir, 'act.pid'), 'utf8'));
  const t = Date.now();
  child.kill('SIGTERM');
  await done;
  assert.equal(alive(actPid), false);
  assert.ok(Date.now() - t >= 600, 'should have waited for the grace period');
});
test('ci: act itself holds the lock descriptor; SIGKILLing the helper keeps the lock until act exits', async () => {
  const box = sandbox(); sleepingAct(box);
  const lock = join(box.env.XDG_STATE_HOME, 'testbed', 'act.lock');
  const { child, done } = startCi(box, project(simple));
  await waitFor(() => existsSync(join(box.dir, 'act.pid')));
  const actPid = Number(readFileSync(join(box.dir, 'act.pid'), 'utf8'));
  assert.ok(readFileSync(join(box.dir, 'act.fds'), 'utf8').split('\n').includes(lock), 'act must hold the lock file open');
  const helper = JSON.parse(readFileSync(join(box.env.XDG_STATE_HOME, 'testbed', 'act.lock.info'), 'utf8')).pid;
  process.kill(helper, 'SIGKILL');                 // e.g. the OOM killer
  await new Promise(r => setTimeout(r, 500));
  assert.ok(alive(actPid), 'act outlives the helper');
  assert.equal(lockHeld(lock), true, 'lock must stay held while act runs');
  process.kill(actPid, 'SIGKILL');
  await waitFor(() => !lockHeld(lock));
  await done;   // tb stays attached to act's stdio until act exits
});

// ---- dagger wrapper, with fake docker/dagger ----
const engineJson = labels => JSON.stringify([{ Config: { Labels: labels }, State: { Running: true } }]);
function daggerBox(labels) {
  const box = sandbox();
  writeFileSync(join(box.dir, 'inspect.json'), engineJson(labels ?? { 'dev.testbed.managed': 'true', 'dev.testbed.slug': 'dagger-engine' }));
  sh(box.bin, 'docker', `printf '%s\\n' "$*" >> "$FAKE_DIR/docker.log"
case "$1" in
  volume) printf '%s\\n' "$@" > "$FAKE_DIR/docker.volume";;
  run) printf '%s\\n' "$@" > "$FAKE_DIR/docker.run"; : > "$FAKE_DIR/created"; if [ -n "$FAKE_RACE" ]; then echo 'Conflict. The container name is already in use' >&2; exit 125; fi;;
  container) if [ -n "$FAKE_EXISTS" ] || [ -f "$FAKE_DIR/created" ]; then cat "$FAKE_DIR/inspect.json"; else echo 'No such container' >&2; exit 1; fi;;
esac`);
  box.env.FAKE_EXISTS = '1';
  return box;
}
const fakeDagger = (box, code = 0, version = 'v0.21.11') => sh(box.bin, 'dagger', `[ "$1" = version ] && { echo "dagger ${version} (image://registry.dagger.io/engine:${version}) linux/amd64"; exit 0; }
printf '%s\\n' "$@" > "$FAKE_DIR/dagger.args"
for a in "$@"; do case "$a" in --service-params=*) f="\${a#*=}"; cat "$f" > "$FAKE_DIR/params.json"; stat -c %a "$f" > "$FAKE_DIR/params.mode"; echo "$f" > "$FAKE_DIR/params.path";; esac; done
echo "NOISE-ON-STDOUT"; exit ${code}`);

test('dagger missing function fails with JSON usage', async () => {
  const result = await invoke('dagger', 'node', []);
  assert.equal(result.code, 1);
  assert.match(result.value.error, /Usage: tb dagger/);
});
test('dagger: missing dagger binary gives an actionable error', async () => {
  const box = daggerBox();
  const result = await invoke('dagger', 'node', ['test'], box.env);
  assert.equal(result.code, 1);
  assert.match(result.value.error, /dagger is not installed/);
});
test('dagger: nonzero exit propagates, args preserved, child stdout kept off stdout', async () => {
  const box = daggerBox(); fakeDagger(box, 5);
  const result = await invoke('dagger', 'node', ['test', '--suite=unit', '--', '--extra', 'a b'], box.env);
  assert.equal(result.code, 5);
  assert.deepEqual(result.value, { status: 'failed', exitCode: 5 });
  assert.match(result.stderr, /NOISE-ON-STDOUT/);
  const args = readFileSync(join(box.dir, 'dagger.args'), 'utf8').split('\n');
  assert.ok(args.includes('call') && args.includes('test') && args.includes('--suite=unit') && args.includes('--extra') && args.includes('a b'));
  assert.ok(args.some(a => a.startsWith('--source=')) && args.some(a => a.startsWith('--preset=') && a.endsWith('presets/playwright/')));
});
test('dagger: lists skipped needs:up suites with how to run them', async () => {
  const box = daggerBox(); fakeDagger(box);
  const result = await invoke('dagger', 'browser', ['test'], box.env);
  assert.match(result.stderr, /Skipped suite 'e2e': needs: up.*tb dagger playwright --suite=e2e/);
});
test('dagger: refuses an existing unlabeled engine without touching it', async () => {
  const box = daggerBox({}); fakeDagger(box);
  const result = await invoke('dagger', 'node', ['test'], box.env);
  assert.equal(result.code, 1);
  assert.match(result.value.error, /not labeled/);
  assert.equal(existsSync(join(box.dir, 'docker.run')), false);
});
test('dagger: provisions a labeled engine when none exists', async () => {
  const box = daggerBox(); delete box.env.FAKE_EXISTS; fakeDagger(box);
  const result = await invoke('dagger', 'node', ['test'], box.env);
  assert.equal(result.code, 0, JSON.stringify(result.value));
  const run = readFileSync(join(box.dir, 'docker.run'), 'utf8');
  assert.match(run, /dev\.testbed\.managed=true/);
  assert.match(run, /dev\.testbed\.slug=dagger-engine/);
});
const runDagger = (box, dir, argv = ['test'], rawManifest) => {
  const env = JSON.stringify({ ...box.env, PGPW: 'sekret' }), d = JSON.stringify(dir);
  const code = `import {run} from './cli/src/commands/dagger.mjs'; import {readManifest} from './cli/src/manifest.mjs'; process.exitCode = await run({projectDir: ${d}, manifest: ${rawManifest ? JSON.stringify(rawManifest) : `await readManifest(${d})`}, env: ${env}, argv: ${JSON.stringify(argv)}, json: true});`;
  return spawnSync(process.execPath, ['--input-type=module', '-e', code], { cwd: repo, encoding: 'utf8', env: { ...process.env, ...JSON.parse(env) } });
};
const manifestDir = yaml => { const dir = tmp(); writeFileSync(join(dir, 'testbed.yaml'), yaml); return dir; };
test('dagger: service params are resolved by the CLI and passed in a private temp file, not on the command line', async () => {
  const box = daggerBox(); fakeDagger(box);
  const dir = manifestDir('version: 1\nname: p\nservices:\n  postgres: {db: "d-{slug}", user: u, password: "{env.PGPW}"}\ntests:\n  unit: {run: "true"}\n');
  const r = runDagger(box, dir);
  assert.equal(r.status, 0, r.stderr);
  const argsText = readFileSync(join(box.dir, 'dagger.args'), 'utf8');
  assert.ok(!argsText.includes('sekret'), 'password must not appear in argv');
  const params = JSON.parse(readFileSync(join(box.dir, 'params.json'), 'utf8'));
  assert.equal(params.postgres.password, 'sekret');
  assert.equal(params.postgres.db, 'd-p');
  assert.equal(readFileSync(join(box.dir, 'params.mode'), 'utf8').trim(), '600');
  assert.equal(existsSync(readFileSync(join(box.dir, 'params.path'), 'utf8').trim()), false, 'temp file deleted afterwards');
});
// Isolated fake binaries exercise cancellation without contacting Docker or Dagger.
function cancellableDagger(box, { stubborn = false, descendant = false } = {}) {
  const file = join(box.bin, 'dagger');
  writeFileSync(file, `#!${process.execPath}
const fs = require('node:fs');
if (process.argv[2] === 'version') { console.log('dagger v0.21.11'); process.exit(0); }
const dir = process.env.FAKE_DIR;
for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(signal, () => {
  fs.writeFileSync(dir + '/received', signal);
  ${stubborn ? '' : 'process.exit(0);'}
});
${descendant ? `const {spawn} = require('node:child_process');
spawn(process.execPath, ['-e', "const fs = require('node:fs'); for (const s of ['SIGTERM','SIGINT','SIGHUP']) process.on(s, () => {}); fs.writeFileSync(process.env.FAKE_DIR + '/descendant.pid', String(process.pid)); setInterval(() => {}, 1000);"], {stdio: 'ignore'});` : ''}
const params = process.argv.find(a => a.startsWith('--service-params='));
fs.writeFileSync(dir + '/params.path', params.slice('--service-params='.length));
fs.writeFileSync(dir + '/dagger.pid', String(process.pid));
setInterval(() => {}, 1000);
`);
  chmodSync(file, 0o755);
}
function startDagger(box, setupPhase) {
  const code = `
import fs from 'node:fs/promises';
import {syncBuiltinESMExports} from 'node:module';
${setupPhase ? `const original = fs.${setupPhase}; fs.${setupPhase} = async (...args) => {
  const result = await original(...args);
  if (String(args[0]).includes('tb-dagger-')) {
    await fs.writeFile(process.env.FAKE_DIR + '/setup.path', ${setupPhase === 'mkdtemp' ? 'result' : 'args[0]'});
    process.kill(process.pid, 'SIGTERM');
    await new Promise(r => setTimeout(r, 50));
  }
  return result;
}; syncBuiltinESMExports();` : ''}
const signals = ['SIGTERM', 'SIGINT', 'SIGHUP'];
const before = signals.map(s => process.listenerCount(s));
const {run} = await import('./cli/src/commands/dagger.mjs');
process.exitCode = await run({projectDir: ${JSON.stringify(fixtures + 'node')}, manifest: {name: 'cancel', services: {postgres: {}}}, argv: ['test'], json: true});
if (signals.some((s, i) => process.listenerCount(s) !== before[i])) throw new Error('Signal listener leak');
`;
  const child = spawn(process.execPath, ['--input-type=module', '-e', code], {
    cwd: repo, env: { ...process.env, ...box.env, TMPDIR: box.dir, TB_DAGGER_KILL_GRACE_MS: '300' },
  });
  let stdout = '', stderr = '';
  child.stdout.on('data', d => stdout += d); child.stderr.on('data', d => stderr += d);
  const done = new Promise(resolve => child.on('close', (status, signal) => resolve({ status, signal, stdout, stderr })));
  return { child, done };
}
// A killed orphan can briefly remain a zombie until the system reaper collects it.
const running = pid => {
  try { return readFileSync(`/proc/${pid}/stat`, 'utf8').split(') ')[1][0] !== 'Z'; }
  catch { return false; }
};
for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) {
  test(`dagger: ${signal} reaches the child, removes secrets, and cannot report success`, { timeout: 8000 }, async () => {
    const box = daggerBox(); cancellableDagger(box);
    const {child, done} = startDagger(box);
    try {
      await waitFor(() => existsSync(join(box.dir, 'dagger.pid')));
      const pid = Number(readFileSync(join(box.dir, 'dagger.pid'), 'utf8'));
      const params = readFileSync(join(box.dir, 'params.path'), 'utf8');
      assert.ok(existsSync(params));
      child.kill(signal);
      const result = await done;
      assert.equal(result.signal, null);
      assert.equal(result.status, {SIGTERM: 143, SIGINT: 130, SIGHUP: 129}[signal], result.stderr);
      assert.deepEqual(JSON.parse(result.stdout), {status: 'failed', exitCode: result.status});
      assert.equal(readFileSync(join(box.dir, 'received'), 'utf8'), signal);
      assert.equal(running(pid), false);
      assert.equal(existsSync(params), false);
    } finally {
      child.kill('SIGKILL');
      if (existsSync(join(box.dir, 'dagger.pid'))) try { process.kill(-Number(readFileSync(join(box.dir, 'dagger.pid'), 'utf8')), 'SIGKILL'); } catch {}
      await done;
      rmSync(box.dir, {recursive: true, force: true});
    }
  });
}
for (const descendant of [false, true]) {
  test(`dagger: cancellation kills stubborn ${descendant ? 'descendants after their leader exits' : 'children'} within a bounded grace period`, { timeout: 8000 }, async () => {
    const box = daggerBox(); cancellableDagger(box, {stubborn: !descendant, descendant});
    const {child, done} = startDagger(box);
    try {
      await waitFor(() => existsSync(join(box.dir, descendant ? 'descendant.pid' : 'dagger.pid')));
      const pid = Number(readFileSync(join(box.dir, descendant ? 'descendant.pid' : 'dagger.pid'), 'utf8'));
      const params = readFileSync(join(box.dir, 'params.path'), 'utf8');
      const started = Date.now();
      child.kill('SIGTERM');
      const result = await done;
      assert.equal(result.status, 143, result.stderr);
      assert.deepEqual(JSON.parse(result.stdout), {status: 'failed', exitCode: 143});
      assert.ok(Date.now() - started >= 250);
      assert.ok(Date.now() - started < 3000);
      await waitFor(() => !running(pid));
      assert.equal(existsSync(params), false);
    } finally {
      child.kill('SIGKILL');
      if (existsSync(join(box.dir, 'dagger.pid'))) try { process.kill(-Number(readFileSync(join(box.dir, 'dagger.pid'), 'utf8')), 'SIGKILL'); } catch {}
      await done;
      rmSync(box.dir, {recursive: true, force: true});
    }
  });
}
for (const phase of ['mkdtemp', 'writeFile']) {
  test(`dagger: cancellation during ${phase} cleans up without starting the child`, { timeout: 8000 }, async () => {
    const box = daggerBox(); cancellableDagger(box);
    const {child, done} = startDagger(box, phase);
    try {
      const result = await done;
      assert.equal(result.status, 143, result.stderr);
      assert.deepEqual(JSON.parse(result.stdout), {status: 'failed', exitCode: 143});
      assert.equal(existsSync(readFileSync(join(box.dir, 'setup.path'), 'utf8')), false);
      assert.equal(existsSync(join(box.dir, 'dagger.pid')), false);
    } finally {
      child.kill('SIGKILL'); await done;
      rmSync(box.dir, {recursive: true, force: true});
    }
  });
}

test('dagger: unsupported service modules are skipped with a warning instead of failing the project', async () => {
  const box = daggerBox(); fakeDagger(box);
  const dir = manifestDir('version: 1\nname: p\nservices:\n  postgres: {}\n  mailpit: {}\ntests:\n  unit: {run: "true"}\n');
  const r = runDagger(box, dir);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /service module 'mailpit' is not supported by tb dagger/);
  const params = JSON.parse(readFileSync(join(box.dir, 'params.json'), 'utf8'));
  assert.deepEqual(Object.keys(params), ['postgres']);
});
test('dagger: provisioning creates a labeled volume; a concurrent first run is tolerated', async () => {
  const box = daggerBox(); delete box.env.FAKE_EXISTS; box.env.FAKE_RACE = '1'; fakeDagger(box);
  const result = await invoke('dagger', 'node', ['test'], box.env);
  assert.equal(result.code, 0, JSON.stringify(result.value));
  const vol = readFileSync(join(box.dir, 'docker.volume'), 'utf8');
  assert.match(vol, /dev\.testbed\.managed=true/); assert.match(vol, /testbed-dagger-engine-0\.21\.11/);
  assert.match(result.stderr, /created concurrently/);
});
test('dagger: a CLI/engine version mismatch is reported clearly before anything is touched', async () => {
  const box = daggerBox(); fakeDagger(box, 0, 'v0.20.0');
  const result = await invoke('dagger', 'node', ['test'], box.env);
  assert.equal(result.code, 1);
  assert.match(result.value.error, /dagger CLI v0\.20\.0 does not match .* v0\.21\.11/);
  assert.equal(existsSync(join(box.dir, 'docker.log')), false);
});
test('dagger: dagger.include passes the unfiltered tree via --full-source', async () => {
  const box = daggerBox(); fakeDagger(box);
  const dir = manifestDir('version: 1\nname: p\ndagger: {include: [".git"]}\ntests:\n  unit: {run: "true"}\n');
  // manifest.mjs does not yet accept dagger.include (see hand-off notes), so hand the parsed manifest in directly
  const r = runDagger(box, dir, ['test'], { version: 1, name: 'p', dagger: { include: ['.git'] }, tests: { unit: { run: 'true' } } });
  assert.equal(r.status, 0, r.stderr);
  assert.ok(readFileSync(join(box.dir, 'dagger.args'), 'utf8').split('\n').includes(`--full-source=${dir}`));
});

// ---- real Dagger: source filtering ----
const hasDagger = existsSync(`${process.env.HOME}/.local/bin/dagger`);
test('dagger module never exposes secrets in the source', { skip: !hasDagger, timeout: 300000 }, () => {
  const dir = tmp();
  const files = { 'package.json': '{"name":"s","private":true}', '.env': 'S=1', 'sub/.env.local': 'S=2', '.env.example': 'ok=1', 'venv/x': '1', '.venv/x': '1', 'node_modules/x/y': '1', 'uploads/u': '1', 'data/d': '1', '.git/config': '1', 'keep.txt': '1' };
  for (const [f, c] of Object.entries(files)) { mkdirSync(join(dir, f, '..'), { recursive: true }); writeFileSync(join(dir, f), c); }
  const check = 'test -e keep.txt && test -e .env.example && ! test -e .env && ! test -e sub/.env.local && ! test -e venv && ! test -e .venv && ! test -e node_modules && ! test -e .git && ! test -e uploads && ! test -e data && echo FILTER-OK';
  writeFileSync(join(dir, 'testbed.yaml'), `version: 1\nname: secrets\ndagger: {ignore: [uploads, data]}\ntests:\n  unit: {run: "${check}", install: "true"}\n`);
  const r = spawnSync(`${process.env.HOME}/.local/bin/dagger`, ['-m', `${repo}dagger`, 'call', 'test', `--source=${dir}`], { encoding: 'utf8', env: { ...process.env, DAGGER_NO_NAG: '1' } });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /FILTER-OK/);
  rmSync(dir, { recursive: true, force: true });
});

// ---- install detection (pure TypeScript module, type-stripped by node) ----
test('install detection: image versions, local.txt, mixed Node/Python directories', async () => {
  const { installPlan, versionTag } = await import('../src/install.ts');
  assert.equal(versionTag('v20.11.0\n'), '20.11.0'); assert.equal(versionTag('lts/*'), undefined); assert.equal(versionTag('# c\n3.11\n'), '3.11');
  const py = installPlan({ files: ['requirements.txt'], versionFiles: { pythonVersion: '3.11.4\n' } });
  assert.equal(py.image, 'python:3.11.4');
  assert.equal(installPlan({ files: ['package.json'], packageJson: '{}', versionFiles: { nvmrc: 'v20' } }).image, 'node:20');
  assert.equal(installPlan({ files: ['package.json'], packageJson: '{}', versionFiles: { nodeVersion: 'lts/iron' } }).image, 'node:22');
  assert.match(installPlan({ files: ['requirements/'], requirements: ['local.txt'] }).command, /requirements\/local\.txt/);
  assert.equal(installPlan({ files: ['requirements.txt'] }, undefined, 'python:3.10').image, 'python:3.10');
  const both = { files: ['package.json', 'requirements.txt'], packageJson: '{}' };
  assert.equal(installPlan({ ...both, run: 'pytest -q' }).stack, 'python');
  assert.equal(installPlan({ ...both, run: 'python manage.py test' }).stack, 'python');
  assert.equal(installPlan({ ...both, run: 'npm test' }).stack, 'node');
  const dflt = installPlan({ ...both, run: './run-tests.sh' });
  assert.equal(dflt.stack, 'python'); assert.ok(dflt.notes.some(n => /chose Python because a Python lockfile\/requirements/.test(n)));
  assert.equal(installPlan({ files: ['package.json', 'pyproject.toml'], packageJson: '{}', run: 'x' }).stack, 'node');
});

// ---- real Dagger: unsupported modules, suite image:, dagger.include ----
test('dagger module: mailpit is skipped, suite image: and dagger.include work', { skip: !hasDagger, timeout: 600000 }, () => {
  const dir = tmp();
  const files = { 'package.json': '{"name":"m","private":true}', '.env': 'S=1', '.env.test': 'T=1', 'dist/x.js': '1', 'keep.txt': '1' };
  for (const [f, c] of Object.entries(files)) { mkdirSync(join(dir, f, '..'), { recursive: true }); writeFileSync(join(dir, f), c); }
  const checkA = 'test -f /etc/alpine-release && test -e .env.test && test -e dist/x.js && ! test -e .env && ! test -e .git/nothing && echo INCLUDE-OK';
  writeFileSync(join(dir, 'testbed.yaml'), `version: 1\nname: mm\nservices:\n  mailpit: {}\ndagger: {include: ["dist", "**/.env.test"]}\ntests:\n  a: {run: "${checkA}", install: "true", image: "node:22-alpine"}\n  b: {run: "true", install: "true", env: {MAIL: "{services.mailpit.url}"}}\n`);
  const call = suite => spawnSync(`${process.env.HOME}/.local/bin/dagger`, ['-m', `${repo}dagger`, 'call', 'test', `--source=${dir}`, `--full-source=${dir}`, `--suite=${suite}`], { encoding: 'utf8', env: { ...process.env, DAGGER_NO_NAG: '1' } });
  const a = call('a');
  assert.equal(a.status, 0, a.stdout + a.stderr);
  assert.match(a.stdout, /INCLUDE-OK/); assert.match(a.stdout, /warning: service module 'mailpit' is not supported/);
  assert.match(a.stdout, /Using image node:22-alpine \(image override\)/);
  const b = call('b');
  assert.notEqual(b.status, 0);
  assert.match(b.stdout + b.stderr, /references service module 'mailpit', which the Dagger module does not support/);
  const noFull = spawnSync(`${process.env.HOME}/.local/bin/dagger`, ['-m', `${repo}dagger`, 'call', 'test', `--source=${dir}`, '--suite=a'], { encoding: 'utf8', env: { ...process.env, DAGGER_NO_NAG: '1' } });
  assert.match(noFull.stdout + noFull.stderr, /pass --full-source/);
  rmSync(dir, { recursive: true, force: true });
});
