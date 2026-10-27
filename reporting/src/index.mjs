import { readdir, readFile, writeFile, mkdir, rm, access, realpath, lstat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
const exec = promisify(execFile);
const exists = async file => { try { await access(file); return true; } catch { return false; } };
const readJSON = async file => JSON.parse(await readFile(file, 'utf8'));
const dirs = async dir => { try { return (await readdir(dir, { withFileTypes: true })).filter(entry => entry.isDirectory()).map(entry => entry.name).sort(); } catch (error) { if (error.code === 'ENOENT') return []; throw error; } };
// Check each component, including runs itself, and canonical containment again
// immediately before deletion. Never follow symlinked directory components.
async function safeDirectory(root, target) {
  const relative = path.relative(root, target);
  if (relative.startsWith('..') || path.isAbsolute(relative)) throw new Error(`Unsafe report directory: ${target}`);
  let current = root;
  for (const part of relative.split(path.sep).filter(Boolean)) {
    current = path.join(current, part);
    let info;
    try { info = await lstat(current); } catch (error) { if (error.code === 'ENOENT') return false; throw error; }
    if (info.isSymbolicLink() || !info.isDirectory()) throw new Error(`Refusing symlinked or non-directory report path: ${current}`);
    const canonical = await realpath(current);
    const inside = path.relative(root, canonical);
    if (inside.startsWith('..') || path.isAbsolute(inside)) throw new Error(`Unsafe report directory: ${current}`);
  }
  return true;
}
const protectedPaths = async protect => new Set(await Promise.all(protect.map(async dir => realpath(dir).catch(error => { if (error.code === 'ENOENT') return path.resolve(dir); throw error; }))));
const escape = value => String(value ?? '').replace(/[&<>"']/g, character => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[character]));
const link = (href, text) => `<a href="${escape(href)}">${escape(text)}</a>`;
const href = (...parts) => parts.map(encodeURIComponent).join('/');
const duration = ms => `${(Number(ms || 0) / 1000).toFixed(2)}s`;
const status = value => `<span class="status ${['passed', 'failed', 'error'].includes(value) ? value : 'error'}">${escape(value)}</span>`;
const document = (title, content) => `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${escape(title)}</title><style>
:root { color-scheme: light dark; --tb-bg:#fff; --tb-fg:#17212b; --tb-muted:#edf0f3; --tb-success:#176536; --tb-danger:#b42318; }
@media(prefers-color-scheme:dark){:root{--tb-bg:#14191f;--tb-fg:#e6edf3;--tb-muted:#262e38;--tb-success:#78dda1;--tb-danger:#ff9e98}}
*{box-sizing:border-box}body{margin:0;background:var(--background,var(--tb-bg));color:var(--foreground,var(--tb-fg));font:16px/1.6 system-ui,sans-serif}main{max-width:1100px;margin:auto;padding:24px}h1{line-height:1.2;font-size:28px}h2{font-size:21px;margin-top:30px}a{color:inherit;text-decoration:underline;text-underline-offset:3px}p{overflow-wrap:anywhere}.muted{opacity:.75}.table{overflow-x:auto}table{border-collapse:collapse;width:100%;text-align:left}th,td{padding:12px;border-bottom:1px solid var(--muted,var(--tb-muted));vertical-align:top}th{background:var(--muted,var(--tb-muted))}.status{font-weight:700}.passed{color:var(--success,var(--tb-success))}.failed,.error{color:var(--destructive,var(--tb-danger))}pre{white-space:pre-wrap;overflow-wrap:anywhere;background:var(--muted,var(--tb-muted));padding:16px;border-radius:6px;font:13px/1.6 ui-monospace,monospace}details{margin:16px 0}summary{cursor:pointer}small{font-size:13px}@media(max-width:500px){main{padding:16px}th,td{padding:8px}h1{font-size:24px}}
</style></head><body><main>${content}</main></body></html>`;

async function allureReport(runDir, inputs) {
  if (!inputs.length) return null;
  const output = path.join(runDir, 'allure-report');
  // Resolve the locally installed npm Allure 3 CLI. No npx/network at report time.
  const cli = fileURLToPath(new URL('../node_modules/.bin/allure', import.meta.url));
  try {
    await exec(process.execPath, [cli, 'generate', ...inputs, '--output', output], { cwd: runDir, timeout: 120_000, maxBuffer: 4 * 1024 * 1024 });
    return null;
  } catch (error) {
    const warning = `Allure report generation failed: ${error.stderr || error.message}`;
    console.warn(warning);
    return warning;
  }
}
async function reportLinks(runDir) {
  const links = [];
  for (const file of ['allure-report/index.html', 'allure-report/awesome/index.html']) {
    if (await exists(path.join(runDir, file))) { links.push(link(file, 'Allure report')); break; }
  }
  return links;
}

/** Write run.json and summary.html; preserve identity metadata provided by the runner. */
export async function buildRunSummary(runDir, { protect = [] } = {}) {
  runDir = path.resolve(runDir);
  const reportsRoot = path.resolve(runDir, '../../..');
  await mkdir(reportsRoot, { recursive: true });
  const canonicalRoot = await realpath(reportsRoot);
  runDir = path.join(canonicalRoot, path.relative(reportsRoot, runDir));
  await safeDirectory(canonicalRoot, runDir);
  await mkdir(runDir, { recursive: true });
  await safeDirectory(canonicalRoot, runDir);
  let previous = {};
  try { previous = await readJSON(path.join(runDir, 'run.json')); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  const suites = [];
  const rendered = [];
  const allureInputs = [];
  for (const suiteDir of await dirs(runDir)) {
    const root = path.join(runDir, suiteDir);
    if (!await exists(path.join(root, 'result.json'))) continue;
    const result = await readJSON(path.join(root, 'result.json'));
    if (!['passed', 'failed', 'error'].includes(result.status) || typeof result.suite !== 'string') throw new Error(`Invalid suite result: ${root}/result.json`);
    suites.push(result);
    const links = [];
    for (const [file, title] of [['playwright-report/index.html', 'Playwright report'], ['junit.xml', 'JUnit'], ['stdout.log', 'Output']]) {
      if (await exists(path.join(root, file))) links.push(link(`${href(suiteDir)}/${file}`, title));
    }
    if ((await readdir(path.join(root, 'allure-results')).catch(error => { if (error.code === 'ENOENT') return []; throw error; })).length) allureInputs.push(path.join(root, 'allure-results'));
    let tail = '';
    if (result.status !== 'passed') {
      try { tail = (await readFile(path.join(root, 'stdout.log'), 'utf8')).trimEnd().split(/\r?\n/).slice(-60).join('\n'); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    }
    rendered.push({ result, links, tail });
  }
  // Also support a runner that collects Allure results at the run root.
  if ((await readdir(path.join(runDir, 'allure-results')).catch(error => { if (error.code === 'ENOENT') return []; throw error; })).length) allureInputs.push(path.join(runDir, 'allure-results'));
  const starts = suites.map(item => item.startedAt).filter(Boolean).sort();
  const finishes = suites.map(item => item.finishedAt).filter(Boolean).sort();
  const run = {
    runId: previous.runId ?? path.basename(runDir), slug: previous.slug ?? path.basename(path.dirname(runDir)),
    name: previous.name ?? previous.slug ?? path.basename(path.dirname(runDir)), branch: previous.branch ?? '', commit: previous.commit ?? '',
    startedAt: previous.startedAt ?? starts[0] ?? new Date().toISOString(),
    finishedAt: previous.finishedAt ?? finishes.at(-1) ?? new Date().toISOString(),
    status: suites.some(item => item.status === 'error') ? 'error' : suites.length === 0 || suites.some(item => item.status === 'failed') ? 'failed' : 'passed', suites,
  };
  // A summary of a protected, still-running run must not mark it completed.
  if (!previous.finishedAt && (await protectedPaths(protect)).has(await realpath(runDir))) delete run.finishedAt;
  await writeFile(path.join(runDir, 'run.json'), `${JSON.stringify(run, null, 2)}\n`);
  const warning = await allureReport(runDir, allureInputs);
  const links = await reportLinks(runDir);
  const content = `<h1>${escape(run.name)} · ${escape(run.runId)}</h1><p>${status(run.status)} · ${escape(run.slug)} · ${escape(run.branch)} ${escape(run.commit)}</p><p class="muted">${escape(run.startedAt)} → ${escape(run.finishedAt)} · ${duration(suites.reduce((total, suite) => total + Number(suite.durationMs || 0), 0))} total suite time</p>${links.length ? `<p>${links.join(' · ')}</p>` : ''}${warning ? `<p class="error">${escape(warning)}</p>` : ''}<h2>Suites</h2>${!suites.length ? '<p>No suite results found.</p>' : `<div class="table"><table><thead><tr><th>Suite</th><th>Status</th><th>Duration</th><th>Reports</th></tr></thead><tbody>${rendered.map(({ result, links }) => `<tr><td>${escape(result.suite)}</td><td>${status(result.status)} <small>(exit ${escape(result.exitCode)})</small></td><td>${duration(result.durationMs)}</td><td>${links.join(' · ')}</td></tr>`).join('')}</tbody></table></div>`}${rendered.filter(item => item.result.status !== 'passed').map(({ result, tail }) => `<h2>${escape(result.suite)} output</h2><p class="muted">Last 60 lines</p><pre>${escape(tail || 'No stdout.log available.')}</pre>`).join('')}`;
  await writeFile(path.join(runDir, 'summary.html'), document(`${run.name} · ${run.runId}`, content));
  return run;
}

/** Keep the newest 20 completed runs by startedAt, preserving active/protected runs. */
export async function buildDashboard(reportsDir, { protect = [] } = {}) {
  reportsDir = path.resolve(reportsDir);
  await mkdir(reportsDir, { recursive: true });
  reportsDir = await realpath(reportsDir);
  const protectedRuns = await protectedPaths(protect);
  const projects = [];
  const runsDir = path.join(reportsDir, 'runs');
  await safeDirectory(reportsDir, runsDir);
  if (await safeDirectory(reportsDir, runsDir)) {
    const entries = await readdir(runsDir, { withFileTypes: true });
    if (entries.some(entry => entry.isSymbolicLink())) throw new Error(`Refusing symlinked slug in ${runsDir}`);
  }
  for (const slug of await dirs(runsDir)) {
    const slugDir = path.join(runsDir, slug);
    await safeDirectory(reportsDir, slugDir);
    // readdir's isDirectory excludes symlinks; reject them explicitly as well.
    const entries = await readdir(slugDir, { withFileTypes: true });
    if (entries.some(entry => entry.isSymbolicLink())) throw new Error(`Refusing symlinked run in ${slugDir}`);
    const completed = [];
    for (const runId of await dirs(slugDir)) {
      const runDir = path.join(slugDir, runId);
      await safeDirectory(reportsDir, runDir);
      let run;
      try { run = await readJSON(path.join(runDir, 'run.json')); } catch (error) { if (error.code === 'ENOENT') continue; throw error; }
      // Incomplete runs are never pruned, including those younger than 24 hours.
      if (!run.finishedAt) continue;
      completed.push({ runId, runDir, run });
    }
    completed.sort((a, b) => (Date.parse(b.run.startedAt) || 0) - (Date.parse(a.run.startedAt) || 0) || b.runId.localeCompare(a.runId));
    const runs = [];
    for (const [index, { runId, runDir, run }] of completed.entries()) {
      if (index >= 20 && /^\d{8}-\d{6}-[a-f\d]{4}$/.test(runId) && !protectedRuns.has(await realpath(runDir))) {
        if (await safeDirectory(reportsDir, runDir)) await rm(runDir, { recursive: true, force: true });
        continue;
      }
      const reports = [link(`${href('runs', slug, runId)}/summary.html`, 'Summary')];
      for (const file of ['allure-report/index.html', 'allure-report/awesome/index.html']) {
        if (await exists(path.join(slugDir, runId, file))) { reports.push(link(`${href('runs', slug, runId)}/${file}`, 'Allure')); break; }
      }
      runs.push({ run, reports });
    }
    projects.push({ slug, runs });
  }
  const html = document('Testbed reports', `<h1>Testbed reports</h1><p class="muted">Latest 20 runs per project</p>${projects.length ? projects.map(({ slug, runs }) => `<h2>${escape(slug)}</h2>${runs.length ? `<div class="table"><table><thead><tr><th>Run</th><th>Status</th><th>Duration</th><th>Reports</th></tr></thead><tbody>${runs.map(({ run, reports }) => `<tr><td>${escape(run.runId)}<br><small>${escape(run.branch)}</small></td><td>${status(run.status)}</td><td>${duration((run.suites || []).reduce((sum, item) => sum + Number(item.durationMs || 0), 0))}</td><td>${reports.join(' · ')}</td></tr>`).join('')}</tbody></table></div>` : '<p>No completed runs.</p>'}`).join('') : '<p>No runs yet.</p>'}`);
  await writeFile(path.join(reportsDir, 'index.html'), html);
  return path.join(reportsDir, 'index.html');
}
