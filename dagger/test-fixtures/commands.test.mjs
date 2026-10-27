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
function sandbox(tools = ['flock', 'sh', 'cat', 'sleep', 'true', 'mkdir']) {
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

// ---- dagger wrapper, with fake docker/dagger ----
const engineJson = labels => JSON.stringify([{ Config: { Labels: labels }, State: { Running: true } }]);
function daggerBox(labels) {
  const box = sandbox();
  writeFileSync(join(box.dir, 'inspect.json'), engineJson(labels ?? { 'dev.testbed.managed': 'true', 'dev.testbed.slug': 'dagger-engine' }));
  sh(box.bin, 'docker', `case "$1" in
  run) printf '%s\\n' "$@" > "$FAKE_DIR/docker.run"; : > "$FAKE_DIR/created";;
  container) if [ -n "$FAKE_EXISTS" ] || [ -f "$FAKE_DIR/created" ]; then cat "$FAKE_DIR/inspect.json"; else echo 'No such container' >&2; exit 1; fi;;
esac`);
  box.env.FAKE_EXISTS = '1';
  return box;
}
const fakeDagger = (box, code = 0) => sh(box.bin, 'dagger', `[ "$1" = version ] && exit 0\nprintf '%s\\n' "$@" > "$FAKE_DIR/dagger.args"; echo "NOISE-ON-STDOUT"; exit ${code}`);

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
test('dagger: service params are resolved by the CLI and passed as JSON', async () => {
  const box = daggerBox(); fakeDagger(box);
  const dir = tmp();
  writeFileSync(join(dir, 'testbed.yaml'), 'version: 1\nname: p\nservices:\n  postgres: {db: "d-{slug}", user: u, password: "{env.PGPW}"}\ntests:\n  unit: {run: "true"}\n');
  const env = JSON.stringify({ ...box.env, PGPW: 'sekret' }), d = JSON.stringify(dir);
  const code = `import {run} from './cli/src/commands/dagger.mjs'; import {readManifest} from './cli/src/manifest.mjs'; process.exitCode = await run({projectDir: ${d}, manifest: await readManifest(${d}), env: ${env}, argv: ['test'], json: true});`;
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', code], { cwd: repo, encoding: 'utf8', env: { ...process.env, ...JSON.parse(env) } });
  assert.equal(r.status, 0, r.stderr);
  const arg = readFileSync(join(box.dir, 'dagger.args'), 'utf8').split('\n').find(a => a.startsWith('--service-params='));
  const params = JSON.parse(arg.slice('--service-params='.length));
  assert.equal(params.postgres.password, 'sekret');
  assert.equal(params.postgres.db, 'd-p');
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
