import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, rm, symlink, mkdir } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createServer } from 'node:http';
const exec = promisify(execFile);
const preset = fileURLToPath(new URL('..', import.meta.url));
const version = JSON.parse(await readFile(new URL('../node_modules/@playwright/test/package.json', import.meta.url))).version;
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('TB_') && !key.startsWith('npm_config_')));
async function command(file, args, cwd, extraEnv = {}) {
  try { return await exec(file, args, { cwd, env: { ...env, ...extraEnv }, timeout: 120_000, maxBuffer: 4 * 1024 * 1024 }); }
  catch (error) { throw new Error(`${file} ${args.join(' ')} failed:\n${error.stdout}\n${error.stderr}`, { cause: error }); }
}
async function listen(server) {
  for (let port = 21000; port <= 21999; port++) {
    try {
      await new Promise((resolve, reject) => {
        const onError = error => { server.off('listening', onListening); reject(error); };
        const onListening = () => { server.off('error', onError); resolve(); };
        server.once('error', onError).once('listening', onListening).listen(port, '127.0.0.1');
      });
      return port;
    } catch (error) { if (error.code !== 'EADDRINUSE') throw error; }
  }
  throw new Error('No free port in 21000–21999');
}
for (const mode of ['esm', 'cjs']) {
  test(`fresh ${mode} consumer installs a copy and resolves real browser fixtures`, { timeout: 240_000 }, async t => {
    const root = await mkdtemp(path.join(os.tmpdir(), `testbed-consumer-${mode}-`));
    t.after(() => rm(root, { recursive: true, force: true }));
    await writeFile(path.join(root, 'package.json'), JSON.stringify({ name: `consumer-${mode}`, private: true, ...(mode === 'esm' ? { type: 'module' } : {}), devDependencies: { '@playwright/test': version } }));
    await writeFile(path.join(root, '.npmrc'), '# preserve me\naudit=false\ninstall-links=false\n');
    await command(path.join(preset, 'install.sh'), [root], root);
    const npmrc = await readFile(path.join(root, '.npmrc'), 'utf8');
    assert.match(npmrc, /# preserve me/);
    assert.match(npmrc, /audit=false/);
    assert.equal(npmrc.match(/install-links=/g).length, 1);
    assert.match(npmrc, /install-links=true/);
    const { lstat } = await import('node:fs/promises');
    assert.equal((await lstat(path.join(root, 'node_modules/@testbed/playwright'))).isSymbolicLink(), false);
    const server = createServer((req, res) => { res.setHeader('Content-Type', 'text/html'); res.end('<!doctype html><html lang="en"><title>Consumer</title><main><h1>Consumer works</h1></main></html>'); });
    t.after(() => new Promise(resolve => server.listening ? server.close(resolve) : resolve()));
    const port = await listen(server);
    const config = `defineTestbedConfig({ testDir: './tests', reporter: [['line']], use: { viewport: { width: 600, height: 700 }, video: 'off' }, ...(process.env.EXPLICIT_VISUAL ? { projects: [{ name: 'visual', use: { viewport: { width: 800, height: 900 } } }] } : {}) })`;
    await writeFile(path.join(root, mode === 'esm' ? 'playwright.config.mjs' : 'playwright.config.ts'), mode === 'esm' ? `import { defineTestbedConfig } from '@testbed/playwright'; export default ${config};` : `import { defineTestbedConfig } from '@testbed/playwright'; export default ${config};`);
    await mkdir(path.join(root, 'tests'));
    const imports = mode === 'esm' ? "import { test, expect } from '@testbed/playwright';" : "const { test, expect } = require('@testbed/playwright');";
    const spec = `${imports}\ntest('real fixtures', async ({ page, viewport, axe }, testInfo) => {
      const expected = testInfo.project.name === 'visual' ? (process.env.EXPLICIT_VISUAL ? {width:800,height:900} : {width:1280,height:720}) : {width:600,height:700};
      expect(viewport).toEqual(expected);
      await page.goto('/');
      await expect(page.getByRole('heading')).toHaveText('Consumer works');
      expect(await page.evaluate(() => ({width:innerWidth,height:innerHeight}))).toEqual(expected);
      await axe.check(page);
    });`;
    await writeFile(path.join(root, 'tests', 'smoke.spec.js'), spec);
    await writeFile(path.join(root, 'tests', 'smoke.visual.spec.js'), spec);
    const cli = path.join(root, 'node_modules/@playwright/test/cli.js');
    const result = await command(process.execPath, [cli, 'test', '--workers=1'], root, { TB_BASE_URL: `http://127.0.0.1:${port}` });
    assert.match(result.stdout, /2 passed/);
    const explicit = await command(process.execPath, [cli, 'test', '--workers=1', '--project=visual'], root, { TB_BASE_URL: `http://127.0.0.1:${port}`, EXPLICIT_VISUAL: '1' });
    assert.match(explicit.stdout, /1 passed/);
    // Reproduce the old file: symlink install with a separate preset peer.
    await rm(path.join(root, 'node_modules/@testbed/playwright'), { recursive: true });
    await symlink(preset, path.join(root, 'node_modules/@testbed/playwright'));
    const bad = await exec(process.execPath, mode === 'esm' ? ['--input-type=module', '-e', "import '@testbed/playwright'"] : ['-e', "require('@testbed/playwright')"], { cwd: root, env }).then(() => null, error => error);
    assert.ok(bad);
    assert.match(bad.stderr, /separate Playwright instance/);
    assert.match(bad.stderr, /install-links=true/);
    assert.match(bad.stderr, /install.sh/);
    await command(path.join(preset, 'install.sh'), [root], root);
    assert.equal((await lstat(path.join(root, 'node_modules/@testbed/playwright'))).isSymbolicLink(), false);
    const repaired = await command(process.execPath, [cli, 'test', '--list'], root);
    assert.match(repaired.stdout, /Total: 2 tests/);
  });
}
