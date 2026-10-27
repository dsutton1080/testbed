import fs from 'node:fs/promises';
import path from 'node:path';
import { stateRoot, listStates, saveState, stateFile, readState, withLock, config } from './state.mjs';
import { makeSlug, gitInfo } from './slug.mjs';
import { loadModules, materializeModules } from './modules.mjs';
import { allocatePorts } from './ports.mjs';
import { template, exists, command } from './util.mjs';
import { prepareCompose, composeUp, composeDown, assertProjectOwned, serviceHealthchecks, composeHealthCheck } from './compose.mjs';
import { startApp, stopApp, waitHealth, processAlive } from './runner.mjs';
import { routerAction } from './router.mjs';
export async function identity(projectDir, manifest) {
  const envs = await listStates();
  const { branch, commit } = await gitInfo(projectDir);
  const existing = envs.find(e => e.projectDir === projectDir && e.name === manifest.name && e.branch === branch);
  return { slug: existing?.slug || makeSlug(manifest.name, branch, projectDir, envs), branch, commit, existing };
}
export function injectedEnv(state, extras = {}) {
  const primary = state?.apps?.[state.primary];
  const result = { TB_SLUG: state?.slug || '', TB_PROJECT_DIR: state?.projectDir || '', TB_BASE_URL: primary?.url || '', TB_BASE_URL_DIRECT: primary?.directUrl || '', TB_RUN_ID: '', TB_RESULTS_DIR: '', TB_ALLURE_RESULTS_DIR: '', TB_SUITE: '' };
  const upper = s => s.toUpperCase().replaceAll('-', '_');
  for (const [name, app] of Object.entries(state?.apps || {})) result[`TB_${upper(name)}_URL`] = app.url;
  for (const [name, service] of Object.entries(state?.services || {})) if (service.url) result[`TB_SERVICE_${upper(name)}_URL`] = service.url;
  return { ...process.env, ...result, ...extras };
}
export const templateContext = state => ({ slug: state.slug, apps: state.apps, services: state.services, env: injectedEnv(state) });
export async function isRunning(state) {
  if (state?.status !== 'running') return false;
  for (const app of Object.values(state.apps || {})) if (app.kind === 'host' && !await processAlive(app)) return false;
  if (state.compose) {
    const r = await command('docker', ['ps', '-q', '--filter', `label=com.docker.compose.project=${state.composeProject}`, '--filter', 'label=dev.testbed.managed=true', '--filter', `label=dev.testbed.slug=${state.slug}`], { allowFailure: true });
    if (r.code) return false;
    const ids = r.stdout.trim().split(/\s+/).filter(Boolean);
    if (!ids.length && state.compose.expectedServices?.length) return false;
    if (ids.length) {
      const containers = JSON.parse((await command('docker', ['inspect', ...ids])).stdout);
      for (const name of state.compose.expectedServices || []) if (!containers.some(c => c.Config.Labels?.['com.docker.compose.service'] === name && c.State.Running && (!c.State.Health || c.State.Health.Status === 'healthy'))) return false;
    }
  }
  return true;
}
async function cleanup(state, volumes) {
  const errors = [];
  for (const app of Object.values(state.apps || {})) if (app.kind === 'host') try { await stopApp(app); } catch (e) { errors.push(e.message); }
  try { await composeDown(state, volumes); } catch (e) { errors.push(e.message); }
  // Remove routes before releasing reservations, including when cleanup fails.
  state.status = errors.length ? 'error' : 'stopping';
  await saveState(state);
  // A router owned by another installation never held these routes: skip it.
  try { await routerAction('reload', { skipForeign: true }); } catch (e) { errors.push(e.message); }
  state.status = errors.length ? 'error' : 'stopped';
  if (!errors.length) { state.ports = {}; for (const app of Object.values(state.apps || {})) { delete app.pid; delete app.processStart; delete app.processToken; delete app.unit; } }
  await saveState(state);
  if (errors.length) throw new Error(`Cleanup incomplete: ${errors.join('; ')}`);
}
export async function up(projectDir, manifest) {
  return withLock(async () => {
    const cfg = await config();
    const info = await identity(projectDir, manifest);
    if (await isRunning(info.existing)) { await routerAction('up'); return info.existing; }
    if (info.existing && info.existing.status !== 'stopped') await cleanup(info.existing, false);
    const states = await listStates();
    if (states.some(e => e.slug === info.slug && (e.projectDir !== projectDir || e.branch !== info.branch) && e.status !== 'stopped')) throw new Error(`Slug collision for ${info.slug}; stop the existing environment before changing this worktree's branch`);
    if (states.filter(e => ['running', 'starting', 'error'].includes(e.status)).length >= cfg.maxEnvs) throw new Error(`maxEnvs limit (${cfg.maxEnvs}) reached; use tb down or tb gc`);
    const modules = await loadModules(manifest);
    const appNames = [...Object.keys(manifest.apps || {}), ...Object.keys(manifest.compose?.expose || {})];
    if (modules.mailpit) {
      if (appNames.includes('mailpit')) throw new Error('mailpit module conflicts with app named mailpit');
      appNames.push('mailpit');
    }
    const keys = [...Object.keys(manifest.apps || {}).map(n => `apps.${n}`), ...Object.keys(manifest.compose?.expose || {}).map(n => `apps.${n}`), ...Object.entries(modules).flatMap(([n, m]) => Object.keys(m.ports || {}).map(k => `services.${n}.${k}`))];
    const ports = await allocatePorts(keys, states, cfg.portRange, [cfg.routerPort, cfg.routerAdminPort]);
    const state = { slug: info.slug, name: manifest.name, projectDir, branch: info.branch, composeProject: `tb-${info.slug}`, ports, apps: {}, services: {}, status: 'starting', createdAt: info.existing?.createdAt || new Date().toISOString() };
    state.primary = Object.entries(manifest.apps || {}).find(([, a]) => a.primary)?.[0] || manifest.compose?.primary || appNames[0] || null;
    for (const name of appNames) {
      const port = ports[`apps.${name}`] || ports[`services.${name}.ui`];
      const host = name === state.primary ? `${state.slug}.localhost` : `${name}.${state.slug}.localhost`;
      state.apps[name] = { kind: manifest.apps?.[name] ? 'host' : 'compose', port, url: `http://${host}:${cfg.routerPort}`, directUrl: `http://127.0.0.1:${port}`, logFile: path.join(stateRoot(), 'logs', state.slug, `${name}.log`) };
    }
    const materialized = materializeModules(modules, ports, { slug: state.slug, apps: state.apps, services: {}, env: process.env }, projectDir);
    state.services = materialized.outputs;
    const context = templateContext(state);
    // Resolve every manifest placeholder before starting any resource.
    for (const [name, spec] of Object.entries(manifest.apps || {})) template(spec, { ...context, port: state.apps[name].port });
    template({ services: manifest.services, compose: manifest.compose, tests: manifest.tests }, context);
    await saveState(state); // Reserve ports before launching any processes.
    try {
      state.compose = await prepareCompose(projectDir, manifest, state, materialized.services, injectedEnv(state), context);
      state.composeRunningServices = Object.values(materialized.services).filter(s => !s.profiles?.length).length + (manifest.compose ? 1 : 0);
      await saveState(state);
      await assertProjectOwned(state.composeProject, state.slug);
      await composeUp(state, injectedEnv(state));
      for (const [name, spec] of Object.entries(manifest.apps || {})) {
        await startApp(projectDir, spec, state.apps[name], context, injectedEnv(state));
        await saveState(state);
      }
      const dockerHealth = state.compose ? await serviceHealthchecks(state) : {};
      for (const [name, app] of Object.entries(state.apps)) {
        const check = app.kind === 'host'
          ? { type: 'http', path: template(manifest.apps[name].health || '/', { ...context, port: app.port }), accept: 'success' }
          : composeHealthCheck(manifest.compose?.expose?.[name], !!dockerHealth[name]);
        await waitHealth(app, check, 120_000, app.kind === 'host');
      }
      state.status = 'running'; await saveState(state);
      await routerAction('up');
      return state;
    } catch (e) {
      try { await cleanup(state, false); } catch (cleanupError) { e.message += `; ${cleanupError.message}`; }
      throw e;
    }
  });
}
export async function down(state, volumes = false) {
  if (!state) return { status: 'stopped' };
  return withLock(async () => {
    const current = await readState(state.slug);
    if (!current) return { slug: state.slug, status: 'stopped' };
    await cleanup(current, volumes); return current;
  });
}
export async function listEnvs() {
  return Promise.all((await listStates()).map(async e => ({ ...e, stale: !await exists(e.projectDir), running: await isRunning(e) })));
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
