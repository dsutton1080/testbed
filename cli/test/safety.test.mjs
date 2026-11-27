// Regression tests for the resource-ownership, locking, router-identity,
// process-cleanup, interpolation and health-check review findings.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { parse, stringify } from 'yaml';
import { command } from '../src/util.mjs';
import { withLock, config } from '../src/state.mjs';
import { assertResourcesOwned, composeDown, composeUp, prepareCompose, assertNotProtected, composeHealthCheck } from '../src/compose.mjs';
import { routerOwnership, routerAction } from '../src/router.mjs';
import { startApp, stopApp, waitHealth, processStart, systemdAvailable } from '../src/runner.mjs';
import { loadModules, materializeModules } from '../src/modules.mjs';
import { validateManifest } from '../src/manifest.mjs';

const FAKE_BIN = fileURLToPath(new URL('./fixtures/bin', import.meta.url));
const stateUrl = new URL('../src/state.mjs', import.meta.url).href;
// Resource labels as tb writes them: slug + installation (state root). The
// installation is only known once isolated() has set XDG_STATE_HOME, so
// scenarios may be functions of the state root.
const labels = (slug, root) => ({ 'dev.testbed.managed': 'true', 'dev.testbed.slug': slug, ...(root ? { 'dev.testbed.installation': root } : {}) });

async function tempdir(prefix) { return fs.mkdtemp(path.join(os.tmpdir(), prefix)); }
// Run fn with isolated state/config dirs and, optionally, a fake docker on PATH.
async function isolated(fn, { scenario, cfg } = {}) {
  const dir = await tempdir('tb-safety-');
  const saved = { ...process.env };
  process.env.XDG_STATE_HOME = path.join(dir, 'state');
  process.env.XDG_CONFIG_HOME = path.join(dir, 'config');
  await fs.mkdir(path.join(dir, 'config/testbed'), { recursive: true });
  await fs.writeFile(path.join(dir, 'config/testbed/config.yaml'), stringify({ routerName: 'testbed-router-unit', routerPort: 21994, routerAdminPort: 21995, reportsDir: path.join(dir, 'reports'), ...cfg }));
  const log = path.join(dir, 'docker.log');
  if (scenario) {
    if (typeof scenario === 'function') scenario = scenario(path.join(dir, 'state/testbed'));
    await fs.writeFile(path.join(dir, 'scenario.json'), JSON.stringify(scenario));
    await fs.writeFile(log, '');
    Object.assign(process.env, { PATH: `${FAKE_BIN}:${process.env.PATH}`, FAKE_DOCKER_SCENARIO: path.join(dir, 'scenario.json'), FAKE_DOCKER_LOG: log });
  }
  const calls = async () => (await fs.readFile(log, 'utf8')).trim().split('\n').filter(Boolean).map(l => JSON.parse(l));
  try { return await fn({ dir, calls }); }
  finally { for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k]; Object.assign(process.env, saved); await fs.rm(dir, { recursive: true, force: true }); }
}
const lockWorker = body => `import { withLock } from ${JSON.stringify(stateUrl)}; import fs from 'node:fs/promises'; ${body}`;
const node = (code, env, args = []) => command(process.execPath, ['--input-type=module', '-e', code, ...args], { env: { ...process.env, ...env }, allowFailure: true });

