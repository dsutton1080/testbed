import fs from 'node:fs/promises';
import path from 'node:path';
import { stringify, parse, Document, Scalar, YAMLSeq } from 'yaml';
import { command, template } from './util.mjs';
import { envDir } from './state.mjs';
export const labels = slug => ({ 'dev.testbed.managed': 'true', 'dev.testbed.slug': slug });
export function generateOverride(serviceNames, exposed, apps, slug) {
  const doc = new Document({ services: {} });
  for (const name of serviceNames) {
    const resetName = new Scalar(null); resetName.tag = '!reset';
    const resetPorts = new YAMLSeq(); resetPorts.tag = '!reset';
    doc.setIn(['services', name], { container_name: resetName, ports: resetPorts, restart: 'no', labels: labels(slug) });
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
export const ownedBy = (actual, slug) => actual?.['dev.testbed.managed'] === 'true' && actual?.['dev.testbed.slug'] === slug;
export async function assertProjectOwned(composeProject, slug) {
  const groups = await Promise.all([
    command('docker', ['ps', '-aq', '--filter', `label=com.docker.compose.project=${composeProject}`]),
    command('docker', ['network', 'ls', '-q', '--filter', `label=com.docker.compose.project=${composeProject}`]),
    command('docker', ['volume', 'ls', '-q', '--filter', `label=com.docker.compose.project=${composeProject}`]),
  ]);
  for (const [index, group] of groups.entries()) {
    const ids = group.stdout.trim().split(/\s+/).filter(Boolean);
    if (!ids.length) continue;
    const kind = ['container', 'network', 'volume'][index];
    const resources = JSON.parse((await command('docker', [kind, 'inspect', ...ids])).stdout);
    for (const resource of resources) {
      if (index === 0) assertNotProtected(resource.Name);
      const actual = index === 0 ? resource.Config.Labels : resource.Labels;
      if (!ownedBy(actual, slug)) throw new Error(`Refusing to touch unowned ${kind} ${resource.Name}`);
    }
  }
}
// Compose acts on volumes/networks by NAME (it adopts an existing volume on up
// and deletes it on down --volumes), whether or not it carries project labels.
// Inspect every name the project resolves to and require both testbed labels.
export async function assertResourcesOwned(resources, slug) {
  for (const name of resources?.volumes || []) {
    const r = await command('docker', ['volume', 'inspect', name], { allowFailure: true });
    if (r.code) { if (/no such volume/i.test(r.stderr)) continue; throw new Error(`Cannot inspect volume ${name}: ${r.stderr.trim()}`); }
    for (const volume of JSON.parse(r.stdout)) if (volume.Name === name && !ownedBy(volume.Labels, slug)) throw new Error(`Refusing to use or remove volume ${name}: it exists without labels dev.testbed.managed=true and dev.testbed.slug=${slug} (not created by tb for this environment). Rename or remove it yourself if it is disposable.`);
  }
  for (const name of resources?.networks || []) {
    // Docker allows duplicate network names; inspect every exact match.
    const ls = await command('docker', ['network', 'ls', '--no-trunc', '--filter', `name=${name}`, '--format', '{{.ID}} {{.Name}}']);
    const ids = ls.stdout.trim().split('\n').filter(Boolean).map(l => l.split(' ')).filter(([, n]) => n === name).map(([id]) => id);
    if (!ids.length) continue;
    for (const network of JSON.parse((await command('docker', ['network', 'inspect', ...ids])).stdout)) if (!ownedBy(network.Labels, slug)) throw new Error(`Refusing to use or remove network ${name}: it exists without labels dev.testbed.managed=true and dev.testbed.slug=${slug} (not created by tb for this environment).`);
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
  const baseFile = path.join(dir, 'compose.base.yml');
  await fs.writeFile(baseFile, stringify(base), { mode: 0o600 });
  const { reset, publish } = generateOverride(Object.keys(base.services), manifest.compose?.expose || {}, state.apps, state.slug);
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
  return { files, projectDir, resources, expectedServices: Object.entries(base.services).filter(([, s]) => !s.profiles?.length).map(([name]) => name) };
}
export function composeArgs(state, args) {
  return ['compose', '--project-directory', state.compose.projectDir, '-p', state.composeProject, ...state.compose.files.flatMap(f => ['-f', f]), ...args];
}
export async function composeUp(state, env) {
  if (!state.compose || state.compose.expectedServices?.length === 0) return;
  await assertProjectOwned(state.composeProject, state.slug);
  await assertResourcesOwned(await stateResources(state), state.slug);
  await command('docker', composeArgs(state, ['up', '-d', '--wait', '--wait-timeout', '120']), { cwd: state.projectDir, env });
}
export async function composeDown(state, volumes = false) {
  if (!state.compose) return;
  await assertProjectOwned(state.composeProject, state.slug);
  await assertResourcesOwned(await stateResources(state), state.slug);
  await command('docker', composeArgs(state, ['down', '--remove-orphans', ...(volumes ? ['--volumes'] : [])]), { cwd: await fs.access(state.projectDir).then(() => state.projectDir, () => undefined) });
}
// Whether each running compose service's container defines a Docker healthcheck
// (from the compose file or the image). `up --wait` already waited for it.
export async function serviceHealthchecks(state) {
  const r = await command('docker', ['ps', '-q', '--filter', `label=com.docker.compose.project=${state.composeProject}`, '--filter', `label=dev.testbed.slug=${state.slug}`]);
  const ids = r.stdout.trim().split(/\s+/).filter(Boolean);
  const result = {};
  if (!ids.length) return result;
  for (const c of JSON.parse((await command('docker', ['inspect', ...ids])).stdout)) {
    const test = c.Config?.Healthcheck?.Test;
    result[c.Config?.Labels?.['com.docker.compose.service']] = !!test?.length && test[0] !== 'NONE';
  }
  return result;
}
// Health check for a compose-routed app; see SPEC "compose.expose".
export function composeHealthCheck(entry, hasDockerHealthcheck) {
  const health = typeof entry === 'object' && entry ? entry.health : undefined;
  if (health === false) return { type: 'none' };
  if (typeof health === 'string') return { type: 'http', path: health, accept: 'success' };
  return hasDockerHealthcheck ? { type: 'tcp' } : { type: 'http', path: '/', accept: 'below500' };
}
