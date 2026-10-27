// CLI-level regression tests: one JSON object per --json invocation (success and
// error paths, including the ci/dagger adapters), `tb test --install`, and
// report retention safety. Uses isolated state/config/reports and a separate
// router name/ports so the shared testbed-router is never touched.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { stringify } from 'yaml';
import { command } from '../src/util.mjs';

const TB = fileURLToPath(new URL('../../bin/tb', import.meta.url));
let root, project, env;
test.before(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'tb-cli-test-'));
  project = path.join(root, 'project');
  await fs.mkdir(path.join(root, 'config/testbed'), { recursive: true });
  await fs.mkdir(project);
  await fs.writeFile(path.join(root, 'config/testbed/config.yaml'), stringify({ routerName: 'testbed-router-clitest', routerPort: 21992, routerAdminPort: 21993, reportsDir: path.join(root, 'reports') }));
  await fs.writeFile(path.join(project, 'testbed.yaml'), stringify({
    version: 1, name: 'tb-clitest',
    apps: { web: { run: 'exit 3', health: '/' } },
    tests: { ok: { run: 'test -f installed', install: 'touch installed' } },
  }));
  env = { ...process.env, XDG_STATE_HOME: path.join(root, 'state'), XDG_CONFIG_HOME: path.join(root, 'config') };
});
test.after(() => fs.rm(root, { recursive: true, force: true }));
const tb = (args, cwd = project) => command(TB, args, { cwd, env, allowFailure: true });
function single(r, label) {
  const lines = r.stdout.trim().split('\n');
  assert.equal(lines.length, 1, `${label}: expected exactly one stdout line, got:\n${r.stdout}`);
  const value = JSON.parse(lines[0]);
  assert.equal(typeof value, 'object', label); assert.equal(typeof value.ok, 'boolean', label);
  assert.equal(value.ok, r.code === 0, `${label}: ok must match exit code (${r.code}) ${lines[0]}`);
  return value;
}

test('--json prints exactly one object for every command, success and error paths', { timeout: 240_000 }, async () => {
  const empty = path.join(root, 'empty');
  await fs.mkdir(empty, { recursive: true });
  const cases = [
    [['help'], true], [['ls'], true], [['gc'], true], [['doctor'], null], [['report'], true],
    [['router', 'reload'], true], [['router', 'bogus'], false],
    [['status'], true], [['env'], true], [['env', '--shell'], true],
    [['exec', '--', 'echo', 'hi'], true], [['exec', '--', 'false'], false], [['exec'], false],
    [['url'], false], [['logs'], false], [['down'], true],
    [['test', 'missing'], false], [['up'], false],
    [['ci'], false], [['ci', '--no-wait', '--', '-l'], false],
    [['dagger'], false], [['dagger', '--', '--flag'], false],
    [['nonsense'], false], [['-C'], false],
  ];
  for (const [args, ok] of cases) {
    const r = await tb(['--json', ...args]);
    const value = single(r, args.join(' '));
    if (ok !== null) assert.equal(value.ok, ok, `${args.join(' ')}: ${r.stdout}`);
    if (ok === false) assert.ok(value.error || value.exitCode, `${args.join(' ')} should explain failure`);
  }
  single(await tb(['status', '--json'], empty), 'status without manifest');
  single(await tb(['--json', 'init'], empty), 'init');
  const again = single(await tb(['init', '--json'], empty), 'init again');
  assert.match(again.error, /refusing to overwrite/);
});

test('tb test --install runs the suite install command first', { timeout: 60_000 }, async () => {
  await fs.rm(path.join(project, 'installed'), { force: true });
  const plain = single(await tb(['test', 'ok', '--json']), 'test without install');
  assert.equal(plain.suites[0].status, 'failed');
  const installed = single(await tb(['test', 'ok', '--install', '--json']), 'test --install');
  assert.equal(installed.status, 'passed');
  assert.equal(installed.summaryEmbed, path.join(installed.runDir, 'summary.embed.html'));
  await fs.access(installed.summaryEmbed);
  assert.deepEqual(installed.warnings, []);
});

async function fakeRun(dir, runId, finished = true) {
  await fs.mkdir(path.join(dir, runId), { recursive: true });
  const startedAt = `${runId.slice(0, 4)}-${runId.slice(4, 6)}-${runId.slice(6, 8)}T${runId.slice(9, 11)}:${runId.slice(11, 13)}:${runId.slice(13, 15)}.000Z`;
  await fs.writeFile(path.join(dir, runId, 'run.json'), JSON.stringify({ runId, slug: 'tb-clitest', name: 'tb-clitest', startedAt, finishedAt: finished ? startedAt : null, status: finished ? 'passed' : 'running', suites: [] }));
}
const runId = i => `20200101-0000${String(i).padStart(2, '0')}-abcd`;

test('tb test never deletes through a symlinked runs/<slug> outside reportsDir', { timeout: 60_000 }, async () => {
  const outside = path.join(root, 'outside-runs');
  for (let i = 0; i < 25; i++) await fakeRun(outside, runId(i));
  const runs = path.join(root, 'reports/runs');
  await fs.rm(path.join(runs, 'tb-clitest'), { recursive: true, force: true });
  await fs.mkdir(runs, { recursive: true });
  await fs.symlink(outside, path.join(runs, 'tb-clitest'));
  try {
    const run = single(await tb(['test', 'ok', '--install', '--json']), 'test via symlink');
    assert.ok(Array.isArray(run.warnings));
    for (let i = 0; i < 25; i++) await fs.access(path.join(outside, runId(i), 'run.json'));
    const report = single(await tb(['report', '--json']), 'report via symlink');
    assert.ok(report.warnings.some(w => /symlink/i.test(w)), 'dashboard symlink warning surfaced in JSON');
    for (let i = 0; i < 25; i++) await fs.access(path.join(outside, runId(i), 'run.json'));
  } finally { await fs.unlink(path.join(runs, 'tb-clitest')); }
});

test('tb report keeps an in-progress run unfinished and unpruned', { timeout: 60_000 }, async () => {
  const slugDir = path.join(root, 'reports/runs/tb-clitest');
  await fs.rm(slugDir, { recursive: true, force: true });
  await fakeRun(slugDir, runId(0), false); // oldest, still running
  for (let i = 1; i < 25; i++) await fakeRun(slugDir, runId(i));
  single(await tb(['report', '--json']), 'report');
  const run = JSON.parse(await fs.readFile(path.join(slugDir, runId(0), 'run.json'), 'utf8'));
  assert.equal(run.finishedAt, null); assert.equal(run.status, 'running');
});