// ---- Findings 2 + 8: kernel-released locks ----------------------------------
test('lock: contenders never overlap in the critical section', async () => {
  const dir = await tempdir('tb-lock-excl-');
  const worker = lockWorker(`await withLock(async () => { const h = await fs.open(process.argv[1], 'wx'); await new Promise(r => setTimeout(r, 15)); await h.close(); await fs.unlink(process.argv[1]); });`);
  try {
    const results = await Promise.all(Array.from({ length: 12 }, () => node(worker, { XDG_STATE_HOME: dir }, [path.join(dir, 'inside')])));
    for (const r of results) assert.equal(r.code, 0, r.stderr);
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});
test('lock: a SIGKILLed holder releases the lock immediately (no stale lock, no PID reuse)', async () => {
  const dir = await tempdir('tb-lock-kill-');
  const holder = spawn(process.execPath, ['--input-type=module', '-e', lockWorker(`await withLock(async () => { console.log('held'); await new Promise(r => setTimeout(r, 60000)); });`)], { env: { ...process.env, XDG_STATE_HOME: dir }, stdio: ['ignore', 'pipe', 'inherit'] });
  try {
    await new Promise(resolve => holder.stdout.on('data', d => d.toString().includes('held') && resolve()));
    const saved = process.env.XDG_STATE_HOME; process.env.XDG_STATE_HOME = dir;
    try {
      await assert.rejects(withLock(async () => {}, 'ports.lock', { wait: false }), new RegExp(`held by PID ${holder.pid}`));
      holder.kill('SIGKILL');
      const started = Date.now();
      assert.equal(await withLock(async () => 'acquired', 'ports.lock', { timeoutMs: 5000 }), 'acquired');
      assert.ok(Date.now() - started < 3000);
    } finally { process.env.XDG_STATE_HOME = saved; }
  } finally { holder.kill('SIGKILL'); await fs.rm(dir, { recursive: true, force: true }); }
});
test('lock: empty/garbage lock files and leftover .reap dirs from crashes do not block', async () => {
  const dir = await tempdir('tb-lock-empty-');
  await fs.mkdir(path.join(dir, 'testbed/ports.lock.reap'), { recursive: true });
  await fs.writeFile(path.join(dir, 'testbed/ports.lock'), '');
  await fs.writeFile(path.join(dir, 'testbed/router.lock'), String(process.pid)); // live PID: no meaning any more
  const saved = process.env.XDG_STATE_HOME; process.env.XDG_STATE_HOME = dir;
  try {
    assert.equal(await withLock(async () => 1, 'ports.lock', { wait: false }), 1);
    assert.equal(await withLock(async () => 2, 'router.lock', { wait: false }), 2);
  } finally { process.env.XDG_STATE_HOME = saved; await fs.rm(dir, { recursive: true, force: true }); }
});
test('lock: descriptor is not inherited by processes started inside the critical section', async () => {
  const dir = await tempdir('tb-lock-inherit-');
  const saved = process.env.XDG_STATE_HOME; process.env.XDG_STATE_HOME = dir;
  let child;
  try {
    await withLock(async () => { child = spawn('sleep', ['30'], { detached: true, stdio: 'ignore' }); child.unref(); });
    assert.equal((await command('flock', ['-x', '-n', path.join(dir, 'testbed/ports.lock'), 'true'], { allowFailure: true })).code, 0);
  } finally { child?.kill('SIGKILL'); process.env.XDG_STATE_HOME = saved; await fs.rm(dir, { recursive: true, force: true }); }
});

// ---- Finding 1: volumes/networks verified by resolved name -----------------
const composeState = (dir, resources) => ({ slug: 'app', composeProject: 'tb-app', projectDir: dir, compose: { projectDir: dir, files: [path.join(dir, 'compose.base.yml')], resources, expectedServices: ['db'] } });
test('ownership: an unlabelled same-name volume blocks compose up and down --volumes', () => isolated(async ({ dir, calls }) => {
  const state = composeState(dir, { volumes: ['tb-app_postgres-data'], networks: ['tb-app_default'] });
  await assert.rejects(composeDown(state, true), /Refusing to use or remove volume tb-app_postgres-data/);
  await assert.rejects(composeUp(state, process.env), /Refusing to use or remove volume tb-app_postgres-data/);
  assert.ok(!(await calls()).some(c => c[0] === 'compose'), 'compose must never run');
}, { scenario: { volumes: [{ Name: 'tb-app_postgres-data', Labels: null }] } }));
test('compose up rebuilds build: services so tests never run against stale images', () => isolated(async ({ dir, calls }) => {
  await composeUp(composeState(dir, { volumes: [], networks: [] }), process.env);
  const up = (await calls()).find(c => c[0] === 'compose' && c.includes('up'));
  assert.ok(up, 'compose up must run');
  assert.ok(up.includes('--build'), `compose up must pass --build: ${up.join(' ')}`);
}, { scenario: {} }));
test('ownership: a volume labelled for another slug is refused; owned resources pass', () => isolated(async ({ dir, calls }) => {
  await assert.rejects(assertResourcesOwned({ volumes: ['tb-app_other'] }, 'app'), /tb-app_other/);
  await assertResourcesOwned({ volumes: ['tb-app_postgres-data', 'tb-app_absent'], networks: ['tb-app_default'] }, 'app');
  await composeDown(composeState(dir, { volumes: ['tb-app_postgres-data'], networks: ['tb-app_default'] }), true);
  assert.ok((await calls()).some(c => c[0] === 'compose' && c.includes('down') && c.includes('--volumes')));
}, { scenario: root => ({ volumes: [{ Name: 'tb-app_postgres-data', Labels: labels('app', root) }, { Name: 'tb-app_other', Labels: labels('other', root) }], networks: [{ Id: 'n1', Name: 'tb-app_default', Labels: labels('app', root) }] }) }));
test('ownership: duplicate network names are all inspected; an unlabelled twin is refused', () => isolated(async () => {
  await assert.rejects(assertResourcesOwned({ networks: ['tb-app_default'] }, 'app'), /Refusing to use or remove network tb-app_default/);
}, { scenario: root => ({ networks: [{ Id: 'n1', Name: 'tb-app_default', Labels: labels('app', root) }, { Id: 'n2', Name: 'tb-app_default', Labels: {} }, { Id: 'n3', Name: 'tb-app_default_x', Labels: {} }] }) }));
test('ownership: legacy state without recorded names derives them from the base file', () => isolated(async ({ dir, calls }) => {
  await fs.writeFile(path.join(dir, 'compose.base.yml'), stringify({ services: {}, volumes: { 'redis-data': {} }, networks: { default: {} } }));
  await assert.rejects(composeDown(composeState(dir, undefined), true), /volume tb-app_redis-data/);
  assert.ok(!(await calls()).some(c => c[0] === 'compose'));
}, { scenario: { volumes: [{ Name: 'tb-app_redis-data' }] } }));

// ---- Dagger engine protection ----------------------------------------------
test('dagger engine: never touched even when labelled into a compose project', () => isolated(async ({ dir, calls }) => {
  assert.throws(() => assertNotProtected('/dagger-engine-v0.21.11'), /protected/);
  await assert.rejects(composeDown(composeState(dir, { volumes: [], networks: [] }), true), /protected container dagger-engine/);
  assert.ok(!(await calls()).some(c => c[0] === 'compose' || c[0] === 'rm' || c[0] === 'stop'));
  await assert.rejects(config(), /routerName/, 'routerName may not target the engine');
}, { cfg: { routerName: 'dagger-engine-v0.21.11' }, scenario: { containers: [{ Id: 'e1', Name: '/dagger-engine-v0.21.11', Config: { Labels: { ...labels('app'), 'com.docker.compose.project': 'tb-app' } }, State: { Running: true } }] } }));

// ---- Finding 4: explicit labelled default network --------------------------
test('compose: modules + custom networks get a declared, labelled default network', () => isolated(async ({ dir }) => {
  const project = path.join(dir, 'project');
  await fs.mkdir(project);
  await fs.writeFile(path.join(project, 'compose.yml'), 'services:\n  api:\n    image: traefik/whoami\n    networks: [backend]\nnetworks:\n  backend:\n    name: shared-backend\n');
  const modules = await loadModules({ services: { redis: {} } });
  const { services } = materializeModules(modules, { 'services.redis.main': 21500 }, { env: {}, apps: {}, services: {} }, project);
  const state = { slug: 'netapp', composeProject: 'tb-netapp', apps: { api: { port: 21501 } } };
  const result = await prepareCompose(project, { compose: { files: ['compose.yml'], expose: { api: 80 } } }, state, services, process.env, { env: {} });
  assert.deepEqual(result.resources.networks.sort(), ['tb-netapp_backend', 'tb-netapp_default']);
  assert.deepEqual(result.resources.volumes, ['tb-netapp_redis-data']);
  const merged = JSON.parse((await command('docker', ['compose', '-p', 'tb-netapp', ...result.files.flatMap(f => ['-f', f]), 'config', '--format', 'json'])).stdout);
  for (const kind of ['networks', 'volumes']) for (const [name, v] of Object.entries(merged[kind])) assert.deepEqual({ ...v.labels }, labels('netapp', path.join(dir, 'state/testbed')), `${kind}.${name} labels`);
}));
test('compose: network_mode rejection recommends a testbed compose file and host.docker.internal', () => isolated(async ({ dir }) => {
  await fs.writeFile(path.join(dir, 'compose.yml'), 'services:\n  api:\n    image: traefik/whoami\n    network_mode: host\n');
  await assert.rejects(prepareCompose(dir, { compose: { files: ['compose.yml'], expose: {} } }, { slug: 'nm', composeProject: 'tb-nm', apps: {} }, {}, process.env, { env: {} }),
    e => /docker-compose\.testbed\.yml/.test(e.message) && /compose\.files/.test(e.message) && /host\.docker\.internal:host-gateway/.test(e.message));
}));

// ---- Finding 3: router installation identity -------------------------------
const routerContainer = (labelsExtra, mount) => ({ Id: 'r1', Name: '/testbed-router-unit', Config: { Labels: { 'dev.testbed.managed': 'true', 'dev.testbed.slug': 'router', ...labelsExtra } }, Mounts: mount ? [{ Destination: '/etc/testbed', Source: mount }] : [], State: { Running: true } });
test('router: ownership requires matching installation label (or legacy config mount)', () => {
  assert.equal(routerOwnership(routerContainer({ 'dev.testbed.installation': '/a' }), '/a').owned, true);
  assert.match(routerOwnership(routerContainer({ 'dev.testbed.installation': '/b' }), '/a').reason, /another testbed installation \(\/b\)/);
  assert.equal(routerOwnership(routerContainer({}, '/a/router'), '/a').owned, true, 'legacy router identified by its mounted <stateRoot>/router');
  assert.equal(routerOwnership(routerContainer({}, '/b/router'), '/a').owned, false);
  assert.equal(routerOwnership(routerContainer({}, '/a'), '/a').owned, false);
  assert.equal(routerOwnership(routerContainer({}), '/a').owned, false, 'no label and no mount: unknown installation');
  assert.equal(routerOwnership({ Name: '/x', Config: { Labels: {} } }, '/a').fatal, true);
});
async function adminServer(port) {
  const requests = [];
  const server = http.createServer((req, res) => { let body = ''; req.on('data', d => body += d); req.on('end', () => { requests.push({ method: req.method, url: req.url, body }); res.end('{}'); }); });
  await new Promise(r => server.listen(port, '127.0.0.1', r));
  return { requests, close: () => new Promise(r => server.close(r)) };
}
test('router: a foreign installation\'s router is never reloaded or removed (even by env cleanup)', async () => {
  const admin = await adminServer(21995);
  try {
    await isolated(async ({ calls }) => {
      await assert.rejects(routerAction('reload'), /belongs to another testbed installation/);
      await assert.rejects(routerAction('down'), /belongs to another testbed installation/);
      await assert.rejects(routerAction('up'), /routerName, routerPort and routerAdminPort/);
      const skipped = await routerAction('reload', { skipForeign: true });
      assert.match(skipped.skipped, /another testbed installation/);
      assert.ok(!(await calls()).some(c => ['rm', 'run', 'stop'].includes(c[0])));
    }, { scenario: { containers: [routerContainer({ 'dev.testbed.installation': '/home/someone/.local/state/testbed' })] } });
    assert.equal(admin.requests.length, 0, 'no route table may be posted to a foreign router');
  } finally { await admin.close(); }
});
test('router: own installation (labelled) is reloaded through the configured admin port', async () => {
  const admin = await adminServer(21995);
  try {
    await isolated(async ({ dir }) => {
      // The scenario must name this installation's state root; rewrite it now that XDG_STATE_HOME is set.
      await fs.writeFile(process.env.FAKE_DOCKER_SCENARIO, JSON.stringify({ containers: [routerContainer({ 'dev.testbed.installation': path.join(dir, 'state/testbed') })] }));
      const r = await routerAction('reload');
      assert.equal(r.running, true); assert.equal(r.name, 'testbed-router-unit'); assert.equal(r.admin, '127.0.0.1:21995');
    }, { scenario: {} });
    assert.equal(admin.requests.length, 1);
    assert.deepEqual(JSON.parse(admin.requests[0].body).apps.http.servers.testbed.listen, ['127.0.0.1:21994']);
  } finally { await admin.close(); }
});
test('config: router name/ports are configurable only within safe values', () => isolated(async ({ dir }) => {
  const file = path.join(dir, 'config/testbed/config.yaml');
  const c = await config();
  assert.deepEqual([c.routerName, c.routerPort, c.routerAdminPort], ['testbed-router-unit', 21994, 21995]);
  for (const bad of [{ routerPort: 9000 }, { routerAdminPort: 2019 }, { routerPort: 21990, routerAdminPort: 21990 }, { routerName: 'coolify-proxy' }]) {
    await fs.writeFile(file, stringify(bad));
    await assert.rejects(config(), /router/);
  }
  // N7: a non-default state root may not claim the shared router identity.
  const own = { routerName: 'testbed-router-unit', routerPort: 21994, routerAdminPort: 21995 };
  for (const shared of [{}, { ...own, routerName: 'testbed-router' }, { ...own, routerPort: 8700 }, { ...own, routerAdminPort: 2719 }]) {
    await fs.writeFile(file, stringify(shared));
    await assert.rejects(config(), /is not the default .*must not use the shared router/s);
  }
  // The default installation (read-only here: config() never writes) keeps the defaults.
  await fs.writeFile(file, '{}');
  const saved = process.env.XDG_STATE_HOME; delete process.env.XDG_STATE_HOME;
  try {
    const d = await config();
    assert.deepEqual([d.routerName, d.routerPort, d.routerAdminPort], ['testbed-router', 8700, 2719]);
  } finally { process.env.XDG_STATE_HOME = saved; }
}));

// ---- Finding 5: detached descendants ---------------------------------------
for (const mode of ['systemd', 'fallback']) test(`runner (${mode}): stopApp kills setsid descendants and verifies none remain`, async t => {
  if (mode === 'systemd' && !await systemdAvailable()) return t.skip('no user systemd');
  const dir = await tempdir('tb-runner-');
  const saved = process.env.TB_NO_SYSTEMD;
  if (mode === 'fallback') process.env.TB_NO_SYSTEMD = '1';
  const pidFile = path.join(dir, 'escaped.pid');
  const app = { port: 0, logFile: path.join(dir, 'app.log') };
  try {
    // The descendant leaves the process group and the leader exits immediately.
    await startApp(dir, { run: `setsid sleep 300 & echo $! > ${pidFile}; sleep 0.2; exit 0` }, app, { env: {} }, process.env);
    assert.equal(!!app.unit, mode === 'systemd');
    let escaped;
    for (let i = 0; i < 50 && !escaped; i++) { escaped = Number(await fs.readFile(pidFile, 'utf8').catch(() => '')) || undefined; if (!escaped) await new Promise(r => setTimeout(r, 50)); }
    assert.ok(escaped && await processStart(escaped), 'escaped descendant should be running');
    await new Promise(r => setTimeout(r, 400)); // leader is gone now
    await stopApp(app);
    const stat = await fs.readFile(`/proc/${escaped}/stat`, 'utf8').catch(() => null);
    assert.ok(!stat || stat.split(') ')[1].startsWith('Z'), 'descendant must be dead');
  } finally {
    if (saved === undefined) delete process.env.TB_NO_SYSTEMD; else process.env.TB_NO_SYSTEMD = saved;
    const pid = Number(await fs.readFile(pidFile, 'utf8').catch(() => '')); if (pid) try { process.kill(pid, 'SIGKILL'); } catch {}
    await fs.rm(dir, { recursive: true, force: true });
  }
});
test('runner: a process ignoring SIGTERM is escalated to SIGKILL', async () => {
  const dir = await tempdir('tb-runner-term-');
  const saved = process.env.TB_NO_SYSTEMD; process.env.TB_NO_SYSTEMD = '1';
  const app = { port: 0, logFile: path.join(dir, 'app.log') };
  try {
    await startApp(dir, { run: `setsid bash -c "trap '' TERM; sleep 300" & echo $! > ${dir}/p; wait` }, app, { env: {} }, process.env);
    await new Promise(r => setTimeout(r, 300));
    const started = Date.now();
    await stopApp(app);
    assert.ok(Date.now() - started >= 3000, 'waited for graceful exit before SIGKILL');
  } finally { if (saved === undefined) delete process.env.TB_NO_SYSTEMD; else process.env.TB_NO_SYSTEMD = saved; await fs.rm(dir, { recursive: true, force: true }); }
});

// ---- Finding 6: Compose interpolation of module values ---------------------
test('modules: $ in param values survives Compose interpolation; module text keeps its $$', async () => {
  const modules = await loadModules({ services: { postgres: { password: 'pass$word${HOME}' } } });
  const { services, outputs } = materializeModules(modules, { 'services.postgres.main': 21600 }, { env: {}, apps: {}, services: {} }, '/tmp');
  assert.equal(services.postgres.environment.POSTGRES_PASSWORD, 'pass$$word$${HOME}');
  assert.match(services.postgres.healthcheck.test[1], /"\$\$\{POSTGRES_USER\}"/, 'template text untouched');
  assert.equal(outputs.postgres.url, 'postgresql://app:pass$word${HOME}@127.0.0.1:21600/app', 'host-side outputs are not escaped');
  const dir = await tempdir('tb-escape-');
  try {
    await fs.writeFile(path.join(dir, 'c.yml'), stringify({ services, volumes: { 'postgres-data': {} } }));
    const r = await command('docker', ['compose', '-p', 'tb-escape', '-f', path.join(dir, 'c.yml'), 'config', '--format', 'json'], { env: { ...process.env, word: 'WRONG' } });
    // Compose re-escapes literal dollars in its normalized output.
    assert.equal(JSON.parse(r.stdout).services.postgres.environment.POSTGRES_PASSWORD, 'pass$$word$${HOME}');
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});

// ---- Finding 7: compose health checks ---------------------------------------
test('health: compose.expose accepts { port, health } and picks the right probe', async () => {
  assert.ok(validateManifest({ version: 1, name: 'a', compose: { files: ['c.yml'], expose: { api: { port: 8000, health: '/health' }, worker: { port: 9000, health: false }, web: 3000 } } }));
  for (const expose of [{ api: { port: 8000, health: 'health' } }, { api: { health: '/x' } }, { api: { port: 1, extra: 1 } }, { api: { port: 1, health: true } }]) assert.throws(() => validateManifest({ version: 1, name: 'a', compose: { files: ['c.yml'], expose } }), /Invalid testbed.yaml/);
  assert.deepEqual(composeHealthCheck({ port: 1, health: '/health' }, true), { type: 'http', path: '/health', accept: 'success' });
  assert.deepEqual(composeHealthCheck({ port: 1, health: false }, false), { type: 'none' });
  assert.deepEqual(composeHealthCheck(8000, true), { type: 'tcp' });
  assert.deepEqual(composeHealthCheck(8000, false), { type: 'http', path: '/', accept: 'below500' });
});
test('health: an API that 404s at / but is healthy at /health passes', async () => {
  const server = http.createServer((req, res) => { res.statusCode = req.url === '/health' ? 200 : 404; res.end(); });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  const app = { port, directUrl: `http://127.0.0.1:${port}` };
  try {
    await waitHealth(app, composeHealthCheck(8000, false), 2000);
    await waitHealth(app, composeHealthCheck({ port: 8000, health: '/health' }, false), 2000);
    await waitHealth(app, composeHealthCheck(8000, true), 2000);
    await assert.rejects(waitHealth(app, { type: 'http', path: '/', accept: 'success' }, 600), /timed out/);
  } finally { await new Promise(r => server.close(r)); }
});

// ---- SPEC deviations: manifest keys, reserved names; finding 9 ------------
test('manifest: suite install and dagger.ignore are accepted and validated', () => {
  assert.ok(validateManifest({ version: 1, name: 'a', tests: { unit: { run: 'x', install: 'npm ci' } }, dagger: { ignore: ['node_modules', '.git'] } }));
  for (const m of [{ tests: { unit: { run: 'x', install: 3 } } }, { dagger: { ignore: 'x' } }, { dagger: { ignore: [1] } }, { dagger: { other: [] } }, { dagger: [] }]) assert.throws(() => validateManifest({ version: 1, name: 'a', ...m }), /Invalid testbed.yaml/);
  for (const name of ['router', 'dagger-engine']) assert.throws(() => validateManifest({ version: 1, name }), /reserved/);
});
test('modules: every image is pinned (no latest tags)', async () => {
  const root = fileURLToPath(new URL('../../modules/', import.meta.url));
  for (const name of await fs.readdir(root)) {
    const m = parse(await fs.readFile(path.join(root, name, 'module.yml'), 'utf8'));
    assert.notEqual(String(m.params?.version), 'latest', `${name} version`);
    assert.doesNotMatch(m.service.image, /:latest$/, `${name} image`);
  }
});
