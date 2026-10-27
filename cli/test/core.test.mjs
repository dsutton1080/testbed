import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { makeSlug } from '../src/slug.mjs';
import { template, command } from '../src/util.mjs';
import { validateManifest } from '../src/manifest.mjs';
import { generateOverride } from '../src/compose.mjs';
import { allocatePorts } from '../src/ports.mjs';
import { loadModules, materializeModules } from '../src/modules.mjs';
import { parseArgs } from '../src/main.mjs';
import { caddyConfig } from '../src/router.mjs';

test('main/master use name; feature branches normalize and preserve identity', () => {
  assert.equal(makeSlug('app', 'main', '/one'), 'app');
  assert.equal(makeSlug('app', 'master', '/one'), 'app');
  assert.equal(makeSlug('app', 'Feat/HELLO_world!!', '/one'), 'app--feat-hello-world');
  assert.equal(makeSlug('app', 'abcdef0', '/one'), 'app--abcdef0');
});
test('long slugs stay within 40 chars and hash the full worktree path', () => {
  const a = makeSlug('app', 'long'.repeat(30), '/one');
  const b = makeSlug('app', 'long'.repeat(30), '/two');
  assert.ok(a.length <= 40); assert.match(a, /-[a-f0-9]{6}$/); assert.notEqual(a, b);
});
test('colliding worktrees get deterministic suffixes', () => {
  const states = [{ slug: 'app--feature', projectDir: '/one' }];
  assert.equal(makeSlug('app', 'feature', '/one', states), 'app--feature');
  assert.match(makeSlug('app', 'feature', '/two', states), /^app--feature-[a-f0-9]{6}$/);
});
test('templating traverses arrays and objects, rejects unknown values', () => {
  const ctx = { port: 21000, slug: 'app', apps: { api: { port: 21001, url: 'http://api.app.localhost:8700', directUrl: 'http://127.0.0.1:21001' } }, services: { redis: { url: 'redis://127.0.0.1:21002' } }, env: { HOME: '/home/test' } };
  assert.deepEqual(template({ command: ['run {port}', '{slug}', '{apps.api.port}', '{services.redis.url}', '{env.HOME}'] }, ctx), { command: ['run 21000', 'app', '21001', 'redis://127.0.0.1:21002', '/home/test'] });
  assert.throws(() => template('{apps.missing.url}', ctx), /Unknown placeholder/);
  assert.throws(() => template('{env.toString}', ctx), /Unknown placeholder/);
});
test('manifest validates required fields, ports, primary app and suite needs', () => {
  assert.equal(validateManifest({ version: 1, name: 'app', apps: { web: { run: 'python3 -m http.server {port}' } } }).name, 'app');
  for (const m of [{ name: 'app' }, { version: 1, name: 'Bad Name' }, { version: 1, name: 'app', apps: { web: {} } }, { version: 1, name: 'app', compose: { files: ['x.yml'], expose: { web: 65536 } } }, { version: 1, name: 'app', apps: { web: { run: 'x', primary: true }, api: { run: 'x', primary: true } } }, { version: 1, name: 'app', tests: { unit: { run: 'x', needs: 'unknown' } } }]) assert.throws(() => validateManifest(m), /Invalid testbed.yaml/);
});
test('compose overrides reset every original port/name then publish only loopback', async () => {
  const { reset, publish } = generateOverride(['web', 'db'], { web: 80 }, { web: { port: 21000 } }, 'app');
  assert.equal((reset.match(/!reset/g) || []).length, 4);
  assert.match(reset, /dev.testbed.managed: "true"/);
  assert.match(reset, /dev.testbed.slug: app/);
  assert.match(publish, /127.0.0.1:21000:80/);
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'tb-compose-test-'));
  try {
    await fs.writeFile(path.join(tmp, 'base.yml'), 'services:\n  web:\n    image: traefik/whoami\n    container_name: forbidden-name\n    ports: ["58000:80"]\n  db:\n    image: redis:7-alpine\n    ports: ["58001:6379"]\n');
    await fs.writeFile(path.join(tmp, 'reset.yml'), reset);
    await fs.writeFile(path.join(tmp, 'ports.yml'), publish);
    const r = await command('docker', ['compose', '-p', 'tb-unit', '-f', path.join(tmp, 'base.yml'), '-f', path.join(tmp, 'reset.yml'), '-f', path.join(tmp, 'ports.yml'), 'config', '--format', 'json']);
    const actual = JSON.parse(r.stdout);
    assert.equal(actual.services.web.container_name, undefined);
    assert.equal(actual.services.web.ports.length, 1);
    assert.equal(actual.services.web.ports[0].host_ip, '127.0.0.1');
    assert.equal(actual.services.web.ports[0].published, '21000');
    assert.ok(!actual.services.db.ports?.length);
    assert.equal(actual.services.db.restart, 'no');
  } finally { await fs.rm(tmp, { recursive: true, force: true }); }
});
test('port allocation skips reservations and live listeners', async () => {
  const server = net.createServer();
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(21980, '127.0.0.1', resolve); });
  try {
    const p = await allocatePorts(['a', 'b'], [{ ports: { old: 21981 } }], [21980, 21985]);
    assert.deepEqual(p, { a: 21982, b: 21983 });
    await assert.rejects(allocatePorts(['a', 'b'], [], [21985, 21985]), /No free/);
  } finally { await new Promise(resolve => server.close(resolve)); }
});
test('parallel allocator processes reserve distinct ports under exclusive lock', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tb-lock-test-'));
  const worker = `import {withLock,listStates,saveState} from ${JSON.stringify(new URL('../src/state.mjs', import.meta.url).href)}; import {allocatePorts} from ${JSON.stringify(new URL('../src/ports.mjs', import.meta.url).href)}; await withLock(async()=>{ const ports=await allocatePorts(['web'], await listStates()); await new Promise(r=>setTimeout(r,30)); await saveState({slug:process.argv[1], ports}); console.log(ports.web); });`;
  try {
    const results = await Promise.all(Array.from({ length: 8 }, (_, i) => command(process.execPath, ['--input-type=module', '-e', worker, `worker-${i}`], { env: { ...process.env, XDG_STATE_HOME: dir } })));
    const ports = results.map(r => Number(r.stdout.trim()));
    assert.equal(new Set(ports).size, 8);
    assert.ok(ports.every(p => p >= 21000 && p <= 21999));
    // flock files persist by design; the lock itself must be free afterwards.
    assert.equal((await command('flock', ['-x', '-n', path.join(dir, 'testbed/ports.lock'), 'true'], { allowFailure: true })).code, 0);
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});
test('all seven modules have healthcheck, memory limit and URL output', async () => {
  const names = ['postgres', 'redis', 'mongo', 'mailpit', 'wiremock', 'minio', 'k6'];
  const loaded = await loadModules({ services: Object.fromEntries(names.map(n => [n, {}])) });
  const allocated = {}; let p = 21000;
  for (const [name, module] of Object.entries(loaded)) { assert.ok(module.service.healthcheck); assert.ok(module.service.mem_limit); assert.ok(module.outputs.url); for (const key of Object.keys(module.ports)) allocated[`services.${name}.${key}`] = p++; }
  const { services, outputs } = materializeModules(loaded, allocated, { env: process.env, slug: 'test', apps: {} }, '/tmp');
  assert.match(outputs.postgres.url, /^postgresql:/); assert.match(outputs.redis.url, /^redis:/);
  assert.deepEqual(services.k6.profiles, ['tools']);
  assert.ok(services.redis.ports.every(p => p.startsWith('127.0.0.1:')));
});
test('global options work before or after command and preserve exec arguments', () => {
  assert.deepEqual(parseArgs(['up', '--json', '-C', '/tmp']), { command: 'up', json: true, projectDir: '/tmp', argv: [] });
  assert.deepEqual(parseArgs(['--json', 'exec', '--', 'echo', '--json']).argv, ['--', 'echo', '--json']);
});
test('router binds only localhost with isolated admin port and excludes stopped state', () => {
  const c = caddyConfig([{ status: 'running', apps: { web: { url: 'http://test.localhost:8700', port: 21000 } } }, { status: 'stopped', apps: { web: { url: 'http://gone.localhost:8700', port: 21001 } } }]);
  assert.equal(c.admin.listen, '127.0.0.1:2719');
  const server = c.apps.http.servers.testbed;
  assert.deepEqual(server.listen, ['127.0.0.1:8700']);
  assert.equal(server.routes.length, 2); assert.equal(server.routes[0].handle[0].upstreams[0].dial, '127.0.0.1:21000');
});
test('module parameter references resolve across module ordering', () => {
  const input = {
    second: { params: { value: '{services.first.port}' }, ports: {}, service: { image: 'example:{params.value}' }, outputs: { url: 'http://example:{params.value}' } },
    first: { params: {}, ports: { main: 80 }, service: { image: 'example' }, outputs: { port: '{ports.main}' } },
  };
  const result = materializeModules(input, { 'services.first.main': 21000 }, { env: {}, services: {} }, '/tmp');
  assert.equal(result.outputs.second.url, 'http://example:21000');
  assert.throws(() => materializeModules({ bad: { params: { value: '{env.MISSING}' } } }, {}, { env: {} }, '/tmp'), /Unknown placeholder/);
});
test('parallel allocations recover a stale lock without deleting a live owner lock', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tb-stale-lock-'));
  const stateDir = path.join(dir, 'testbed');
  await fs.mkdir(stateDir);
  await fs.writeFile(path.join(stateDir, 'ports.lock'), '2147483647');
  const worker = `import {withLock,listStates,saveState} from ${JSON.stringify(new URL('../src/state.mjs', import.meta.url).href)}; import {allocatePorts} from ${JSON.stringify(new URL('../src/ports.mjs', import.meta.url).href)}; await withLock(async()=>{ const ports=await allocatePorts(['web'], await listStates()); await new Promise(r=>setTimeout(r,30)); await saveState({slug:process.argv[1], ports}); console.log(ports.web); });`;
  try {
    const results = await Promise.all(Array.from({ length: 8 }, (_, i) => command(process.execPath, ['--input-type=module', '-e', worker, `recover-${i}`], { env: { ...process.env, XDG_STATE_HOME: dir } })));
    assert.equal(new Set(results.map(r => Number(r.stdout.trim()))).size, 8);
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});
