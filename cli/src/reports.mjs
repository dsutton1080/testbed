import fs from 'node:fs/promises';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { config, withEnvLock, withLock, readState } from './state.mjs';
import { planInstall, npxIsolation, INSTALL_LOCK, INSTALL_TIMEOUT_MS } from './deps.mjs';
import { identity, injectedEnv, templateContext, up, down, isRunning } from './environment.mjs';
import { constants as osConstants } from 'node:os';
import { template, atomicJSON, command, exists, ROOT } from './util.mjs';
import { runShell } from './runner.mjs';
import { gitInfo } from './slug.mjs';
export async function reporting() {
  try { return await import('../../reporting/src/index.mjs'); }
  catch (e) { console.error(`Warning: reporting module unavailable (${e.message}); raw JSON results remain available.`); return null; }
}
async function build(report, method, ...args) {
  if (!report) return;
  try { return await report[method](...args); } catch (e) { console.error(`Warning: ${method} failed: ${e.message}`); }
}
// buildDashboard returns { file, warnings }; warnings go to stderr and JSON.
function dashboardWarnings(result) {
  const warnings = Array.isArray(result?.warnings) ? result.warnings.map(String) : [];
  for (const w of warnings) console.error(`Warning: ${w}`);
  return warnings;
}
export async function testSuites(projectDir, manifest, names = [], { install = false, down: stopAfter = false } = {}) {
  const suites = names.length ? names : Object.keys(manifest.tests || {});
  if (!suites.length) throw new Error('No test suites configured in testbed.yaml');
  for (const n of suites) if (!Object.hasOwn(manifest.tests || {}, n)) throw new Error(`Unknown test suite: ${n}`);
  const info = await identity(projectDir, manifest);
  // Hold the env lifecycle lock for the whole run: a concurrent `tb down` or
  // `tb up` of the same slug waits instead of tearing the env down mid-test.
  return withEnvLock(info.slug, () => runSuites(projectDir, manifest, suites, install, info, stopAfter));
}
async function runSuites(projectDir, manifest, suites, install, info, stopAfter) {
  // Re-read under the lock: another process may have changed it while we waited.
  let state = (info.existing && await readState(info.slug)) || { ...info, name: manifest.name, projectDir, apps: {}, services: {} };
  const previousUpId = state.upId;
  if (suites.some(n => manifest.tests[n].needs === 'up') && !await isRunning(state)) state = await up(projectDir, manifest);
  // A new upId means this run started the env (createdAt survives restarts).
  const startedEnv = !!state.upId && state.upId !== previousUpId;
  const lifecycle = { startedEnv, upId: state.upId ?? null };
  if (!stopAfter || !startedEnv) return { ...await executeSuites(projectDir, manifest, suites, install, state), ...lifecycle };
  // --down: stop the env this run started before releasing the env lock, so no
  // other session can adopt it in between. Signals stop it too, then exit.
  let stopping;
  const stop = () => stopping ||= down(state, false, { upId: state.upId })
    .then(r => { if (r.exitCode) throw new Error(r.reason); return { stoppedEnv: true }; })
    .catch(e => ({ stoppedEnv: false, downError: e.message }));
  const handlers = ['SIGINT', 'SIGTERM', 'SIGHUP'].map(signal => [signal, () => {
    console.error(`tb: ${signal}: stopping ${state.slug} (started by this tb test --down)`);
    stop().then(r => { if (r.downError) console.error(`tb: cleanup failed: ${r.downError}`); process.exit(128 + osConstants.signals[signal]); });
  }]);
  for (const [signal, handler] of handlers) process.on(signal, handler);
  try {
    let result, failure;
    try { result = await executeSuites(projectDir, manifest, suites, install, state); } catch (e) { failure = e; }
    const stopped = await stop();
    if (failure) { if (stopped.downError) failure.message += `; tb test --down cleanup failed: ${stopped.downError}`; throw failure; }
    return { ...result, ...lifecycle, ...stopped, exitCode: stopped.downError ? 1 : result.exitCode };
  } finally { for (const [signal, handler] of handlers) process.off(signal, handler); }
}
async function executeSuites(projectDir, manifest, suites, install, state) {
  // URLs are injected only when the env is running (P8); TB_ENV_RUNNING says which.
  const running = await isRunning(state);
  const cfg = await config();
  const startedAt = new Date().toISOString();
  const runId = `${startedAt.slice(0, 10).replaceAll('-', '')}-${startedAt.slice(11, 19).replaceAll(':', '')}-${randomBytes(2).toString('hex')}`;
  const runDir = path.join(cfg.reportsDir, 'runs', state.slug, runId);
  const run = { runId, slug: state.slug, name: manifest.name, branch: state.branch, commit: (await gitInfo(projectDir)).commit, startedAt, finishedAt: null, status: 'running', suites: [] };
  await atomicJSON(path.join(runDir, 'run.json'), run);
  // One install per (dir, command) per run, shared by suites in the same dir.
  const installs = new Map();
  for (const suite of suites) {
    const suiteDir = path.join(runDir, suite);
    await fs.mkdir(path.join(suiteDir, 'allure-results'), { recursive: true });
    const env = injectedEnv(state, { TB_RUN_ID: runId, TB_RESULTS_DIR: suiteDir, TB_ALLURE_RESULTS_DIR: path.join(suiteDir, 'allure-results'), TB_SUITE: suite }, running);
    const context = { ...templateContext(state), env };
    const started = Date.now();
    const result = { suite, status: 'error', exitCode: 1, durationMs: 0, startedAt: new Date(started).toISOString(), finishedAt: null };
    const log = createWriteStream(path.join(suiteDir, 'stdout.log'));
    try {
      const spec = template(manifest.tests[suite], context);
      const dir = path.resolve(projectDir, spec.cwd || '.');
      // Host runs install when forced (`tb test --install`) or when a package.json
      // dir has no node_modules (fresh worktree); tb dagger always installs.
      const plan = await planInstall(dir, spec.install, install);
      let r = { code: 0 };
      if (plan) {
        const key = `${dir}\0${plan.script}`;
        if (!installs.has(key)) {
          log.write(`tb: installing dependencies in ${dir} (${plan.reason}): ${plan.script}\n`);
          installs.set(key, withLock(() => runShell(projectDir, spec.cwd, plan.script, env, log), INSTALL_LOCK, { timeoutMs: INSTALL_TIMEOUT_MS }));
          result.install = 'ran';
        } else { log.write(`tb: dependencies in ${dir} already installed by an earlier suite in this run\n`); result.install = 'reused'; }
        r = await installs.get(key);
      }
      if (r.code) { result.install = 'failed'; log.write(`tb: install command failed (${r.code})\n`); }
      else {
        const cache = await npxIsolation(dir, state.slug, env);
        if (cache) { env.npm_config_cache = cache; log.write(`tb: no node_modules in ${dir}; npx downloads use this env's cache ${cache}\n`); }
        r = await runShell(projectDir, spec.cwd, spec.run, env, log);
      }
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
  // Retention lives only in reporting/ (realpath containment, completed runs
  // only, protected runs kept). Never prune here.
  await build(report, 'buildRunSummary', runDir, { protect: [runDir] });
  const warnings = dashboardWarnings(await build(report, 'buildDashboard', cfg.reportsDir, { protect: [runDir] }));
  return { ...run, runDir, summary: path.join(runDir, 'summary.html'), summaryEmbed: path.join(runDir, 'summary.embed.html'), warnings, exitCode: run.status === 'passed' ? 0 : 1 };
}
export async function reportAll(open = false) {
  const cfg = await config();
  const report = await reporting();
  const runs = path.join(cfg.reportsDir, 'runs');
  // Runs still in progress (another tb test) must be neither finalized nor pruned.
  const inProgress = [];
  const completed = [];
  if (await exists(runs)) for (const slug of await fs.readdir(runs)) {
    const slugDir = path.join(runs, slug);
    if (!(await fs.lstat(slugDir)).isDirectory()) continue; // never follow symlinks out of reportsDir
    for (const runId of await fs.readdir(slugDir)) {
      const dir = path.join(slugDir, runId);
      let run;
      try { run = JSON.parse(await fs.readFile(path.join(dir, 'run.json'), 'utf8')); } catch { continue; }
      (run.finishedAt ? completed : inProgress).push(dir);
    }
  }
  for (const dir of completed) await build(report, 'buildRunSummary', dir, { protect: inProgress });
  const warnings = dashboardWarnings(await build(report, 'buildDashboard', cfg.reportsDir, { protect: inProgress }));
  const summaries = [];
  for (const dir of completed) if (await exists(path.join(dir, 'summary.html'))) summaries.push({ runDir: dir, summary: path.join(dir, 'summary.html'), summaryEmbed: path.join(dir, 'summary.embed.html') });
  const dashboard = path.join(cfg.reportsDir, 'index.html');
  if (open && await exists(dashboard)) await command('xdg-open', [dashboard], { allowFailure: true });
  return { reportsDir: cfg.reportsDir, dashboard, available: !!report, warnings, summaries };
}
