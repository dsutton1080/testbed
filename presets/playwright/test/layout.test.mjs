import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, rm, symlink, mkdir, lstat, realpath } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
const exec = promisify(execFile);
const preset = fileURLToPath(new URL('..', import.meta.url));
const version = JSON.parse(await readFile(new URL('../node_modules/@playwright/test/package.json', import.meta.url))).version;
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('TB_') && !key.startsWith('npm_')));
async function run(file, args, cwd, extraEnv = {}) {
  try { return await exec(file, args, { cwd, env: { ...env, ...extraEnv }, timeout: 120_000, maxBuffer: 4 * 1024 * 1024 }); }
  catch (error) { throw new Error(`${file} ${args.join(' ')} failed in ${cwd}:\n${error.stdout}\n${error.stderr}`, { cause: error }); }
}
const config = "import { defineTestbedConfig } from '@testbed/playwright'; export default defineTestbedConfig({ testDir: './tests' });";
const spec = "import { test, expect } from '@testbed/playwright'; test('x', async () => { expect(1).toBe(1); });";
async function writeProject(dir, extra = {}) {
  await mkdir(path.join(dir, 'tests'), { recursive: true });
  await writeFile(path.join(dir, 'package.json'), JSON.stringify({ name: path.basename(dir), private: true, type: 'module', ...extra }));
  await writeFile(path.join(dir, 'playwright.config.mjs'), config);
  await writeFile(path.join(dir, 'tests', 'a.spec.mjs'), spec);
}
const tmp = async t => { const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'testbed-layout-'))); t.after(() => rm(root, { recursive: true, force: true })); return root; };

test('single-copy install: no false duplicate from repo root, subdirectory with -c .., or hoisted workspace', { timeout: 300_000 }, async t => {
  const root = await tmp(t);
  // (a) uplift layout: frontend/ holds node_modules, run from the repo root with -c.
  const frontend = path.join(root, 'frontend');
  await writeProject(frontend, { devDependencies: { '@playwright/test': version } });
  await run(path.join(preset, 'install.sh'), [frontend], root);
  assert.equal((await lstat(path.join(frontend, 'node_modules/@testbed/playwright'))).isSymbolicLink(), false);
  const bin = path.join(frontend, 'node_modules/.bin/playwright');
  const a = await run(bin, ['test', '-c', 'frontend/playwright.config.mjs', '--list'], root);
  assert.match(a.stdout, /Total: 1 test/);
  // (b) subdirectory with -c ..
  const b = await run(bin, ['test', '-c', '..', '--list'], path.join(frontend, 'tests'));
  assert.match(b.stdout, /Total: 1 test/);
  // True duplicate: symlinked preset resolving its own Playwright, run through the consumer's CLI.
  await rm(path.join(frontend, 'node_modules/@testbed/playwright'), { recursive: true });
  await symlink(preset, path.join(frontend, 'node_modules/@testbed/playwright'));
  const bad = await exec(bin, ['test', '-c', 'frontend/playwright.config.mjs', '--list'], { cwd: root, env }).then(() => null, error => error);
  assert.ok(bad, 'duplicate must be detected');
  assert.match(`${bad.stdout}${bad.stderr}`, /separate Playwright instance/);
});

test('npm workspace: install.sh writes the root .npmrc, installs with -w, hoisted Playwright works from the member dir', { timeout: 300_000 }, async t => {
  const root = await tmp(t);
  await writeFile(path.join(root, 'package.json'), JSON.stringify({ name: 'ws', private: true, workspaces: ['packages/*'], devDependencies: { '@playwright/test': version } }));
  await writeFile(path.join(root, '.npmrc'), '# keep\naudit=false\n');
  const member = path.join(root, 'packages', 'app');
  await writeProject(member);
  await run(path.join(preset, 'install.sh'), [member], member);
  const npmrc = await readFile(path.join(root, '.npmrc'), 'utf8');
  assert.match(npmrc, /# keep/);
  assert.match(npmrc, /audit=false/);
  assert.equal(npmrc.match(/install-links=true/g).length, 1);
  await assert.rejects(lstat(path.join(member, '.npmrc')), { code: 'ENOENT' });
  assert.equal((await lstat(path.join(root, 'node_modules/@testbed/playwright'))).isSymbolicLink(), false);
  assert.equal(JSON.parse(await readFile(path.join(member, 'package.json'))).devDependencies['@testbed/playwright'], 'file:vendor/testbed-playwright');
  await readFile(path.join(member, 'vendor/testbed-playwright/.testbed-source'));
  const lock = await readFile(path.join(root, 'package-lock.json'), 'utf8');
  assert.doesNotMatch(lock, /\/home\//);
  assert.ok(!lock.includes(root), 'workspace lockfile must not contain absolute paths');
  assert.match((await run(path.join(preset, 'check-drift.sh'), [member], member)).stdout, /^OK/);
  const result = await run('npx', ['--no-install', 'playwright', 'test', '--list'], member);
  assert.match(result.stdout, /Total: 1 test/);
});

test('install.sh refuses to write the user-level ~/.npmrc', async t => {
  const home = await tmp(t);
  await writeFile(path.join(home, 'package.json'), '{"name":"home","private":true}');
  const bad = await exec(path.join(preset, 'install.sh'), [home], { cwd: home, env: { ...env, HOME: home } }).then(() => null, error => error);
  assert.ok(bad);
  assert.match(bad.stderr, /user-level npm config/);
  await assert.rejects(lstat(path.join(home, '.npmrc')), { code: 'ENOENT' });
});
