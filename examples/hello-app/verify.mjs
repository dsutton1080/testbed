// Standalone end-to-end smoke runner; does not depend on the tb CLI or Docker.
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { randomBytes } from 'node:crypto';
import { chromium } from '@playwright/test';
import { createServer } from './server.mjs';
import { buildRunSummary, buildDashboard } from '../../reporting/src/index.mjs';
const projectDir = fileURLToPath(new URL('.', import.meta.url));
const root = await mkdtemp(path.join(os.tmpdir(), 'testbed-hello-reports-'));
const runId = `${new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15)}-${randomBytes(2).toString('hex')}`;
const runDir = path.join(root, 'runs', 'hello-app', runId);
const server = createServer();
let browser;
let failed = false;
try {
  let port;
  for (let candidate = 21000; candidate <= 21999; candidate++) {
    server.listen(candidate, '127.0.0.1');
    try { await once(server, 'listening'); port = candidate; break; } catch (error) { if (error.code !== 'EADDRINUSE') throw error; }
  }
  if (!port) throw new Error('No available port in 21000–21999');
  const baseURL = `http://127.0.0.1:${port}`;
  await mkdir(runDir, { recursive: true });
  const startedAt = new Date().toISOString();
  await writeFile(path.join(runDir, 'run.json'), JSON.stringify({ runId, slug: 'hello-app', name: 'Hello Testbed', branch: 'manual-smoke', commit: '', startedAt }));
  for (const [suite, args] of [['unit', ['--test', 'test/server.test.mjs']], ['e2e', ['node_modules/@playwright/test/cli.js', 'test', ...(process.argv.includes('--update-snapshots') ? ['--update-snapshots'] : [])]]]) {
    const results = path.join(runDir, suite);
    await mkdir(results, { recursive: true });
    const start = Date.now();
    let output = '';
    const child = spawn(process.execPath, args, { cwd: projectDir, env: { ...process.env, TB_SLUG: 'hello-app', TB_PROJECT_DIR: projectDir, TB_SUITE: suite, TB_RUN_ID: runId, TB_BASE_URL: baseURL, TB_BASE_URL_DIRECT: baseURL, TB_RESULTS_DIR: results, TB_ALLURE_RESULTS_DIR: path.join(results, 'allure-results') }, stdio: ['ignore', 'pipe', 'pipe'] });
    child.stdout.on('data', chunk => { output += chunk; process.stdout.write(chunk); });
    child.stderr.on('data', chunk => { output += chunk; process.stderr.write(chunk); });
    const [exitCode, signal] = await once(child, 'close');
    const result = { suite, status: exitCode === 0 ? 'passed' : signal || exitCode === null ? 'error' : 'failed', exitCode, durationMs: Date.now() - start, startedAt: new Date(start).toISOString(), finishedAt: new Date().toISOString() };
    failed ||= result.status !== 'passed';
    await writeFile(path.join(results, 'stdout.log'), output);
    await writeFile(path.join(results, 'result.json'), `${JSON.stringify(result, null, 2)}\n`);
  }
  await buildRunSummary(runDir);
  await buildDashboard(root);
  browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1200, height: 850 } });
  await page.goto(new URL(`file://${runDir}/summary.html`).href);
  if (!await page.getByRole('heading', { name: 'Suites', exact: true }).count()) throw new Error('Summary missing suites heading');
  await page.screenshot({ path: path.join(runDir, 'summary-light.png'), fullPage: true });
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.screenshot({ path: path.join(runDir, 'summary-dark.png'), fullPage: true });
  await page.goto(new URL(`file://${root}/index.html`).href);
  if (!await page.getByRole('link', { name: 'Summary', exact: true }).count()) throw new Error('Dashboard missing summary link');
  await page.screenshot({ path: path.join(root, 'dashboard.png'), fullPage: true });
  console.log(`\nSummary: ${runDir}/summary.html\nDashboard: ${root}/index.html\nScreenshots: ${runDir}/summary-{light,dark}.png`);
  process.exitCode = failed ? 1 : 0;
} finally {
  await browser?.close();
  if (server.listening) await new Promise(resolve => server.close(resolve));
}
