#!/usr/bin/env node
import fs from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { stringify } from 'yaml';
import { findProject, readManifest } from './manifest.mjs';
import { config, listStates } from './state.mjs';
import { identity, up, down, injectedEnv, listEnvs, gc, isRunning, liveStatus } from './environment.mjs';
import { testSuites, reportAll } from './reports.mjs';
import { routerAction, routerStatus } from './router.mjs';
import { command, available, exists, shellQuote, ROOT } from './util.mjs';
import { runShell, systemdAvailable } from './runner.mjs';
import { composeArgs } from './compose.mjs';
import { isPortFree } from './ports.mjs';
export function parseArgs(raw) {
  let projectDir = process.cwd(), json = false, tail = false;
  const argv = [];
  for (let i = 0; i < raw.length; i++) {
    if (tail) { argv.push(raw[i]); continue; }
    if (raw[i] === '--') { tail = true; argv.push('--'); }
    else if (raw[i] === '--json') json = true;
    else if (raw[i] === '-C') { if (!raw[i + 1]) throw new Error('-C requires a directory'); projectDir = path.resolve(raw[++i]); }
    else argv.push(raw[i]);
  }
  return { projectDir, json, command: argv.shift() || 'help', argv };
}
async function init(projectDir) {
  projectDir = await fs.realpath(projectDir);
  const name = path.basename(projectDir).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'app';
  const manifest = { version: 1, name };
  let pkg;
  try { pkg = JSON.parse(await fs.readFile(path.join(projectDir, 'package.json'), 'utf8')); } catch {}
  const composeFile = (await Promise.all(['compose.yml', 'compose.yaml', 'docker-compose.yml', 'docker-compose.yaml'].map(async f => await exists(path.join(projectDir, f)) ? f : null))).find(Boolean);
  if (composeFile) manifest.compose = { files: [composeFile], expose: {} };
  if (pkg?.scripts?.dev) {
    const deps = { ...pkg.dependencies, ...pkg.devDependencies };
    const run = deps.next ? 'npm run dev -- -p {port} -H 127.0.0.1' : deps.vite ? 'npm run dev -- --port {port} --host 127.0.0.1' : 'PORT={port} npm run dev';
    manifest.apps = { web: { run, primary: true, health: '/' } };
  }
  else if (await exists(path.join(projectDir, 'pyproject.toml'))) manifest.apps = { web: { run: 'python3 -m http.server {port} --bind 127.0.0.1', primary: true, health: '/' } };
  if (!composeFile && !manifest.apps) manifest.apps = { web: { run: 'python3 -m http.server {port} --bind 127.0.0.1', primary: true, health: '/' } };
  if (pkg?.scripts?.test) manifest.tests = { unit: { run: 'npm test' } };
  else if (await exists(path.join(projectDir, 'pyproject.toml'))) manifest.tests = { unit: { run: 'python3 -m pytest -q' } };
  else manifest.tests = { smoke: { run: 'curl -fsS "$TB_BASE_URL_DIRECT"', needs: 'up' } };
  const file = path.join(projectDir, 'testbed.yaml');
  try { await fs.writeFile(file, stringify(manifest), { flag: 'wx' }); } catch (e) { if (e.code === 'EEXIST') throw new Error('testbed.yaml already exists; refusing to overwrite'); throw e; }
  return { projectDir, file, manifest };
}
async function doctor(projectDir) {
  const checks = {};
  const cfg = await config();
  for (const bin of ['docker', 'flock', 'mise', 'act', 'dagger']) checks[bin] = { installed: await available(bin), required: ['docker', 'flock'].includes(bin) };
  checks.systemdUserScope = { available: await systemdAvailable(), note: 'host apps run in a systemd user scope when available; otherwise process-group + token cleanup' };
  if (checks.docker.installed) {
    const daemon = await command('docker', ['info', '--format', '{{.ServerVersion}}'], { allowFailure: true });
    checks.docker.running = !daemon.code;
    const compose = await command('docker', ['compose', 'version', '--short'], { allowFailure: true });
    const [major, minor] = compose.stdout.trim().replace(/^v/, '').split('.').map(Number);
    checks.compose = { version: compose.stdout.trim(), ok: !compose.code && (major > 2 || major === 2 && minor >= 24) };
    try { checks.router = await routerStatus(); } catch (e) { checks.router = { running: false, error: e.message }; }
    // Shared Dagger engine: reported only; tb never stops or removes it.
    const engines = await command('docker', ['ps', '-a', '--filter', 'name=^dagger-engine', '--format', '{{.Names}}\t{{.State}}\t{{.Label "dev.testbed.managed"}}\t{{.Label "dev.testbed.slug"}}'], { allowFailure: true });
    const containers = engines.code ? [] : engines.stdout.trim().split('\n').filter(Boolean).map(line => { const [name, state, managed, slug] = line.split('\t'); return { name, running: state === 'running', labelled: managed === 'true' && slug === 'dagger-engine' }; });
    checks.daggerEngine = { present: containers.length > 0, containers, ok: containers.some(c => c.labelled), protected: true };
  }
  const reservations = new Set((await listStates()).flatMap(s => Object.values(s.ports || {})));
  let firstFree = null;
  for (let port = cfg.portRange[0]; port <= cfg.portRange[1]; port++) if (!reservations.has(port) && await isPortFree(port)) { firstFree = port; break; }
  checks.ports = { range: cfg.portRange, reserved: reservations.size, firstFree, ok: firstFree !== null };
  checks.routerPorts = { name: cfg.routerName, http: { port: cfg.routerPort, free: await isPortFree(cfg.routerPort) }, admin: { port: cfg.routerAdminPort, free: await isPortFree(cfg.routerAdminPort) } };
  checks.playwrightVendor = await playwrightDrift(projectDir);
  const ok = !!checks.docker.running && !!checks.compose?.ok && checks.ports.ok && checks.flock.installed;
  // Vendored preset drift is a project warning, not a machine-readiness failure.
  const warnings = checks.playwrightVendor.checked && !checks.playwrightVendor.ok ? [`vendor/testbed-playwright: ${checks.playwrightVendor.output || `check-drift exit ${checks.playwrightVendor.exitCode}`}`] : [];
  for (const w of warnings) console.error(`Warning: ${w}`);
  return { checks, ok, warnings, exitCode: ok ? 0 : 1 };
}
// A project with a vendored @testbed/playwright copy: compare it with the
// current preset via presets/playwright/check-drift.sh (0 ok, 1 drift, 2 missing).
async function playwrightDrift(dir) {
  const vendored = path.join(dir, 'vendor/testbed-playwright');
  if (!await exists(vendored)) return { checked: false, reason: 'no vendor/testbed-playwright in project' };
  const script = path.join(ROOT, 'presets/playwright/check-drift.sh');
  if (!await exists(script)) return { checked: false, vendored, reason: `${script} not installed` };
  const r = await command('bash', [script, dir], { allowFailure: true });
  const output = `${r.stdout}${r.stderr}`.trim();
  return { checked: true, vendored, exitCode: r.code, drift: r.code === 1, ok: r.code === 0, output };
}
const help = `tb <init|up|down|status|ls|url|env|exec|logs|test|report|gc|doctor|router|ci|dagger>\nAll commands: -C <dir> --json\nls [--project] [--running]; down [--volumes] [--up-id <id>]; url [app] [--direct]; env [--shell]; exec -- <cmd>\nlogs [app] [-f]; test [suite...] [--install] [--down]; report [--open]; router up|down|reload`;
export async function dispatch(opts) {
  const { command: cmd, argv, json } = opts;
  if (['help', '--help', '-h'].includes(cmd)) return { help };
  if (cmd === 'init') return init(opts.projectDir);
  if (cmd === 'ls') {
    // --project: only envs of the manifest found from cwd/-C (all its worktrees).
    const name = argv.includes('--project') ? (await readManifest(await findProject(opts.projectDir))).name : undefined;
    return { envs: await listEnvs({ name, running: argv.includes('--running') }) };
  }
  if (cmd === 'gc') return gc();
  if (cmd === 'doctor') return doctor(await findProject(opts.projectDir).catch(() => path.resolve(opts.projectDir)));
  if (cmd === 'router') return routerAction(argv[0]);
  if (cmd === 'report') return reportAll(argv.includes('--open'));
  if (!['up', 'down', 'status', 'url', 'env', 'exec', 'logs', 'test', 'ci', 'dagger'].includes(cmd)) throw new Error(`Unknown command: ${cmd}`);
  const projectDir = await findProject(opts.projectDir);
  const manifest = await readManifest(projectDir);
  const info = await identity(projectDir, manifest);
  const state = info.existing;
  if (cmd === 'up') return up(projectDir, manifest);
  if (cmd === 'down') {
    const i = argv.indexOf('--up-id');
    if (i >= 0 && !argv[i + 1]) throw new Error('--up-id requires a value');
    return down(state, argv.includes('--volumes'), i >= 0 ? { upId: argv[i + 1] } : {});
  }
  if (cmd === 'status') return state ? liveStatus(state, projectDir) : { slug: info.slug, projectDir, status: 'stopped', running: false };
  if (cmd === 'test') return testSuites(projectDir, manifest, argv.filter(a => !['--', '--install', '--down'].includes(a)), { install: argv.includes('--install'), down: argv.includes('--down') });
  const fallback = state || { slug: info.slug, name: manifest.name, branch: info.branch, projectDir, apps: {}, services: {} };
  // URLs are only injected for a running env (TB_ENV_RUNNING=0 otherwise).
  const running = !!state && await isRunning(state);
  if (['ci', 'dagger'].includes(cmd)) {
    let module;
    try { module = await import(`./commands/${cmd}.mjs`); }
    catch (e) { if (e.code === 'ERR_MODULE_NOT_FOUND' && e.message.includes(`/commands/${cmd}.mjs`)) throw new Error(`tb ${cmd} is not installed (cli/src/commands/${cmd}.mjs is missing)`); throw e; }
    // Adapters may emit their own JSON. Capture it so the CLI still emits one object.
    const originalWrite = process.stdout.write;
    let emitted = '';
    let exitCode;
    if (json) process.stdout.write = function (chunk, encoding, callback) { emitted += chunk.toString(); if (typeof encoding === 'function') encoding(); else callback?.(); return true; };
    try { exitCode = await module.run({ projectDir, manifest, env: injectedEnv(fallback, {}, running), argv, json }); }
    finally { process.stdout.write = originalWrite; }
    let detail = {};
    if (emitted.trim()) {
      try { detail = JSON.parse(emitted.trim()); }
      catch { console.error(emitted.trim()); }
    }
    return { command: cmd, ...detail, exitCode: Number(exitCode) || 0 };
  }
  if (cmd === 'env') {
    const env = Object.fromEntries(Object.entries(injectedEnv(fallback, {}, running)).filter(([key]) => key.startsWith('TB_')));
    return { env, ...(argv.includes('--shell') ? { shell: Object.entries(env).map(([k, v]) => `export ${k}=${shellQuote(v)}`).join('\n') } : {}) };
  }
  if (cmd === 'exec') {
    const args = argv[0] === '--' ? argv.slice(1) : argv;
    if (!args.length) throw new Error('Usage: tb exec -- <cmd>');
    const result = await runShell(projectDir, '.', args.map(shellQuote).join(' '), injectedEnv(fallback, {}, running), json ? null : process.stdout);
    return { exitCode: result.code, stdout: result.stdout, stderr: result.stderr };
  }
  if (!running) throw new Error(`Environment ${info.slug} is not running; run tb up`);
  if (cmd === 'url') {
    const name = argv.find(a => !a.startsWith('-')) || state.primary;
    const app = state.apps[name];
    if (!app) throw new Error(`Unknown app: ${name}`);
    return { slug: state.slug, app: name, url: app.url, directUrl: app.directUrl, selectedUrl: argv.includes('--direct') ? app.directUrl : app.url };
  }
  if (cmd === 'logs') {
    const follow = argv.includes('-f') || argv.includes('--follow');
    const name = argv.find(a => !a.startsWith('-'));
    if (name && !state.apps[name] && !state.services[name]) throw new Error(`Unknown app/service: ${name}`);
    const hostApps = Object.entries(state.apps).filter(([n, a]) => a.kind === 'host' && (!name || name === n));
    const outputOpts = json ? {} : { stdio: 'inherit' };
    const jobs = hostApps.length ? [command('tail', ['-n', '100', ...(follow ? ['-f'] : []), ...hostApps.map(([, a]) => a.logFile)], { allowFailure: true, ...outputOpts })] : [];
    if (state.compose && (!name || state.apps[name]?.kind !== 'host')) jobs.push(command('docker', composeArgs(state, ['logs', '--tail', '100', ...(follow ? ['--follow'] : []), ...(name ? [name] : [])]), { allowFailure: true, ...outputOpts }));
    const results = await Promise.all(jobs);
    return { logs: results.map(r => r.stdout).join(''), stderr: results.map(r => r.stderr).join(''), exitCode: results.some(r => r.code) ? 1 : 0 };
  }
}
async function main() {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
    const result = await dispatch(opts);
    process.exitCode = result?.exitCode || 0;
    if (opts.json) console.log(JSON.stringify({ ...result, ok: result?.exitCode ? false : true }));
    else if (result.help) console.log(result.help);
    else if (opts.command === 'url') console.log(result.selectedUrl);
    else if (opts.command === 'env') console.log(result.shell || Object.entries(result.env).map(([k, v]) => `${k}=${v}`).join('\n'));
    else if (!['exec', 'logs'].includes(opts.command)) console.log(JSON.stringify(result, null, 2));
  } catch (e) {
    process.exitCode = 1;
    if (opts?.json || process.argv.includes('--json')) console.log(JSON.stringify({ ok: false, error: e.message }));
    else console.error(`tb: ${e.message}`);
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
