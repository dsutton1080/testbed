// Regression tests for the round-2 review findings (N1–N10) and pilot friction
// (P1–P9). Every test uses temporary state/config under /tmp, a non-default
// router name/ports, and ports in 21700–21799. Fakes stand in for Docker where
// a live mutation would be unsafe; live Docker tests only touch resources of
// their own scratch installation and scratch project.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { stringify } from 'yaml';
import { command } from '../src/util.mjs';
import { stateRoot, withLock, withEnvLock, envLockName, composeProjectName, installationHash, isDefaultInstallation, defaultInstallationPorts, DEFAULT_STATE_ROOT } from '../src/state.mjs';
import { ownedBy, composeDown, assertProjectOwned, prepareCompose, waitComposeServices, anonymousMountpoints, removableMountpoint, cleanupMountpoints, recordMountpoints } from '../src/compose.mjs';
import { up, down, injectedEnv, liveStatus, listEnvs } from '../src/environment.mjs';
import { startApp, stopApp, systemdAvailable, userBusEnv, processStart, processCgroup } from '../src/runner.mjs';
import { loadModules, materializeModules } from '../src/modules.mjs';
import { validateManifest } from '../src/manifest.mjs';

const TB = fileURLToPath(new URL('../../bin/tb', import.meta.url));
const FAKE_BIN = fileURLToPath(new URL('./fixtures/bin', import.meta.url));
const REAL_DOCKER = (await command('sh', ['-c', 'command -v docker'], { allowFailure: true })).stdout.trim();
const CONFIG = { routerName: 'testbed-router-r2', routerPort: 21996, routerAdminPort: 21997, portRange: [21700, 21799] };
const labels = (slug, root) => ({ 'dev.testbed.managed': 'true', 'dev.testbed.slug': slug, 'dev.testbed.installation': root });
const sleep = ms => new Promise(r => setTimeout(r, ms));

// A scratch installation (state + config) and project; env vars applied to
// process.env for in-process calls and returned for subprocesses.
async function scratch({ manifest, files = {}, fake, cfg = {} } = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tb-r2-'));
  const project = path.join(dir, 'project');
  await fs.mkdir(path.join(dir, 'config/testbed'), { recursive: true });
  await fs.mkdir(project);
  await fs.writeFile(path.join(dir, 'config/testbed/config.yaml'), stringify({ ...CONFIG, reportsDir: path.join(dir, 'reports'), ...cfg }));
  if (manifest) await fs.writeFile(path.join(project, 'testbed.yaml'), stringify(manifest));
  for (const [name, body] of Object.entries(files)) { await fs.mkdir(path.dirname(path.join(project, name)), { recursive: true }); await fs.writeFile(path.join(project, name), body); }
  const root = path.join(dir, 'state/testbed');
  const env = { XDG_STATE_HOME: path.join(dir, 'state'), XDG_CONFIG_HOME: path.join(dir, 'config') };
  const log = path.join(dir, 'docker.log');
  if (fake) {
    await fs.writeFile(path.join(dir, 'scenario.json'), JSON.stringify(typeof fake === 'function' ? fake(root) : fake));
    await fs.writeFile(log, '');
    Object.assign(env, { PATH: `${FAKE_BIN}:${process.env.PATH}`, FAKE_DOCKER_SCENARIO: path.join(dir, 'scenario.json'), FAKE_DOCKER_LOG: log, REAL_DOCKER });
  }
  const saved = { ...process.env };
  Object.assign(process.env, env);
  return {
    dir, project, root, env: { ...saved, ...env },
    calls: async () => (await fs.readFile(log, 'utf8')).trim().split('\n').filter(Boolean).map(l => JSON.parse(l)),
    scenario: async next => next === undefined ? JSON.parse(await fs.readFile(path.join(dir, 'scenario.json'), 'utf8')) : fs.writeFile(path.join(dir, 'scenario.json'), JSON.stringify(next)),
    async cleanup() { for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k]; Object.assign(process.env, saved); await fs.rm(dir, { recursive: true, force: true }); },
  };
}
const container = (root, project, slug, service, { running = true, status = running ? 'running' : 'exited', exitCode = 0, health, installation = root } = {}) => ({
  Id: `${project}-${service}`, Name: `/${project}-${service}-1`,
  Config: { Labels: { 'dev.testbed.managed': 'true', 'dev.testbed.slug': slug, ...(installation ? { 'dev.testbed.installation': installation } : {}), 'com.docker.compose.project': project, 'com.docker.compose.service': service }, ...(health ? { Healthcheck: { Test: ['CMD', 'true'] } } : {}) },
  State: { Running: running, Status: status, ExitCode: exitCode, ...(health ? { Health: { Status: health } } : {}) },
});
const tbCli = (s, args, extraEnv = {}) => command(TB, args, { cwd: s.project, env: { ...s.env, ...extraEnv }, allowFailure: true });
const json = r => { try { return JSON.parse(r.stdout.trim().split('\n').at(-1)); } catch { throw new Error(`no JSON: ${r.stdout}\n${r.stderr}`); } };
const servicesOnly = { version: 1, name: 'r2fake', services: { redis: {} } };

// ---- N9: relative XDG dirs are ignored ------------------------------------
test('N9: relative XDG_STATE_HOME / XDG_CONFIG_HOME are ignored', () => {
  const saved = process.env.XDG_STATE_HOME;
  try {
    process.env.XDG_STATE_HOME = 'relative/state';
    assert.equal(stateRoot(), path.join(os.homedir(), '.local/state/testbed'));
    process.env.XDG_STATE_HOME = '/abs/state';
    assert.equal(stateRoot(), '/abs/state/testbed');
  } finally { if (saved === undefined) delete process.env.XDG_STATE_HOME; else process.env.XDG_STATE_HOME = saved; }
});

