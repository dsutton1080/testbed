import fs from 'node:fs/promises';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { config } from './state.mjs';
import { identity, injectedEnv, templateContext, up, isRunning } from './environment.mjs';
import { template, atomicJSON, command, exists, ROOT } from './util.mjs';
import { runShell } from './runner.mjs';
import { gitInfo } from './slug.mjs';
export async function reporting() {
  try { return await import('../../reporting/src/index.mjs'); }
  catch (e) { console.error(`Warning: reporting module unavailable (${e.message}); raw JSON results remain available.`); return null; }
}
async function build(report, method, argument) {
  if (!report) return;
  try { return await report[method](argument); } catch (e) { console.error(`Warning: ${method} failed: ${e.message}`); }
}
export async function testSuites(projectDir, manifest, names = []) {
  const suites = names.length ? names : Object.keys(manifest.tests || {});
  if (!suites.length) throw new Error('No test suites configured in testbed.yaml');
  for (const n of suites) if (!Object.hasOwn(manifest.tests || {}, n)) throw new Error(`Unknown test suite: ${n}`);
  let info = await identity(projectDir, manifest);
  let state = info.existing || { ...info, name: manifest.name, projectDir, apps: {}, services: {} };
  if (suites.some(n => manifest.tests[n].needs === 'up') && !await isRunning(state)) state = await up(projectDir, manifest);
  const cfg = await config();
  const startedAt = new Date().toISOString();
  const runId = `${startedAt.slice(0, 10).replaceAll('-', '')}-${startedAt.slice(11, 19).replaceAll(':', '')}-${randomBytes(2).toString('hex')}`;
  const runDir = path.join(cfg.reportsDir, 'runs', state.slug, runId);
  const run = { runId, slug: state.slug, name: manifest.name, branch: state.branch, commit: (await gitInfo(projectDir)).commit, startedAt, finishedAt: null, status: 'running', suites: [] };
  await atomicJSON(path.join(runDir, 'run.json'), run);
  for (const suite of suites) {
    const suiteDir = path.join(runDir, suite);
    await fs.mkdir(path.join(suiteDir, 'allure-results'), { recursive: true });
    const env = injectedEnv(state, { TB_RUN_ID: runId, TB_RESULTS_DIR: suiteDir, TB_ALLURE_RESULTS_DIR: path.join(suiteDir, 'allure-results'), TB_SUITE: suite });
    const context = { ...templateContext(state), env };
    const started = Date.now();
    const result = { suite, status: 'error', exitCode: 1, durationMs: 0, startedAt: new Date(started).toISOString(), finishedAt: null };
    const log = createWriteStream(path.join(suiteDir, 'stdout.log'));
    try {
      const spec = template(manifest.tests[suite], context);
      const r = await runShell(projectDir, spec.cwd, spec.run, env, log);
      result.exitCode = r.code; result.status = r.code ? 'failed' : 'passed';
    } catch (e) { log.write(`${e.stack}\n`); result.error = e.message; }
    finally { await new Promise(resolve => log.end(resolve)); }
    result.durationMs = Date.now() - started; result.finishedAt = new Date().toISOString();
    await atomicJSON(path.join(suiteDir, 'result.json'), result);
    run.suites.push(result);
    await atomicJSON(path.join(runDir, 'run.json'), run);
  }
  run.finishedAt = new Date().toISOString();
  run.status = run.suites.every(s => s.status === 'passed') ? 'passed' : run.suites.some(s => s.status === 'error') ? 'error' : 'failed';
  await atomicJSON(path.join(runDir, 'run.json'), run);
  const report = await reporting();
  await build(report, 'buildRunSummary', runDir);
  const slugDir = path.dirname(runDir);
  const dirs = (await fs.readdir(slugDir, { withFileTypes: true })).filter(d => d.isDirectory() && /^\d{8}-\d{6}-[a-f0-9]{4}$/.test(d.name)).map(d => d.name).sort().reverse();
  for (const old of dirs.slice(20)) await fs.rm(path.join(slugDir, old), { recursive: true, force: true });
  await build(report, 'buildDashboard', cfg.reportsDir);
  return { ...run, runDir, summary: path.join(runDir, 'summary.html'), exitCode: run.status === 'passed' ? 0 : 1 };
}
export async function reportAll(open = false) {
  const cfg = await config();
  const report = await reporting();
  const runs = path.join(cfg.reportsDir, 'runs');
  if (await exists(runs)) for (const slug of await fs.readdir(runs)) {
    const slugDir = path.join(runs, slug);
    if (!(await fs.stat(slugDir)).isDirectory()) continue;
    for (const runId of await fs.readdir(slugDir)) {
      const dir = path.join(slugDir, runId);
      if (await exists(path.join(dir, 'run.json'))) await build(report, 'buildRunSummary', dir);
    }
  }
  await build(report, 'buildDashboard', cfg.reportsDir);
  const dashboard = path.join(cfg.reportsDir, 'index.html');
  if (open && await exists(dashboard)) await command('xdg-open', [dashboard], { allowFailure: true });
  return { reportsDir: cfg.reportsDir, dashboard, available: !!report };
}
