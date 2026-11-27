import fs from 'node:fs/promises';
import path from 'node:path';
import { stringify, parse, Document, Scalar, YAMLSeq } from 'yaml';
import { command, template, composeEscape, sleep, exists } from './util.mjs';
import { envDir, stateRoot, isDefaultInstallation } from './state.mjs';
export const INSTALLATION_LABEL = 'dev.testbed.installation';
// Every Docker resource tb creates names its slug AND its installation (state
// root), so two installations never adopt or delete each other's resources.
export const labels = (slug, root = stateRoot()) => ({ 'dev.testbed.managed': 'true', 'dev.testbed.slug': slug, [INSTALLATION_LABEL]: root });
export function generateOverride(serviceNames, exposed, apps, slug, serviceEnv = {}) {
  const doc = new Document({ services: {} });
  for (const name of serviceNames) {
    const resetName = new Scalar(null); resetName.tag = '!reset';
    const resetPorts = new YAMLSeq(); resetPorts.tag = '!reset';
    doc.setIn(['services', name], { container_name: resetName, ports: resetPorts, restart: 'no', labels: labels(slug), ...(serviceEnv[name] ? { environment: serviceEnv[name] } : {}) });
  }
  const publish = { services: Object.fromEntries(Object.entries(exposed).map(([name, entry]) => [name, { ports: [`127.0.0.1:${apps[name].port}:${exposePort(entry)}`] }])) };
  return { reset: String(doc), publish: stringify(publish) };
}
// The Dagger engine carries dev.testbed.managed=true but is shared machine-wide
// infrastructure: no tb lifecycle command may stop or remove it.
export const PROTECTED_PREFIXES = ['dagger-engine'];
export function assertNotProtected(name) {
  const bare = String(name || '').replace(/^\//, '');
  if (PROTECTED_PREFIXES.some(p => bare.startsWith(p))) throw new Error(`Refusing to touch protected container ${bare} (the shared Dagger engine is never stopped by tb)`);
}
export const exposePort = entry => typeof entry === 'object' && entry ? entry.port : entry;
// Owned = both testbed labels for this slug AND this installation. Resources
// created before the installation label existed are accepted only by the
// default installation (all earlier envs lived there).
export function ownedBy(actual, slug, root = stateRoot()) {
  if (actual?.['dev.testbed.managed'] !== 'true' || actual?.['dev.testbed.slug'] !== slug) return false;
  const installation = actual[INSTALLATION_LABEL];
  return installation === undefined ? isDefaultInstallation(root) : installation === root;
}
const ownershipHint = slug => `labels dev.testbed.managed=true, dev.testbed.slug=${slug} and ${INSTALLATION_LABEL}=${stateRoot()}`;
// volumes=false: plain `down` never removes named volumes, so it checks only
// containers and networks (a foreign same-name volume must not block it).
export async function assertProjectOwned(composeProject, slug, { volumes = true } = {}) {
  const kinds = ['container', 'network', ...(volumes ? ['volume'] : [])];
  const groups = await Promise.all(kinds.map(kind => command('docker', [kind === 'container' ? 'ps' : kind, ...(kind === 'container' ? ['-aq'] : ['ls', '-q']), '--filter', `label=com.docker.compose.project=${composeProject}`])));
  for (const [index, group] of groups.entries()) {
    const ids = group.stdout.trim().split(/\s+/).filter(Boolean);
    if (!ids.length) continue;
    const kind = kinds[index];
    const resources = JSON.parse((await command('docker', [kind, 'inspect', ...ids])).stdout);
    for (const resource of resources) {
      if (kind === 'container') assertNotProtected(resource.Name);
      const actual = kind === 'container' ? resource.Config.Labels : resource.Labels;
      if (!ownedBy(actual, slug)) throw new Error(`Refusing to touch ${kind} ${String(resource.Name).replace(/^\//, '')} of compose project ${composeProject}: it lacks ${ownershipHint(slug)} (another testbed installation or not created by tb)`);
    }
  }
}
// Compose acts on volumes/networks by NAME (it adopts an existing volume on up
// and deletes it on down --volumes), whether or not it carries project labels.
// Inspect every name the project resolves to and require the testbed labels.
export async function assertResourcesOwned(resources, slug, { volumes = true } = {}) {
  if (volumes) for (const name of resources?.volumes || []) {
    const r = await command('docker', ['volume', 'inspect', name], { allowFailure: true });
    if (r.code) { if (/no such volume/i.test(r.stderr)) continue; throw new Error(`Cannot inspect volume ${name}: ${r.stderr.trim()}`); }
    for (const volume of JSON.parse(r.stdout)) if (volume.Name === name && !ownedBy(volume.Labels, slug)) throw new Error(`Refusing to use or remove volume ${name}: it exists without ${ownershipHint(slug)} (not created by this testbed installation for this environment). Rename or remove it yourself if it is disposable.`);
  }
  for (const name of resources?.networks || []) {
    // Docker allows duplicate network names; inspect every exact match.
    const ls = await command('docker', ['network', 'ls', '--no-trunc', '--filter', `name=${name}`, '--format', '{{.ID}} {{.Name}}']);
    const ids = ls.stdout.trim().split('\n').filter(Boolean).map(l => l.split(' ')).filter(([, n]) => n === name).map(([id]) => id);
    if (!ids.length) continue;
    for (const network of JSON.parse((await command('docker', ['network', 'inspect', ...ids])).stdout)) if (!ownedBy(network.Labels, slug)) throw new Error(`Refusing to use or remove network ${name}: it exists without ${ownershipHint(slug)} (not created by this testbed installation for this environment).`);
  }
}
// Resolve the concrete volume/network names Compose will use for these files.
export async function resolveResources(projectDir, composeProject, files, env) {
  const args = ['compose', '--project-directory', projectDir, '-p', composeProject, ...files.flatMap(f => ['-f', f]), 'config', '--format', 'json'];
  const config = JSON.parse((await command('docker', args, { cwd: projectDir, env })).stdout);
  const names = kind => Object.entries(config[kind] || {}).map(([key, v]) => v?.name || `${composeProject}_${key}`);
  return { volumes: names('volumes'), networks: names('networks') };
}
// State written before resource names were recorded: derive them from the
// normalized base file (explicit names are always removed, so they are
// project-scoped). Without that file the environment cannot be verified.
async function stateResources(state) {
  if (state.compose.resources) return state.compose.resources;
  const base = state.compose.files.find(f => f.endsWith('compose.base.yml'));
  let doc;
  try { doc = parse(await fs.readFile(base, 'utf8')); }
  catch (e) { throw new Error(`Cannot determine Compose resources for ${state.slug} (${e.message}); refusing to run compose`); }
  return { volumes: Object.keys(doc.volumes || {}).map(k => `${state.composeProject}_${k}`), networks: [...new Set(['default', ...Object.keys(doc.networks || {})])].map(k => `${state.composeProject}_${k}`) };
}
const inside = (parent, child) => { const rel = path.relative(parent, child); return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel); };
// Anonymous volumes whose target lies under a bind mount of a project directory
// make the Docker daemon (root) create the mountpoint on the HOST, inside the
// project. Return those host paths (deepest bind wins) so `down` can remove
// the empty root-owned leftovers. Normalized config uses long-form mounts.
export function anonymousMountpoints(services, projectDir) {
  const result = [];
  for (const [service, spec] of Object.entries(services || {})) {
    const mounts = (spec.volumes || []).filter(m => typeof m === 'object' && m);
    const binds = mounts.filter(m => m.type === 'bind' && typeof m.source === 'string' && path.isAbsolute(m.source) && (m.source === projectDir || inside(projectDir, m.source)));
    for (const anon of mounts.filter(m => m.type === 'volume' && !m.source && typeof m.target === 'string')) {
      const bind = binds.filter(b => inside(b.target, anon.target)).sort((a, b) => b.target.length - a.target.length)[0];
      if (!bind) continue;
      const hostPath = path.join(bind.source, path.relative(bind.target, anon.target));
      if (inside(projectDir, hostPath)) result.push({ service, target: anon.target, hostPath });
    }
  }
  return result;
}
export async function prepareCompose(projectDir, manifest, state, moduleServices, env, context) {
  if (!manifest.compose && !Object.keys(moduleServices).length) return null;
  const dir = envDir(state.slug);
  await fs.mkdir(dir, { recursive: true });
  let base = { services: {} };
  if (manifest.compose) {
    const args = ['compose', '--project-directory', projectDir, '-p', state.composeProject, ...manifest.compose.files.flatMap(f => ['-f', path.resolve(projectDir, template(f, context))]), 'config', '--format', 'json'];
    base = JSON.parse((await command('docker', args, { cwd: projectDir, env: { ...env, ...template(manifest.compose.env || {}, context) } })).stdout);
    delete base.name;
  }
  for (const kind of ['volumes', 'networks']) for (const [name, value] of Object.entries(base[kind] || {})) {
    if (value?.external) throw new Error(`External ${kind} (${name}) are not isolated; use a testbed-specific compose file`);
    if (value) delete value.name; // Replace explicit resource names with project-scoped defaults.
  }
  for (const [name, service] of Object.entries(base.services)) {
    if (moduleServices[name]) throw new Error(`Compose service ${name} collides with a module`);
    if (service.network_mode) throw new Error(`Compose service ${name}: network_mode (${service.network_mode}) is not allowed because it bypasses per-environment network isolation. Create a test-specific compose file (e.g. docker-compose.testbed.yml) without network_mode and list it in compose.files. Host-local dependencies (such as an LLM endpoint running on the host) must use an explicitly reachable address, e.g. http://host.docker.internal:<port> with extra_hosts: ["host.docker.internal:host-gateway"] on the service.`);
    // Existing proxy discovery labels could attach these containers to a homelab proxy.
    const original = service.labels || {};
    for (const key of Object.keys(original)) if (/^(traefik\.|caddy|coolify\.)/.test(key)) delete original[key];
    service.labels = original;
  }
  const mountpoints = anonymousMountpoints(base.services, projectDir);
  Object.assign(base.services, moduleServices);
  // Module volume references belong to this project, like the reused compose file.
  base.volumes ||= {};
  for (const service of Object.values(moduleServices)) for (const mount of service.volumes || []) {
    const source = typeof mount === 'string' ? mount.split(':')[0] : mount.source;
    if (source && !source.includes('/') && !source.startsWith('.')) base.volumes[source] ||= {};
  }
  // Always declare (and label) the default network: module services and any
  // compose service without explicit networks join it, and an undeclared one
  // would be created implicitly without testbed labels.
  base.networks ||= {};
  base.networks.default ||= {};
  for (const kind of ['networks', 'volumes']) for (const [name, value] of Object.entries(base[kind])) {
    base[kind][name] = { ...(value || {}), labels: { ...(value?.labels || {}), ...labels(state.slug) } };
  }
  for (const name of Object.keys(manifest.compose?.expose || {})) if (!base.services[name]) throw new Error(`Exposed compose service ${name} does not exist`);
  // compose.serviceEnv reaches the CONTAINER environment (compose.env only feeds
  // interpolation). Values are templated, then `$`-escaped: they are literal data.
  const serviceEnv = {};
  for (const [name, vars] of Object.entries(manifest.compose?.serviceEnv || {})) {
    if (!base.services[name] || moduleServices[name]) throw new Error(`compose.serviceEnv.${name}: no such compose service`);
    serviceEnv[name] = Object.fromEntries(Object.entries(template(vars, context)).map(([k, v]) => [k, composeEscape(String(v))]));
  }
  const baseFile = path.join(dir, 'compose.base.yml');
  await fs.writeFile(baseFile, stringify(base), { mode: 0o600 });
  const { reset, publish } = generateOverride(Object.keys(base.services), manifest.compose?.expose || {}, state.apps, state.slug, serviceEnv);
  // Reset all original ports first, then add allocated ones in a separate merge layer.
  const resetFile = path.join(dir, 'compose.override.yml');
  const portsFile = path.join(dir, 'compose.ports.yml');
  // Module ports are also reset, so republish them explicitly in the final layer.
  const final = { services: {} };
  for (const [name, service] of Object.entries(moduleServices)) final.services[name] = { ports: service.ports, labels: labels(state.slug) };
  await fs.writeFile(resetFile, reset, { mode: 0o600 });
  Object.assign(final.services, parse(publish).services);
  await fs.writeFile(portsFile, stringify(final), { mode: 0o600 });
  const files = [baseFile, resetFile, portsFile];
  const resources = await resolveResources(projectDir, state.composeProject, files, env);
  return { files, projectDir, resources, mountpoints, expectedServices: Object.entries(base.services).filter(([, s]) => !s.profiles?.length).map(([name]) => name) };
}
export function composeArgs(state, args) {
  return ['compose', '--project-directory', state.compose.projectDir, '-p', state.composeProject, ...state.compose.files.flatMap(f => ['-f', f]), ...args];
}
// onStart runs after the ownership checks, right before Compose mutates anything.
export async function composeUp(state, env, onStart = () => {}) {
  if (!state.compose || state.compose.expectedServices?.length === 0) return;
  await assertProjectOwned(state.composeProject, state.slug);
  await assertResourcesOwned(await stateResources(state), state.slug);
  onStart();
  // --build: without it Compose reuses any existing image for `build:` services,
  // so source/dependency changes since the last build silently go untested.
  // Unchanged sources hit the layer cache, so this is cheap when nothing changed.
  await command('docker', composeArgs(state, ['up', '-d', '--build', '--wait', '--wait-timeout', '120']), { cwd: state.projectDir, env });
}
export async function composeDown(state, volumes = false) {
  if (!state.compose) return;
  await assertProjectOwned(state.composeProject, state.slug, { volumes });
  await assertResourcesOwned(await stateResources(state), state.slug, { volumes });
  const cwd = await fs.access(state.projectDir).then(() => state.projectDir, () => undefined);
  // `down` keeps anonymous volumes (e.g. /app/node_modules) unless --volumes,
  // which would also delete named data volumes. `rm -fsv` removes the project's
  // (ownership-checked) containers together with their anonymous volumes only.
  await command('docker', composeArgs(state, ['rm', '--force', '--stop', '--volumes']), { cwd });
  await command('docker', composeArgs(state, ['down', '--remove-orphans', ...(volumes ? ['--volumes'] : [])]), { cwd });
}
// Live state of this project's containers, keyed by compose service.
export async function composeServiceStates(state) {
  const r = await command('docker', ['ps', '-aq', '--filter', `label=com.docker.compose.project=${state.composeProject}`, '--filter', `label=dev.testbed.slug=${state.slug}`], { allowFailure: true });
  if (r.code) return null;
  const ids = r.stdout.trim().split(/\s+/).filter(Boolean);
  const result = {};
  if (!ids.length) return result;
  for (const c of JSON.parse((await command('docker', ['inspect', ...ids])).stdout)) {
    const service = c.Config?.Labels?.['com.docker.compose.service'];
    if (!service || !ownedBy(c.Config?.Labels, state.slug)) continue;
    const test = c.Config?.Healthcheck?.Test;
    const s = { running: !!c.State?.Running, status: c.State?.Status, exitCode: c.State?.ExitCode, health: c.State?.Health?.Status || null, hasHealthcheck: !!test?.length && test[0] !== 'NONE' };
    // Prefer a running replica when several containers exist for one service.
    if (!result[service] || (s.running && !result[service].running)) result[service] = s;
  }
  return result;
}
// A service is ready when running (and healthy if it has a healthcheck), or
// when it is a recorded one-shot that completed with exit code 0.
export const serviceReady = (s, oneShot = false) => !!s && ((s.running && (!s.hasHealthcheck || s.health === 'healthy')) || (oneShot && !s.running && s.status === 'exited' && s.exitCode === 0));
export const runningServiceCount = services => Object.values(services || {}).filter(s => s.running).length;
// Wait until every expected service is ready (bounded). One-shot services that
// exit 0 count as completed. Failure names the services and tails their logs.
export async function waitComposeServices(state, timeoutMs = 180_000, pollMs = 500) {
  const expected = state.compose?.expectedServices || [];
  if (!expected.length) return { services: {}, completed: [] };
  const deadline = Date.now() + timeoutMs;
  let services = {};
  for (;;) {
    services = await composeServiceStates(state) || {};
    const completed = expected.filter(n => services[n] && !services[n].running && services[n].status === 'exited' && services[n].exitCode === 0);
    const failed = expected.filter(n => services[n] && !services[n].running && ['exited', 'dead'].includes(services[n].status) && services[n].exitCode !== 0);
    const pending = expected.filter(n => !serviceReady(services[n], completed.includes(n)));
    if (!pending.length) return { services, completed };
    if (failed.length || Date.now() >= deadline) {
      const bad = failed.length ? failed : pending;
      const describe = n => services[n] ? `${n} (${services[n].status}${services[n].health ? `, ${services[n].health}` : ''}${services[n].status === 'exited' ? `, exit ${services[n].exitCode}` : ''})` : `${n} (no container)`;
      const logs = await command('docker', composeArgs(state, ['logs', '--no-color', '--tail', '30', ...bad]), { allowFailure: true });
      const tail = `${logs.stdout}${logs.stderr}`.trim().split('\n').slice(-60).join('\n');
      throw new Error(`Compose services not ready ${failed.length ? '(exited)' : `after ${Math.round(timeoutMs / 1000)}s`}: ${bad.map(describe).join(', ')}${tail ? `\n--- compose logs (tail) ---\n${tail}` : ''}`);
    }
    await sleep(pollMs);
  }
}
// Health check for a compose-routed app; see SPEC "compose.expose".
export function composeHealthCheck(entry, hasDockerHealthcheck) {
  const health = typeof entry === 'object' && entry ? entry.health : undefined;
  if (health === false) return { type: 'none' };
  if (typeof health === 'string') return { type: 'http', path: health, accept: 'success' };
  return hasDockerHealthcheck ? { type: 'tcp' } : { type: 'http', path: '/', accept: 'below500' };
}
// ---- P4: root-owned anonymous-volume mountpoints in the project ------------
export const HELPER_IMAGE = 'alpine:3.22';
// Remove a recorded mountpoint only if it (a) did not exist before the env was
// first created, (b) is a real directory (not a symlink) strictly inside the
// project dir, also after resolving symlinks in its parents, (c) is owned by
// root and (d) is empty. Removal is `rmdir` (fails on non-empty) inside a
// throwaway labelled container, since the user cannot remove root-owned dirs.
export async function removableMountpoint(record, projectDir, { lstat = p => fs.lstat(p), readdir = p => fs.readdir(p), realpath = p => fs.realpath(p) } = {}) {
  if (record.preexisted !== false) return { ok: false, reason: 'existed before the environment' };
  const root = await realpath(projectDir).catch(() => null);
  if (!root || !inside(projectDir, record.hostPath)) return { ok: false, reason: 'outside the project dir' };
  const parent = await realpath(path.dirname(record.hostPath)).catch(() => null);
  if (!parent || !(parent === root || inside(root, parent))) return { ok: false, reason: 'parent resolves outside the project dir' };
  const name = path.basename(record.hostPath);
  if (/[,:]/.test(parent) || /[,:]/.test(name)) return { ok: false, reason: 'path contains , or :' };
  let st;
  try { st = await lstat(path.join(parent, name)); } catch { return { ok: false, reason: 'absent' }; }
  if (!st.isDirectory() || st.isSymbolicLink()) return { ok: false, reason: 'not a directory' };
  if (st.uid !== 0) return { ok: false, reason: 'not root-owned' };
  if ((await readdir(path.join(parent, name)).catch(() => ['?'])).length) return { ok: false, reason: 'not empty' };
  return { ok: true, parent, name };
}
export async function cleanupMountpoints(state, deps) {
  const removed = [], kept = [];
  const records = [...(state.compose?.mountpoints || [])].sort((a, b) => b.hostPath.length - a.hostPath.length);
  for (const record of records) {
    const check = await removableMountpoint(record, state.projectDir, deps);
    if (!check.ok) { if (check.reason !== 'absent') kept.push({ path: record.hostPath, reason: check.reason }); continue; }
    const r = await command('docker', ['run', '--rm', '--network', 'none', '--label', 'dev.testbed.managed=true', '--label', `dev.testbed.slug=${state.slug}`, '--label', `${INSTALLATION_LABEL}=${stateRoot()}`, '--mount', `type=bind,source=${check.parent},target=/w`, HELPER_IMAGE, 'rmdir', '--', `/w/${check.name}`], { allowFailure: true });
    if (r.code) kept.push({ path: record.hostPath, reason: `rmdir failed: ${r.stderr.trim()}` });
    else removed.push(record.hostPath);
  }
  return { removed, kept };
}
// Record which mountpoints exist before this env first creates them; keep the
// first observation across later `up`s of the same env.
export async function recordMountpoints(mountpoints, previous = []) {
  return Promise.all(mountpoints.map(async m => {
    const old = previous.find(p => p.hostPath === m.hostPath);
    return { ...m, preexisted: old ? old.preexisted : await exists(m.hostPath) };
  }));
}
