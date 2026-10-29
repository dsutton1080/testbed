import fs from 'node:fs/promises';
import path from 'node:path';
import { stateRoot, listStates, saveState, stateFile, readState, withLock, withEnvLock, config, composeProjectName, defaultInstallationPorts } from './state.mjs';
import { makeSlug, gitInfo } from './slug.mjs';
import { loadModules, materializeModules } from './modules.mjs';
import { allocatePorts } from './ports.mjs';
import { template, exists } from './util.mjs';
import { prepareCompose, composeUp, composeDown, composeHealthCheck, composeServiceStates, serviceReady, runningServiceCount, waitComposeServices, recordMountpoints, cleanupMountpoints } from './compose.mjs';
import { startApp, stopApp, waitHealth, processAlive, tokenProcesses } from './runner.mjs';
import { routerAction } from './router.mjs';
import { randomBytes } from 'node:crypto';
export async function identity(projectDir, manifest) {
  const envs = await listStates();
  const { branch, commit } = await gitInfo(projectDir);
  const existing = envs.find(e => e.projectDir === projectDir && e.name === manifest.name && e.branch === branch);
  return { slug: existing?.slug || makeSlug(manifest.name, branch, projectDir, envs), branch, commit, existing };
}
const upper = s => s.toUpperCase().replaceAll('-', '_');
// URL-like variables tb injects; inherited copies (e.g. tb run from inside a
// tb exec) are always dropped so a stopped env never leaks stale URLs.
const INJECTED_URL = /^TB_(BASE_URL|BASE_URL_DIRECT|SERVICE_[A-Z0-9_]+_URL|[A-Z0-9_]+_URL|ENV_RUNNING)$/;
// running: URL variables are injected only for a running env (a stopped env's
// routed URL is a router 404). TB_ENV_RUNNING tells suites which case applies.
export function injectedEnv(state, extras = {}, running = state?.status === 'running') {
  const base = Object.fromEntries(Object.entries(process.env).filter(([k]) => !INJECTED_URL.test(k)));
  const result = { TB_SLUG: state?.slug || '', TB_PROJECT_DIR: state?.projectDir || '', TB_ENV_RUNNING: running ? '1' : '0', TB_RUN_ID: '', TB_RESULTS_DIR: '', TB_ALLURE_RESULTS_DIR: '', TB_SUITE: '' };
  if (running) {
    const primary = state?.apps?.[state.primary];
    result.TB_BASE_URL = primary?.url || '';
    result.TB_BASE_URL_DIRECT = primary?.directUrl || '';
    for (const [name, app] of Object.entries(state?.apps || {})) if (app.url) result[`TB_${upper(name)}_URL`] = app.url;
    for (const [name, service] of Object.entries(state?.services || {})) if (service.url) result[`TB_SERVICE_${upper(name)}_URL`] = service.url;
  }
  return { ...base, ...result, ...extras };
}
// Templating happens while an env is being brought up: its URLs are valid.
export const templateContext = state => ({ slug: state.slug, apps: state.apps, services: state.services, env: injectedEnv(state, {}, true) });
export async function isRunning(state) {
  if (state?.status !== 'running') return false;
  for (const app of Object.values(state.apps || {})) if (app.kind === 'host' && !await processAlive(app)) return false;
  if (state.compose?.expectedServices?.length) {
    const services = await composeServiceStates(state);
    if (!services) return false;
    for (const name of state.compose.expectedServices) if (!serviceReady(services[name], state.compose.completedServices?.includes(name))) return false;
  }
  return true;
}
// What is actually alive for an env, independent of its recorded status.
export async function liveness(state) {
  let hostApps = 0;
  for (const app of Object.values(state?.apps || {})) if (app.kind === 'host' && (await processAlive(app) || (await tokenProcesses(app.processToken)).length)) hostApps++;
  const services = state?.compose ? await composeServiceStates(state) || {} : {};
  const runningContainers = runningServiceCount(services);
  return { hostApps, runningContainers, containers: Object.keys(services).length, any: hostApps > 0 || runningContainers > 0 };
}
const hasApps = state => Object.keys(state?.apps || {}).length > 0;
async function cleanup(state, volumes) {
  const errors = [], warnings = [];
  for (const app of Object.values(state.apps || {})) if (app.kind === 'host') try { const r = await stopApp(app); warnings.push(...(r?.warnings || [])); } catch (e) { errors.push(e.message); }
  let mountpoints;
  try {
    await composeDown(state, volumes);
    // Root-owned empty mountpoints Docker created inside the project (P4).
    if (state.compose?.mountpoints?.length) {
      mountpoints = await cleanupMountpoints(state);
      for (const k of mountpoints.kept) if (!/existed before|not empty|not root-owned/.test(k.reason)) warnings.push(`kept ${k.path}: ${k.reason}`);
    }
  } catch (e) { errors.push(e.message); }
  // Remove routes before releasing reservations, including when cleanup fails.
  state.status = errors.length ? 'error' : 'stopping';
  await saveState(state);
  // A router owned by another installation never held these routes: skip it.
  // Envs without apps never registered routes and never need the router.
  if (hasApps(state)) try { await routerAction('reload', { skipForeign: true }); } catch (e) { errors.push(e.message); }
  state.status = errors.length ? 'error' : 'stopped';
  if (!errors.length) {
    // A stopped env reserves nothing and has no reachable URLs.
    state.ports = {}; state.services = {}; delete state.upId;
    delete state.composeRunningServices; delete state.composeServices;
    for (const app of Object.values(state.apps || {})) for (const key of ['pid', 'processStart', 'processToken', 'unit', 'cgroup', 'sid', 'port', 'url', 'directUrl']) delete app[key];
  }
  if (errors.length) state.lastError = errors.join('; '); else delete state.lastError;
  await saveState(state);
  if (errors.length) throw new Error(`Cleanup incomplete: ${errors.join('; ')}`);
  return { warnings, ...(mountpoints ? { removedMountpoints: mountpoints.removed, keptMountpoints: mountpoints.kept } : {}) };
}
export async function up(projectDir, manifest) {
  let info = await identity(projectDir, manifest);
  // The env lock is keyed by slug; if another worktree claimed the slug while
  // we waited, identity yields a different (hashed) slug: take that lock.
  for (let attempt = 0; ; attempt++) {
    const result = await withEnvLock(info.slug, async () => {
      const current = await identity(projectDir, manifest);
      if (current.slug !== info.slug) return { retry: current };
      return { value: await upLocked(projectDir, manifest, current) };
    });
    if (!result.retry) return result.value;
    if (attempt >= 3) throw new Error(`Environment slug for ${projectDir} kept changing; retry tb up`);
    info = result.retry;
  }
}
async function upLocked(projectDir, manifest, info) {
  const cfg = await config();
  const existing = info.existing;
  if (await isRunning(existing)) { if (hasApps(existing)) await routerAction('up'); return existing; }
  let recovered = false;
  if (existing && existing.status !== 'stopped') {
    // State from a session that died (or a failed run): never adopt it silently.
    const alive = await liveness(existing);
    recovered = true;
    console.error(`tb: notice: recovering ${existing.slug}: state says "${existing.status}" (created ${existing.createdAt}) but ${alive.any ? `only part of it is alive (${alive.hostApps} host app(s), ${alive.runningContainers} running container(s)); cleaning up` : 'nothing is alive (stale state from an earlier session)'}; starting fresh`);
    await cleanup(existing, false);
  }
  const modules = await loadModules(manifest);
  const appNames = [...Object.keys(manifest.apps || {}), ...Object.keys(manifest.compose?.expose || {})];
  if (modules.mailpit) {
    if (appNames.includes('mailpit')) throw new Error('mailpit module conflicts with app named mailpit');
    appNames.push('mailpit');
  }
  const keys = [...Object.keys(manifest.apps || {}).map(n => `apps.${n}`), ...Object.keys(manifest.compose?.expose || {}).map(n => `apps.${n}`), ...Object.entries(modules).flatMap(([n, m]) => Object.keys(m.ports || {}).map(k => `services.${n}.${k}`))];
  const foreignPorts = await defaultInstallationPorts();
  // Global lock only for checks + allocation + persisting the reservation;
  // builds, container starts and health checks run outside it (N8).
  const { state, materialized, context } = await withLock(async () => {
    const states = await listStates();
    if (states.some(e => e.slug === info.slug && (e.projectDir !== projectDir || e.branch !== info.branch) && e.status !== 'stopped')) throw new Error(`Slug collision for ${info.slug}; stop the existing environment before changing this worktree's branch`);
    if (states.filter(e => e.slug !== info.slug && ['running', 'starting', 'error', 'stopping'].includes(e.status)).length >= cfg.maxEnvs) throw new Error(`maxEnvs limit (${cfg.maxEnvs}) reached; use tb down or tb gc`);
    const ports = await allocatePorts(keys, states.filter(e => e.slug !== info.slug), cfg.portRange, [cfg.routerPort, cfg.routerAdminPort, ...foreignPorts]);
    // upId is new on every start (createdAt survives restarts): it identifies who
    // started the env, so a caller can stop only an env it brought up itself.
    const state = { slug: info.slug, name: manifest.name, projectDir, branch: info.branch, composeProject: existing?.composeProject || composeProjectName(info.slug), ports, apps: {}, services: {}, status: 'starting', createdAt: (!recovered && existing?.createdAt) || new Date().toISOString(), upId: randomBytes(8).toString('hex') };
    state.primary = Object.entries(manifest.apps || {}).find(([, a]) => a.primary)?.[0] || manifest.compose?.primary || appNames[0] || null;
    for (const name of appNames) {
      const port = ports[`apps.${name}`] || ports[`services.${name}.ui`];
      const host = name === state.primary ? `${state.slug}.localhost` : `${name}.${state.slug}.localhost`;
      state.apps[name] = { kind: manifest.apps?.[name] ? 'host' : 'compose', port, url: `http://${host}:${cfg.routerPort}`, directUrl: `http://127.0.0.1:${port}`, logFile: path.join(stateRoot(), 'logs', state.slug, `${name}.log`) };
    }
    const materialized = materializeModules(modules, ports, { slug: state.slug, apps: state.apps, services: {}, env: process.env }, projectDir);
    state.services = materialized.outputs;
    const context = templateContext(state);
    // Resolve every manifest placeholder before reserving or starting anything.
    for (const [name, spec] of Object.entries(manifest.apps || {})) template(spec, { ...context, port: state.apps[name].port });
    template({ services: manifest.services, compose: manifest.compose, tests: manifest.tests }, context);
    await saveState(state); // Reserve ports before launching any processes.
    return { state, materialized, context };
  });
  let started = false;
  try {
    const previousMountpoints = existing?.compose?.mountpoints;
    state.compose = await prepareCompose(projectDir, manifest, state, materialized.services, injectedEnv(state, {}, true), context);
    if (state.compose) state.compose.mountpoints = await recordMountpoints(state.compose.mountpoints, previousMountpoints);
    await saveState(state);
    if (state.compose) {
      await composeUp(state, injectedEnv(state, {}, true), () => { started = true; });
      // `up --wait` can return before every service is up; wait for all (P1).
      const { services, completed } = await waitComposeServices(state);
      state.compose.completedServices = completed;
      state.composeServices = Object.fromEntries(Object.entries(services).map(([n, s]) => [n, completed.includes(n) ? 'completed' : s.health || s.status]));
      state.composeRunningServices = runningServiceCount(services);
      await saveState(state);
    }
    for (const [name, spec] of Object.entries(manifest.apps || {})) {
      started = true;
      await startApp(projectDir, spec, state.apps[name], context, injectedEnv(state, {}, true));
      await saveState(state);
    }
    const dockerHealth = state.compose ? await composeServiceStates(state) || {} : {};
    for (const [name, app] of Object.entries(state.apps)) {
      const check = app.kind === 'host'
        ? { type: 'http', path: template(manifest.apps[name].health || '/', { ...context, port: app.port }), accept: 'success' }
        : composeHealthCheck(manifest.compose?.expose?.[name], !!dockerHealth[name]?.hasHealthcheck);
      await waitHealth(app, check, 120_000, app.kind === 'host');
    }
    state.status = 'running'; await saveState(state);
    if (hasApps(state)) await routerAction('up');
    return recovered ? { ...state, recovered: true } : state;
  } catch (e) {
    try { await cleanup(state, false); }
    catch (cleanupError) {
      e.message += `; ${cleanupError.message}`;
      // Nothing was started (refused before compose up / app start): the
      // reservation protects nothing, so release it instead of leaving `error`.
      if (!started) { state.ports = {}; state.status = 'stopped'; await saveState(state); }
    }
    throw e;
  }
}
// upId: stop only if the env is still the one started with that upId (another
// session restarted it otherwise); a mismatch stops nothing and exits 2.
export async function down(state, volumes = false, { upId } = {}) {
  if (!state) return { status: 'stopped' };
  return withEnvLock(state.slug, async () => {
    const current = await readState(state.slug);
    if (!current) return { slug: state.slug, status: 'stopped' };
    if (upId !== undefined && current.status !== 'stopped' && current.upId !== upId) return { slug: current.slug, status: current.status, upId: current.upId ?? null, expectedUpId: upId, stopped: false, reason: 'upId mismatch: the environment was started by another session; not stopping it', exitCode: 2 };
    const extra = await cleanup(current, volumes);
    return { ...current, ...extra };
  });
}
// Status as observed now: recorded state plus what is actually alive.
export async function liveStatus(state, projectDir = state?.projectDir) {
  const running = await isRunning(state);
  const live = state?.compose ? runningServiceCount(await composeServiceStates(state) || {}) : 0;
  const result = { ...state, running, stale: false };
  if (state?.compose) result.composeRunningServices = live;
  if (!await exists(projectDir)) Object.assign(result, { stale: true, staleReason: 'projectDir missing' });
  else if (['running', 'starting'].includes(state?.status) && !running && !(await liveness(state)).any) Object.assign(result, { stale: true, staleReason: 'nothing alive (state from a dead session)' });
  return result;
}
export async function listEnvs({ name, running } = {}) {
  const envs = await Promise.all((await listStates()).filter(e => !name || e.name === name).map(e => liveStatus(e)));
  return running ? envs.filter(e => e.running) : envs;
}
export async function gc() {
  // Only environments from this installation's state are touched; their
  // containers are verified by label (never the Dagger engine or the router).
  const removed = [], failed = [];
  for (const state of await listStates()) if (!await exists(state.projectDir)) {
    try { await down(state); await fs.unlink(stateFile(state.slug)); removed.push(state.slug); }
    catch (e) { failed.push({ slug: state.slug, error: e.message }); }
  }
  return { removed, failed, exitCode: failed.length ? 1 : 0 };
}