// ---- N1: installation identity --------------------------------------------
test('N1: compose project and ownership are per installation', () => {
  const def = DEFAULT_STATE_ROOT();
  assert.ok(isDefaultInstallation(def));
  assert.equal(composeProjectName('app', def), 'tb-app', 'default installation keeps tb-<slug>');
  const a = composeProjectName('app', '/tmp/a/testbed'), b = composeProjectName('app', '/tmp/b/testbed');
  assert.match(a, /^tb-[0-9a-f]{8}-app$/); assert.notEqual(a, b);
  assert.equal(a, `tb-${installationHash('/tmp/a/testbed')}-app`);
  const legacy = { 'dev.testbed.managed': 'true', 'dev.testbed.slug': 'app' };
  assert.equal(ownedBy(legacy, 'app', def), true, 'missing installation label accepted only by the default root');
  assert.equal(ownedBy(legacy, 'app', '/tmp/a/testbed'), false);
  assert.equal(ownedBy(labels('app', '/tmp/a/testbed'), 'app', '/tmp/a/testbed'), true);
  assert.equal(ownedBy(labels('app', '/tmp/a/testbed'), 'app', '/tmp/b/testbed'), false);
  assert.equal(ownedBy(labels('app', def), 'app', '/tmp/a/testbed'), false);
});
test('N1 (fake): installation B never touches containers/networks/volumes labelled for installation A', async () => {
  const s = await scratch({ fake: root => ({
    containers: [container('/elsewhere/A/testbed', 'tb-app', 'app', 'db')],
    networks: [{ Id: 'n1', Name: 'tb-app_default', Labels: { ...labels('app', '/elsewhere/A/testbed'), 'com.docker.compose.project': 'tb-app' } }],
  }) });
  try {
    // Pre-fix B used the same project name tb-<slug> as A: it must now refuse.
    const state = { slug: 'app', composeProject: 'tb-app', projectDir: s.project, compose: { projectDir: s.project, files: [], resources: { volumes: [], networks: ['tb-app_default'] }, expectedServices: ['db'] } };
    await assert.rejects(composeDown(state), /another testbed installation/);
    await assert.rejects(assertProjectOwned('tb-app', 'app', { volumes: false }), /container tb-app-db-1/);
    assert.ok(!(await s.calls()).some(c => c[0] === 'compose' && !c.includes('config')), 'compose must never run');
  } finally { await s.cleanup(); }
});
test('N1: a non-default installation also avoids ports reserved by the default installation', async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'tb-r2-home-'));
  const savedHome = process.env.HOME, savedState = process.env.XDG_STATE_HOME;
  try {
    await fs.mkdir(path.join(home, '.local/state/testbed/envs'), { recursive: true });
    await fs.writeFile(path.join(home, '.local/state/testbed/envs/real.json'), JSON.stringify({ slug: 'real', ports: { 'apps.web': 21700, 'services.db.main': 21701 } }));
    process.env.HOME = home; process.env.XDG_STATE_HOME = path.join(home, 'scratch');
    assert.deepEqual((await defaultInstallationPorts()).sort(), [21700, 21701]);
    process.env.XDG_STATE_HOME = path.join(home, '.local/state');
    assert.deepEqual(await defaultInstallationPorts(), [], 'the default installation reads only its own state');
  } finally { process.env.HOME = savedHome; if (savedState === undefined) delete process.env.XDG_STATE_HOME; else process.env.XDG_STATE_HOME = savedState; await fs.rm(home, { recursive: true, force: true }); }
});
test('N1 (live): installations A and B on the same project never adopt or delete each other\'s containers', { timeout: 180_000 }, async t => {
  if (!REAL_DOCKER) return t.skip('no docker');
  const files = { 'compose.yml': 'services:\n  cache:\n    image: redis:7-alpine\n    mem_limit: 64m\n' };
  const manifest = { version: 1, name: 'r2-ab', compose: { files: ['compose.yml'] } };
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tb-r2-ab-'));
  const project = path.join(dir, 'project');
  await fs.mkdir(project); await fs.writeFile(path.join(project, 'testbed.yaml'), stringify(manifest)); await fs.writeFile(path.join(project, 'compose.yml'), files['compose.yml']);
  const inst = async (name, routerPort) => {
    await fs.mkdir(path.join(dir, name, 'config/testbed'), { recursive: true });
    await fs.writeFile(path.join(dir, name, 'config/testbed/config.yaml'), stringify({ ...CONFIG, routerName: `testbed-router-r2${name}`, routerPort, routerAdminPort: routerPort + 1 }));
    return { ...process.env, XDG_STATE_HOME: path.join(dir, name, 'state'), XDG_CONFIG_HOME: path.join(dir, name, 'config') };
  };
  const envA = await inst('a', 21780), envB = await inst('b', 21782);
  const run = (env, args) => command(TB, ['-C', project, ...args], { env, allowFailure: true });
  const cid = async p => (await command('docker', ['ps', '-q', '--filter', `label=com.docker.compose.project=${p}`])).stdout.trim();
  try {
    const upA = json(await run(envA, ['up', '--json']));
    assert.equal(upA.ok, true, JSON.stringify(upA));
    const idA = await cid(upA.composeProject);
    assert.ok(idA);
    const upB = json(await run(envB, ['up', '--json']));
    assert.equal(upB.ok, true, JSON.stringify(upB));
    assert.notEqual(upA.composeProject, upB.composeProject);
    assert.equal(await cid(upA.composeProject), idA, 'A\'s container was not recreated by B');
    const [labelsA] = JSON.parse((await command('docker', ['inspect', idA])).stdout).map(c => c.Config.Labels);
    assert.equal(labelsA['dev.testbed.installation'], path.join(dir, 'a/state/testbed'));
    assert.equal(json(await run(envB, ['down', '--json'])).ok, true);
    assert.equal(await cid(upA.composeProject), idA, 'B\'s down left A\'s container running');
    assert.equal(await cid(upB.composeProject), '');
  } finally {
    await run(envA, ['down', '--volumes', '--json']); await run(envB, ['down', '--volumes', '--json']);
    await fs.rm(dir, { recursive: true, force: true });
  }
});

// ---- N2 + systemd scope path ---------------------------------------------
test('N2: userBusEnv fills XDG_RUNTIME_DIR/DBUS_SESSION_BUS_ADDRESS only when missing and the bus exists', () => {
  const yes = { uid: 1234, existsSync: p => p === '/run/user/1234/bus' };
  assert.deepEqual(userBusEnv({ PATH: '/bin' }, yes), { PATH: '/bin', XDG_RUNTIME_DIR: '/run/user/1234', DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/user/1234/bus' });
  assert.deepEqual(userBusEnv({ XDG_RUNTIME_DIR: '/run/user/1234' }, yes), { XDG_RUNTIME_DIR: '/run/user/1234', DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/user/1234/bus' });
  assert.deepEqual(userBusEnv({ PATH: '/bin' }, { uid: 1234, existsSync: () => false }), { PATH: '/bin' }, 'no bus socket: unchanged');
  const full = { XDG_RUNTIME_DIR: '/x', DBUS_SESSION_BUS_ADDRESS: 'unix:path=/x/bus' };
  assert.equal(userBusEnv(full, yes), full);
});
async function withApp(fn, { noSystemd = false, run } = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tb-r2-app-'));
  const saved = { ...process.env };
  if (noSystemd) process.env.TB_NO_SYSTEMD = '1';
  const app = { port: 0, logFile: path.join(dir, 'app.log') };
  try {
    await startApp(dir, { run: run || 'sleep 300' }, app, { env: {} }, process.env);
    return await fn(app, dir);
  } finally {
    for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
    Object.assign(process.env, saved);
    try { await stopApp(app); } catch {}
    for (const f of await fs.readdir(dir).catch(() => [])) if (f.endsWith('.pid')) { const pid = Number(await fs.readFile(path.join(dir, f), 'utf8')); if (pid) try { process.kill(pid, 'SIGKILL'); } catch {} }
    await fs.rm(dir, { recursive: true, force: true });
  }
}
const isActive = async unit => (await command('systemctl', ['--user', 'is-active', unit], { allowFailure: true, env: userBusEnv() })).stdout.trim();
test('systemd scope: app runs in its own transient scope cgroup, which down stops', { timeout: 30_000 }, async t => {
  if (!await systemdAvailable()) return t.skip('no user systemd');
  await withApp(async app => {
    assert.match(app.unit, /^tb-app-[0-9a-f]{32}\.scope$/);
    assert.ok(app.cgroup?.endsWith(`/${app.unit}`), `recorded cgroup ${app.cgroup}`);
    assert.equal(await processCgroup(app.pid), app.cgroup);
    assert.equal(await isActive(app.unit), 'active');
    await stopApp(app);
    assert.notEqual(await isActive(app.unit), 'active');
    assert.equal(await processStart(app.pid), null);
  });
});
test('N2: tb down works from a session without XDG_RUNTIME_DIR/DBUS_SESSION_BUS_ADDRESS', { timeout: 30_000 }, async t => {
  if (!await systemdAvailable()) return t.skip('no user systemd');
  await withApp(async app => {
    delete process.env.XDG_RUNTIME_DIR; delete process.env.DBUS_SESSION_BUS_ADDRESS;
    const r = await stopApp(app);
    assert.deepEqual(r.warnings, [], 'bus repaired: systemctl succeeded');
    assert.notEqual(await isActive(app.unit), 'active');
    assert.equal(await processStart(app.pid), null);
  });
});
test('N2: an unreachable bus is non-fatal when the post-check finds nothing left', { timeout: 30_000 }, async t => {
  if (!await systemdAvailable()) return t.skip('no user systemd');
  await withApp(async (app, dir) => {
    const escaped = path.join(dir, 'escaped.pid');
    await sleep(300);
    const child = Number(await fs.readFile(escaped, 'utf8'));
    Object.assign(process.env, { XDG_RUNTIME_DIR: '/nonexistent-tb-bus', DBUS_SESSION_BUS_ADDRESS: 'unix:path=/nonexistent-tb-bus/bus' });
    const r = await stopApp(app);
    assert.match(r.warnings.join('\n'), /systemctl --user stop .*(bus|connect)/i, 'bus error reported as a warning');
    assert.equal(await processStart(app.pid), null);
    assert.equal(await processStart(child), null, 'setsid env -i descendant killed via the scope cgroup');
  }, { run: 'setsid env -i sleep 300 & echo $! > escaped.pid; wait' });
});

// ---- N6: fallback without systemd ------------------------------------------
for (const [label, run] of [['env -i child (same session)', 'env -i sleep 300 & echo $! > escaped.pid; wait'], ['setsid env -i child (parent alive)', 'setsid env -i sleep 300 & echo $! > escaped.pid; wait']]) {
  test(`N6 fallback: ${label} is attributed and killed`, { timeout: 30_000 }, async () => {
    await withApp(async (app, dir) => {
      assert.equal(app.unit, undefined);
      await sleep(300);
      const child = Number(await fs.readFile(path.join(dir, 'escaped.pid'), 'utf8'));
      assert.ok(await processStart(child), 'child running');
      const environ = await fs.readFile(`/proc/${child}/environ`, 'utf8');
      assert.ok(!environ.includes('TB_PROCESS_TOKEN'), 'child dropped the token');
      await stopApp(app);
      assert.equal(await processStart(child), null);
    }, { noSystemd: true, run });
  });
}

// ---- N3: postgres mount ----------------------------------------------------
test('N3: postgres mounts its volume at /var/lib/postgresql with PGDATA inside it', async () => {
  const modules = await loadModules({ services: { postgres: { version: '18' } } });
  const { services } = materializeModules(modules, { 'services.postgres.main': 21700 }, { env: {}, apps: {}, services: {} }, '/tmp');
  assert.deepEqual(services.postgres.volumes, ['postgres-data:/var/lib/postgresql']);
  assert.equal(services.postgres.environment.PGDATA, '/var/lib/postgresql/18/docker');
});
for (const version of ['16', '18-alpine']) test(`N3 (live): postgres ${version} starts and passes its healthcheck`, { timeout: 180_000 }, async t => {
  if (!REAL_DOCKER) return t.skip('no docker');
  if ((await command('docker', ['image', 'inspect', `postgres:${version}`], { allowFailure: true })).code) return t.skip(`postgres:${version} not present locally (not pulled by tests)`);
  const s = await scratch({ manifest: { version: 1, name: `r2-pg${version.replace(/\D/g, '')}`, services: { postgres: { version } } } });
  try {
    const r = json(await tbCli(s, ['up', '--json']));
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(r.composeServices.postgres, 'healthy');
    const id = (await command('docker', ['ps', '-q', '--filter', `label=com.docker.compose.project=${r.composeProject}`])).stdout.trim();
    const [c] = JSON.parse((await command('docker', ['inspect', id])).stdout);
    assert.ok(c.Mounts.some(m => m.Type === 'volume' && m.Destination === '/var/lib/postgresql' && m.Name.endsWith('_postgres-data')));
    const ready = await command('docker', ['exec', id, 'pg_isready', '-U', 'app', '-d', 'app'], { allowFailure: true });
    assert.equal(ready.code, 0, ready.stdout);
  } finally { await tbCli(s, ['down', '--volumes', '--json']); await s.cleanup(); }
});

// ---- N4: anonymous volumes ---------------------------------------------------
test('N4 (fake): down removes containers with their anonymous volumes (rm -fsv) after the ownership check', async () => {
  const s = await scratch({ fake: root => ({ containers: [container(root, 'tb-x-app', 'app', 'web')] }) });
  try {
    const state = { slug: 'app', composeProject: 'tb-x-app', projectDir: s.project, compose: { projectDir: s.project, files: [], resources: { volumes: ['tb-x-app_data'], networks: [] }, expectedServices: ['web'] } };
    await composeDown(state);
    const compose = (await s.calls()).filter(c => c[0] === 'compose');
    const rm = compose.findIndex(c => c.includes('rm')), dn = compose.findIndex(c => c.includes('down'));
    assert.ok(rm >= 0 && dn > rm, JSON.stringify(compose));
    assert.ok(['--force', '--stop', '--volumes'].every(f => compose[rm].includes(f)));
    assert.ok(!compose[dn].includes('--volumes'), 'named volumes are kept by plain down');
    const firstInspect = (await s.calls()).findIndex(c => c[0] === 'container' && c[1] === 'inspect');
    assert.ok(firstInspect >= 0 && firstInspect < (await s.calls()).findIndex(c => c[0] === 'compose'), 'ownership checked before compose');
  } finally { await s.cleanup(); }
});

// ---- N5, N8, P1, P3, P5: lifecycle with a fake docker ----------------------
const redisUp = (root, slug = 'r2fake') => [container(root, composeProjectName(slug, root), slug, 'redis')];
test('N5: a refused up releases its reservation; plain down then succeeds, down --volumes still refuses', { timeout: 60_000 }, async () => {
  const s = await scratch({ manifest: servicesOnly, fake: root => ({ volumes: [{ Name: `${composeProjectName('r2fake', root)}_redis-data`, Labels: null }] }) });
  try {
    await assert.rejects(up(s.project, servicesOnly), /Refusing to use or remove volume/);
    const state = JSON.parse(await fs.readFile(path.join(s.root, 'envs/r2fake.json'), 'utf8'));
    assert.equal(state.status, 'stopped'); assert.deepEqual(state.ports, {});
    const r = await down(state);
    assert.equal(r.status, 'stopped');
    await assert.rejects(down(state, true), /Refusing to use or remove volume/);
    const st = JSON.parse(await fs.readFile(path.join(s.root, 'envs/r2fake.json'), 'utf8'));
    assert.deepEqual(st.ports, {});
    assert.ok(!(await s.calls()).some(c => c[0] === 'compose' && c.includes('up')), 'compose up never ran');
  } finally { await s.cleanup(); }
});
test('P1/P5: up waits for every compose service; a services-only env never touches the router', { timeout: 60_000 }, async () => {
  const s = await scratch({ manifest: servicesOnly, fake: root => ({ onUp: [] }) });
  try {
    const pending = up(s.project, servicesOnly);
    // compose up "returned" without containers; they appear 1.2 s later.
    await sleep(1200);
    await s.scenario({ ...(await s.scenario()), containers: redisUp(s.root) });
    const state = await pending;
    assert.equal(state.status, 'running'); assert.equal(state.composeRunningServices, 1);
    assert.deepEqual(state.composeServices, { redis: 'running' });
    assert.ok(!(await s.calls()).some(c => c.includes(CONFIG.routerName) || c.includes('caddy:2')), 'router untouched');
    const stopped = await down(state);
    assert.ok(!(await s.calls()).some(c => c.includes(CONFIG.routerName)), 'down without apps does not reload the router');
    assert.deepEqual(stopped.ports, {});
  } finally { await s.cleanup(); }
});
test('P1: a service that never becomes healthy fails up with its log tail and releases ports', { timeout: 60_000 }, async () => {
  const s = await scratch({ fake: root => ({ logs: 'redis-1  | FATAL: boom\n', containers: [container(root, 'tb-x-p', 'p', 'redis'), container(root, 'tb-x-p', 'p', 'worker', { health: 'starting' })] }) });
  try {
    const state = { slug: 'p', composeProject: 'tb-x-p', projectDir: s.project, compose: { projectDir: s.project, files: [], expectedServices: ['redis', 'worker'] } };
    await assert.rejects(waitComposeServices(state, 800, 100), e => /worker \(running, starting\)/.test(e.message) && /FATAL: boom/.test(e.message));
    await s.scenario({ containers: [container(s.root, 'tb-x-p', 'p', 'redis'), container(s.root, 'tb-x-p', 'p', 'migrate', { running: false, exitCode: 0 }), container(s.root, 'tb-x-p', 'p', 'worker', { running: false, exitCode: 2 })] });
    await assert.rejects(waitComposeServices({ ...state, compose: { ...state.compose, expectedServices: ['redis', 'migrate', 'worker'] } }, 5000, 100), /exited\): worker \(exited, exit 2\)/);
    const ok = await waitComposeServices({ ...state, compose: { ...state.compose, expectedServices: ['redis', 'migrate'] } }, 1000, 100);
    assert.deepEqual(ok.completed, ['migrate'], 'one-shot service that exited 0 counts as completed');
  } finally { await s.cleanup(); }
});
test('P3: up on stale state from a dead session logs a notice, resets createdAt and reports recovered', { timeout: 60_000 }, async () => {
  const s = await scratch({ manifest: servicesOnly, fake: root => ({ onUp: redisUp(root) }) });
  try {
    await fs.mkdir(path.join(s.root, 'envs'), { recursive: true });
    const old = '2026-01-01T00:00:00.000Z';
    await fs.writeFile(path.join(s.root, 'envs/r2fake.json'), JSON.stringify({ slug: 'r2fake', name: 'r2fake', projectDir: s.project, branch: 'main', composeProject: composeProjectName('r2fake', s.root), ports: { 'services.redis.main': 21799 }, apps: {}, services: {}, status: 'running', createdAt: old, compose: { projectDir: s.project, files: [], resources: { volumes: [], networks: [] }, expectedServices: ['redis'] } }));
    const r = await tbCli(s, ['up', '--json']);
    const state = json(r);
    assert.equal(state.ok, true, r.stdout + r.stderr);
    assert.equal(state.recovered, true);
    assert.notEqual(state.createdAt, old);
    assert.match(r.stderr, /notice: recovering r2fake: .*nothing is alive/);
    const again = json(await tbCli(s, ['up', '--json']));
    assert.equal(again.recovered, undefined, 'a healthy env is reused, not recovered');
    assert.equal(again.createdAt, state.createdAt);
  } finally { await s.cleanup(); }
});
test('N8: up holds the global lock only for allocation; same-slug lifecycle serializes, other slugs proceed', { timeout: 60_000 }, async () => {
  const s = await scratch({ manifest: servicesOnly, fake: root => ({ upDelayMs: 3000, onUp: redisUp(root) }) });
  try {
    const child = spawn(TB, ['up', '--json'], { cwd: s.project, env: s.env, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = ''; child.stdout.on('data', d => out += d);
    const exited = new Promise(r => child.once('close', r));
    // Wait until compose up is running (slow), i.e. the env is mid-start.
    for (let i = 0; i < 100 && !(await s.calls()).some(c => c[0] === 'compose' && c.includes('up')); i++) await sleep(50);
    assert.ok((await s.calls()).some(c => c[0] === 'compose' && c.includes('up')), 'compose up started');
    const t0 = Date.now();
    assert.equal(await withLock(async () => 'free', 'ports.lock', { wait: false }), 'free', 'global lock is free during compose up');
    assert.equal(await withEnvLock('another-slug', async () => 'parallel', { wait: false }), 'parallel', 'a different slug is not blocked');
    await assert.rejects(withEnvLock('r2fake', async () => {}, { wait: false }), /Could not acquire .*r2fake\.lock/);
    assert.ok(Date.now() - t0 < 1500);
    // A same-slug down waits for the in-flight up and then stops it.
    const downResult = json(await tbCli(s, ['down', '--json']));
    assert.equal(await exited, 0, out);
    assert.equal(JSON.parse(out).status, 'running');
    assert.equal(downResult.status, 'stopped');
    assert.ok(path.join(s.root, envLockName('r2fake')).endsWith('locks/r2fake.lock'));
  } finally { await s.cleanup(); }
});
test('N8: env locks are re-entrant within one call chain (tb test -> up)', async () => {
  const s = await scratch();
  try { assert.equal(await withEnvLock('x', () => withEnvLock('x', async () => withLock(async () => 'nested'))), 'nested'); }
  finally { await s.cleanup(); }
});

// ---- P2: compose.serviceEnv --------------------------------------------------
test('P2: compose.serviceEnv reaches the container environment, templated and $-escaped', async () => {
  const s = await scratch({ files: { 'compose.yml': 'services:\n  api:\n    image: traefik/whoami\n    environment:\n      KEEP: original\n' } });
  try {
    const manifest = { version: 1, name: 'envapp', compose: { files: ['compose.yml'], env: { ONLY_INTERP: 'x' }, serviceEnv: { api: { REDIS_URL: '{services.redis.url}', SECRET: 'pa$word', PORT: 8000 } } } };
    assert.ok(validateManifest(manifest));
    const state = { slug: 'envapp', composeProject: 'tb-envapp', apps: {} };
    const ctx = { services: { redis: { url: 'redis://redis:6379' } }, env: {} };
    const result = await prepareCompose(s.project, manifest, state, {}, process.env, ctx);
    const merged = JSON.parse((await command('docker', ['compose', '-p', 'tb-envapp', ...result.files.flatMap(f => ['-f', f]), 'config', '--format', 'json'], { env: { ...process.env, word: 'WRONG' } })).stdout);
    const env = merged.services.api.environment;
    assert.equal(env.REDIS_URL, 'redis://redis:6379');
    assert.equal(env.SECRET, 'pa$$word', 'literal $ survives (Compose re-escapes it in normalized output)');
    assert.equal(env.PORT, '8000'); assert.equal(env.KEEP, 'original');
    assert.equal(env.ONLY_INTERP, undefined, 'compose.env does not reach the container');
    await assert.rejects(prepareCompose(s.project, { ...manifest, compose: { ...manifest.compose, serviceEnv: { nope: { A: '1' } } } }, state, {}, process.env, ctx), /serviceEnv\.nope: no such compose service/);
    for (const serviceEnv of [[], { api: [] }, { api: { 'BAD-NAME': '1' } }, { api: { A: {} } }]) assert.throws(() => validateManifest({ ...manifest, compose: { ...manifest.compose, serviceEnv } }), /Invalid testbed.yaml/);
  } finally { await s.cleanup(); }
});

// ---- P4: root-owned anonymous-volume mountpoints ---------------------------
test('P4: host paths of anonymous volumes nested in project bind mounts', () => {
  const services = {
    frontend: { volumes: [{ type: 'bind', source: '/p/frontend', target: '/app' }, { type: 'volume', target: '/app/.next' }, { type: 'volume', target: '/app/node_modules' }, { type: 'volume', source: 'named', target: '/app/data' }, { type: 'volume', target: '/cache' }] },
    nested: { volumes: [{ type: 'bind', source: '/p', target: '/src' }, { type: 'bind', source: '/p/web', target: '/src/web' }, { type: 'volume', target: '/src/web/dist' }] },
    outside: { volumes: [{ type: 'bind', source: '/etc', target: '/x' }, { type: 'volume', target: '/x/y' }, { type: 'bind', source: '/p/a', target: '/up' }, { type: 'volume', target: '/up/../../escape' }] },
  };
  assert.deepEqual(anonymousMountpoints(services, '/p').map(m => m.hostPath), ['/p/frontend/.next', '/p/frontend/node_modules', '/p/web/dist']);
});
test('P4: only empty, root-owned, tb-created dirs strictly inside the project are removed', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tb-r2-p4-'));
  try {
    await fs.mkdir(path.join(dir, 'p/frontend/.next'), { recursive: true });
    await fs.mkdir(path.join(dir, 'p/frontend/full'), { recursive: true });
    await fs.writeFile(path.join(dir, 'p/frontend/full/x'), '');
    await fs.mkdir(path.join(dir, 'outside'), { recursive: true });
    await fs.symlink(path.join(dir, 'outside'), path.join(dir, 'p/link'));
    const p = path.join(dir, 'p');
    const asRoot = { lstat: async f => { const st = await fs.lstat(f); return { isDirectory: () => st.isDirectory(), isSymbolicLink: () => st.isSymbolicLink(), uid: 0 }; } };
    const check = (hostPath, preexisted = false, deps = asRoot) => removableMountpoint({ hostPath, preexisted }, p, deps);
    assert.equal((await check(path.join(p, 'frontend/.next'))).ok, true);
    assert.match((await check(path.join(p, 'frontend/.next'), true)).reason, /existed before/);
    assert.match((await check(path.join(p, 'frontend/.next'), false, {})).reason, /not root-owned/, 'real uid is ours');
    assert.match((await check(path.join(p, 'frontend/full'))).reason, /not empty/);
    assert.match((await check(path.join(dir, 'outside'))).reason, /outside/);
    assert.match((await check(path.join(p, 'link/sub'))).reason, /outside/, 'symlinked parent escaping the project');
    assert.equal((await check(path.join(p, 'frontend/missing'))).reason, 'absent');
    assert.deepEqual((await recordMountpoints([{ hostPath: path.join(p, 'frontend/.next') }, { hostPath: path.join(p, 'new') }], [{ hostPath: path.join(p, 'frontend/.next'), preexisted: false }])).map(m => m.preexisted), [false, false], 'first observation is kept across ups');
    assert.deepEqual((await recordMountpoints([{ hostPath: path.join(p, 'frontend/full') }])).map(m => m.preexisted), [true]);
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});
test('P4 (fake): removal runs rmdir in a throwaway labelled container', async () => {
  const s = await scratch({ fake: {} });
  try {
    await fs.mkdir(path.join(s.project, 'frontend/.next'), { recursive: true });
    const asRoot = { lstat: async f => { const st = await fs.lstat(f); return { isDirectory: () => st.isDirectory(), isSymbolicLink: () => false, uid: 0 }; } };
    const real = await fs.realpath(s.project);
    const r = await cleanupMountpoints({ slug: 'app', projectDir: real, compose: { mountpoints: [{ hostPath: path.join(real, 'frontend/.next'), preexisted: false }] } }, asRoot);
    assert.deepEqual(r.removed, [path.join(real, 'frontend/.next')]);
    const run = (await s.calls()).find(c => c[0] === 'run');
    assert.deepEqual(run.slice(0, 3), ['run', '--rm', '--network']);
    assert.ok(run.includes('dev.testbed.managed=true') && run.includes(`type=bind,source=${path.join(real, 'frontend')},target=/w`));
    assert.deepEqual(run.slice(-3), ['rmdir', '--', '/w/.next']);
  } finally { await s.cleanup(); }
});
test('P4 (live): tb down removes the root-owned empty mountpoints Docker created in the project, keeps others', { timeout: 180_000 }, async t => {
  if (!REAL_DOCKER) return t.skip('no docker');
  const s = await scratch({
    manifest: { version: 1, name: 'r2-p4', compose: { files: ['compose.yml'] } },
    files: { 'compose.yml': 'services:\n  web:\n    image: redis:7-alpine\n    mem_limit: 64m\n    volumes:\n      - ./frontend:/app\n      - /app/.next\n      - /app/node_modules\n      - /app/keep\n', 'frontend/keep/.gitkeep': '' },
  });
  try {
    const r = json(await tbCli(s, ['up', '--json']));
    assert.equal(r.ok, true, JSON.stringify(r));
    for (const d of ['.next', 'node_modules']) assert.equal((await fs.stat(path.join(s.project, 'frontend', d))).uid, 0, `${d} created root-owned by Docker`);
    const anon = JSON.parse((await command('docker', ['inspect', (await command('docker', ['ps', '-q', '--filter', `label=com.docker.compose.project=${r.composeProject}`])).stdout.trim()])).stdout)[0].Mounts.filter(m => m.Type === 'volume').map(m => m.Name);
    assert.ok(anon.length >= 3, 'three declared anonymous volumes (+ the image\'s own VOLUME /data)');
    const d = json(await tbCli(s, ['down', '--json']));
    assert.equal(d.ok, true, JSON.stringify(d));
    for (const name of ['.next', 'node_modules']) await assert.rejects(fs.stat(path.join(s.project, 'frontend', name)), { code: 'ENOENT' });
    await fs.access(path.join(s.project, 'frontend/keep/.gitkeep'));
    assert.equal(d.removedMountpoints.length, 2);
    for (const v of anon) assert.notEqual((await command('docker', ['volume', 'inspect', v], { allowFailure: true })).code, 0, `N4: anonymous volume ${v} removed by down`);
  } finally { await tbCli(s, ['down', '--volumes', '--json']); await s.cleanup(); }
});

// ---- P6, P7, P8, P9: CLI output --------------------------------------------
async function writeState(s, slug, extra) {
  await fs.mkdir(path.join(s.root, 'envs'), { recursive: true });
  await fs.writeFile(path.join(s.root, 'envs', `${slug}.json`), JSON.stringify({ slug, branch: 'main', apps: {}, services: {}, ports: {}, createdAt: '2026-01-01T00:00:00.000Z', ...extra }));
}
test('P6: tb ls --project / --running, and stale marking of dead running state', { timeout: 30_000 }, async () => {
  const s = await scratch({ manifest: { version: 1, name: 'proj', apps: { web: { run: 'true' } } } });
  try {
    const project = await fs.realpath(s.project);
    await writeState(s, 'proj', { name: 'proj', projectDir: project, status: 'running', apps: { web: { kind: 'host', pid: 2147483646, processStart: '1', port: 21750, url: 'http://proj.localhost:21996' } } });
    await writeState(s, 'proj--feature', { name: 'proj', projectDir: path.join(s.dir, 'gone-worktree'), status: 'stopped' });
    await writeState(s, 'other', { name: 'other', projectDir: project, status: 'stopped' });
    const all = json(await tbCli(s, ['ls', '--json'])).envs;
    assert.equal(all.length, 3);
    const mine = json(await tbCli(s, ['ls', '--project', '--json'])).envs;
    assert.deepEqual(mine.map(e => e.slug).sort(), ['proj', 'proj--feature']);
    const byslug = Object.fromEntries(mine.map(e => [e.slug, e]));
    assert.equal(byslug.proj.stale, true); assert.match(byslug.proj.staleReason, /nothing alive/);
    assert.equal(byslug['proj--feature'].stale, true); assert.match(byslug['proj--feature'].staleReason, /projectDir missing/);
    assert.deepEqual(json(await tbCli(s, ['ls', '--project', '--running', '--json'])).envs, []);
  } finally { await s.cleanup(); }
});
test('P7: tb down output has no ports, app ports or URLs', { timeout: 30_000 }, async () => {
  const s = await scratch({ manifest: { version: 1, name: 'proj', apps: { web: { run: 'true' } } }, fake: {} });
  try {
    await writeState(s, 'proj', { name: 'proj', projectDir: await fs.realpath(s.project), status: 'running', ports: { 'apps.web': 21751 }, services: { redis: { url: 'redis://127.0.0.1:21752', port: 21752 } }, apps: { web: { kind: 'host', port: 21751, url: 'http://proj.localhost:21996', directUrl: 'http://127.0.0.1:21751', logFile: '/tmp/x.log' } } });
    const d = json(await tbCli(s, ['down', '--json']));
    assert.equal(d.ok, true, JSON.stringify(d));
    assert.deepEqual(d.ports, {}); assert.deepEqual(d.services, {});
    assert.deepEqual(d.apps.web, { kind: 'host', logFile: '/tmp/x.log' });
  } finally { await s.cleanup(); }
});
test('P8: URL variables are injected only when the env is running (TB_ENV_RUNNING)', { timeout: 60_000 }, async () => {
  const state = { slug: 's', projectDir: '/p', primary: 'web', status: 'running', apps: { web: { url: 'http://s.localhost:8700', directUrl: 'http://127.0.0.1:21000' } }, services: { redis: { url: 'redis://127.0.0.1:21001' } } };
  const saved = process.env.TB_BASE_URL; process.env.TB_BASE_URL = 'http://inherited';
  try {
    const on = injectedEnv(state, {}, true), off = injectedEnv(state, {}, false);
    assert.equal(on.TB_ENV_RUNNING, '1'); assert.equal(on.TB_BASE_URL, 'http://s.localhost:8700'); assert.equal(on.TB_SERVICE_REDIS_URL, 'redis://127.0.0.1:21001');
    assert.equal(off.TB_ENV_RUNNING, '0');
    for (const k of ['TB_BASE_URL', 'TB_BASE_URL_DIRECT', 'TB_WEB_URL', 'TB_SERVICE_REDIS_URL']) assert.equal(off[k], undefined, k);
    assert.equal(off.TB_SLUG, 's');
  } finally { if (saved === undefined) delete process.env.TB_BASE_URL; else process.env.TB_BASE_URL = saved; }
  // CLI: a suite without needs: up, env stopped (state still lists app URLs).
  const s = await scratch({ manifest: { version: 1, name: 'proj', apps: { web: { run: 'true' } }, tests: { probe: { run: 'test -z "${TB_BASE_URL+x}${TB_WEB_URL+x}" && test "$TB_ENV_RUNNING" = 0 && test -n "$TB_SLUG"' } } } });
  try {
    await writeState(s, 'proj', { name: 'proj', projectDir: await fs.realpath(s.project), status: 'stopped', primary: 'web', apps: { web: { kind: 'host', url: 'http://proj.localhost:21996', directUrl: 'http://127.0.0.1:21751' } } });
    const r = json(await tbCli(s, ['test', 'probe', '--json'], { TB_BASE_URL: 'http://inherited-from-parent' }));
    assert.equal(r.status, 'passed', JSON.stringify(r));
    const e = json(await tbCli(s, ['env', '--json'])).env;
    assert.equal(e.TB_ENV_RUNNING, '0'); assert.equal(e.TB_BASE_URL, undefined);
  } finally { await s.cleanup(); }
});
test('P9: status counts only containers actually running', { timeout: 30_000 }, async () => {
  const s = await scratch({ fake: root => ({ containers: [container(root, 'tb-x-st', 'st', 'db', { running: false, exitCode: 137 })] }) });
  try {
    const state = { slug: 'st', projectDir: s.project, composeProject: 'tb-x-st', status: 'stopped', composeRunningServices: 1, compose: { projectDir: s.project, files: [], expectedServices: ['db'] } };
    const st = await liveStatus(state);
    assert.equal(st.running, false); assert.equal(st.composeRunningServices, 0);
    await s.scenario({ containers: [container(s.root, 'tb-x-st', 'st', 'db')] });
    assert.equal((await liveStatus({ ...state, status: 'running' })).composeRunningServices, 1);
    assert.equal((await listEnvs()).length, 0);
  } finally { await s.cleanup(); }
});

// ---- Requested manifest keys + doctor drift --------------------------------
test('manifest: suite image and dagger.include are accepted and validated', () => {
  assert.ok(validateManifest({ version: 1, name: 'a', tests: { e2e: { run: 'x', image: 'mcr.microsoft.com/playwright:v1.56.0-noble', install: 'npm ci' } }, dagger: { include: ['src/**', 'package.json'], ignore: ['node_modules'] } }));
  for (const m of [{ tests: { e2e: { run: 'x', image: '' } } }, { tests: { e2e: { run: 'x', image: 3 } } }, { tests: { e2e: { run: 'x', image: 'a b' } } }, { dagger: { include: 'src' } }, { dagger: { include: [1] } }]) assert.throws(() => validateManifest({ version: 1, name: 'a', ...m }), /Invalid testbed.yaml/);
});
test('doctor -C reports vendored Playwright preset drift (skips without a vendor dir)', { timeout: 60_000 }, async () => {
  const s = await scratch({ manifest: { version: 1, name: 'drift' } });
  try {
    const plain = json(await tbCli(s, ['doctor', '-C', s.project, '--json']));
    assert.equal(plain.checks.playwrightVendor.checked, false);
    await fs.mkdir(path.join(s.project, 'vendor/testbed-playwright'), { recursive: true });
    const script = fileURLToPath(new URL('../../presets/playwright/check-drift.sh', import.meta.url));
    const r = json(await tbCli(s, ['doctor', '-C', s.project, '--json']));
    const pv = r.checks.playwrightVendor;
    if (!await fs.access(script).then(() => true, () => false)) { assert.match(pv.reason, /not installed/); return; }
    assert.equal(pv.checked, true); assert.equal(pv.ok, false); assert.notEqual(pv.exitCode, 0);
    assert.ok(r.warnings.some(w => w.includes('vendor/testbed-playwright')));
  } finally { await s.cleanup(); }
});

// ---- Nightly cleanup: upId, tb test --down, tb down --up-id ----------------
// A manifest without apps or services comes up instantly with no Docker or router.
const bare = (run = 'true') => ({ version: 1, name: 'r2-life', tests: { probe: { run, needs: 'up' }, plain: { run: 'true' } } });
const envState = async s => JSON.parse(await fs.readFile(path.join(s.root, 'envs/r2-life.json'), 'utf8'));
test('upId: new on every start (createdAt is not), reported by tb test, cleared by down', { timeout: 60_000 }, async () => {
  const s = await scratch({ manifest: bare() });
  try {
    const first = json(await tbCli(s, ['test', 'probe', '--json']));
    assert.equal(first.startedEnv, true, JSON.stringify(first)); assert.match(first.upId, /^[0-9a-f]{16}$/);
    const st = await envState(s);
    assert.equal(st.status, 'running', 'without --down the env is left running'); assert.equal(st.upId, first.upId);
    const again = json(await tbCli(s, ['test', 'probe', '--json']));
    assert.equal(again.startedEnv, false, 'already running: not started by this run'); assert.equal(again.upId, first.upId);
    assert.equal(json(await tbCli(s, ['down', '--json'])).ok, true);
    assert.equal((await envState(s)).upId, undefined);
    const restarted = json(await tbCli(s, ['test', 'probe', '--json']));
    assert.equal(restarted.startedEnv, true); assert.notEqual(restarted.upId, first.upId);
    assert.equal((await envState(s)).createdAt, st.createdAt, 'createdAt survives a restart, so it cannot identify the starter');
  } finally { await tbCli(s, ['down', '--json']); await s.cleanup(); }
});
test('tb test --down stops the env it started, also when a suite fails', { timeout: 60_000 }, async () => {
  for (const [run, status] of [['true', 'passed'], ['exit 3', 'failed']]) {
    const s = await scratch({ manifest: bare(run) });
    try {
      const r = json(await tbCli(s, ['test', 'probe', '--down', '--json']));
      assert.equal(r.status, status, JSON.stringify(r));
      assert.equal(r.ok, status === 'passed');
      assert.equal(r.startedEnv, true); assert.equal(r.stoppedEnv, true);
      const st = await envState(s);
      assert.equal(st.status, 'stopped'); assert.deepEqual(st.ports, {}); assert.equal(st.upId, undefined);
    } finally { await tbCli(s, ['down', '--json']); await s.cleanup(); }
  }
});
test('tb test --down leaves an env it did not start running', { timeout: 60_000 }, async () => {
  const s = await scratch({ manifest: bare() });
  try {
    const started = json(await tbCli(s, ['test', 'probe', '--json']));
    const r = json(await tbCli(s, ['test', 'probe', '--down', '--json']));
    assert.equal(r.startedEnv, false); assert.equal(r.stoppedEnv, undefined);
    assert.equal((await envState(s)).status, 'running'); assert.equal((await envState(s)).upId, started.upId);
    // Suites without needs: up never start (or stop) anything.
    assert.equal(json(await tbCli(s, ['down', '--json'])).ok, true);
    const plain = json(await tbCli(s, ['test', 'plain', '--down', '--json']));
    assert.equal(plain.startedEnv, false); assert.equal(plain.upId, null); assert.equal((await envState(s)).status, 'stopped');
  } finally { await tbCli(s, ['down', '--json']); await s.cleanup(); }
});
test('tb down --up-id stops only the matching start', { timeout: 60_000 }, async () => {
  const s = await scratch({ manifest: bare() });
  try {
    const { upId } = json(await tbCli(s, ['test', 'probe', '--json']));
    const wrong = await tbCli(s, ['down', '--up-id', 'feedfacefeedface', '--json']);
    assert.equal(wrong.code, 2); const w = json(wrong);
    assert.equal(w.ok, false); assert.equal(w.stopped, false); assert.equal(w.upId, upId);
    assert.equal((await envState(s)).status, 'running', 'mismatch stops nothing');
    assert.equal((await tbCli(s, ['down', '--up-id', '--json'])).code, 1, '--up-id needs a value');
    const right = json(await tbCli(s, ['down', '--up-id', upId, '--json']));
    assert.equal(right.ok, true, JSON.stringify(right)); assert.equal((await envState(s)).status, 'stopped');
    assert.equal(json(await tbCli(s, ['down', '--up-id', upId, '--json'])).ok, true, 'already stopped: nothing to refuse');
  } finally { await tbCli(s, ['down', '--json']); await s.cleanup(); }
});
test('tb test --down stops the env when tb test is interrupted', { timeout: 60_000 }, async () => {
  const s = await scratch({ manifest: bare('sleep 30') });
  try {
    const child = spawn(TB, ['test', 'probe', '--down', '--json'], { cwd: s.project, env: s.env, stdio: ['ignore', 'pipe', 'pipe'] });
    for (let i = 0; i < 100 && (await envState(s).catch(() => ({}))).status !== 'running'; i++) await sleep(100);
    assert.equal((await envState(s)).status, 'running');
    const exited = new Promise(resolve => child.on('close', code => resolve(code)));
    child.kill('SIGTERM');
    assert.equal(await exited, 128 + 15);
    assert.equal((await envState(s)).status, 'stopped');
  } finally { await tbCli(s, ['down', '--json']); await s.cleanup(); }
});

// ---- Host Node dependencies: fresh worktrees and the shared npx cache --------
const depsManifest = tests => ({ version: 1, name: 'deps', tests });
const fakeBin = async (s, name, body) => {
  const bin = path.join(s.dir, 'bin'); await fs.mkdir(bin, { recursive: true });
  await fs.writeFile(path.join(bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  return `${bin}:${s.env.PATH}`;
};
test('tb test installs missing node_modules once per dir, from the lockfile', { timeout: 60_000 }, async () => {
  const s = await scratch({
    manifest: depsManifest({ a: { cwd: 'web', run: 'test -f node_modules/.installed' }, b: { cwd: 'web', run: 'test -f node_modules/.installed' } }),
    files: { 'web/package.json': '{}', 'web/package-lock.json': '{}' },
  });
  try {
    const PATH = await fakeBin(s, 'npm', 'echo "$*" >> "$TB_NPM_LOG"; mkdir -p node_modules && touch node_modules/.installed');
    const npmLog = path.join(s.dir, 'npm.log');
    const r = json(await tbCli(s, ['test', '--json'], { PATH, TB_NPM_LOG: npmLog }));
    assert.equal(r.status, 'passed', JSON.stringify(r));
    assert.deepEqual((await fs.readFile(npmLog, 'utf8')).trim().split('\n'), ['ci'], 'npm ci runs once for both suites');
    assert.deepEqual(r.suites.map(x => x.install), ['ran', undefined], 'b finds node_modules from a');
    // node_modules present now: no install on the next run.
    const again = json(await tbCli(s, ['test', '--json'], { PATH, TB_NPM_LOG: npmLog }));
    assert.equal(again.status, 'passed'); assert.deepEqual(again.suites.map(x => x.install), [undefined, undefined]);
    assert.equal((await fs.readFile(npmLog, 'utf8')).trim().split('\n').length, 1);
    // --install forces it even though node_modules exists, still once per dir.
    const forced = json(await tbCli(s, ['test', '--install', '--json'], { PATH, TB_NPM_LOG: npmLog }));
    assert.deepEqual(forced.suites.map(x => x.install), ['ran', 'reused']);
    assert.equal((await fs.readFile(npmLog, 'utf8')).trim().split('\n').length, 2);
  } finally { await s.cleanup(); }
});
test('tb test prefers the suite install: command and reports install failures', { timeout: 60_000 }, async () => {
  const s = await scratch({
    manifest: depsManifest({ ok: { run: 'test -f node_modules/custom', install: 'mkdir -p node_modules && touch node_modules/custom' }, bad: { cwd: 'other', run: 'true', install: 'exit 7' } }),
    files: { 'package.json': '{}', 'package-lock.json': '{}', 'other/package.json': '{}' },
  });
  try {
    const r = json(await tbCli(s, ['test', '--json']));
    const [ok, bad] = r.suites;
    assert.equal(ok.status, 'passed', JSON.stringify(r)); assert.equal(ok.install, 'ran');
    assert.equal(bad.status, 'failed'); assert.equal(bad.install, 'failed'); assert.equal(bad.exitCode, 7);
  } finally { await s.cleanup(); }
});
test('tb test leaves dirs without package.json or lockfile alone, and isolates npx there', { timeout: 60_000 }, async () => {
  const s = await scratch({
    manifest: depsManifest({ bare: { run: 'echo "$npm_config_cache" > cache.txt' }, nolock: { cwd: 'nolock', run: 'echo "$npm_config_cache" > cache.txt' }, local: { cwd: 'local', run: 'echo "${npm_config_cache-unset}" > cache.txt' } }),
    files: { 'nolock/package.json': '{}', 'local/package.json': '{}', 'local/node_modules/.keep': '' },
  });
  try {
    const r = json(await tbCli(s, ['test', '--json'], { npm_config_cache: '' }));
    assert.equal(r.status, 'passed', JSON.stringify(r));
    assert.deepEqual(r.suites.map(x => x.install), [undefined, undefined, undefined], 'nothing to install without a lockfile');
    const own = path.join(s.root, 'npm-cache', 'deps');
    assert.equal((await fs.readFile(path.join(s.project, 'cache.txt'), 'utf8')).trim(), own);
    assert.equal((await fs.readFile(path.join(s.project, 'nolock/cache.txt'), 'utf8')).trim(), own);
    assert.equal((await fs.readFile(path.join(s.project, 'local/cache.txt'), 'utf8')).trim(), '', 'local node_modules: shared cache untouched');
    // An explicit npm cache is respected.
    await tbCli(s, ['test', 'bare', '--json'], { npm_config_cache: '/explicit/cache' });
    assert.equal((await fs.readFile(path.join(s.project, 'cache.txt'), 'utf8')).trim(), '/explicit/cache');
  } finally { await s.cleanup(); }
});
