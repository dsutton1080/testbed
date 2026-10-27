import fs from 'node:fs/promises';
import path from 'node:path';
import { stringify, Document, Scalar, YAMLSeq } from 'yaml';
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
  const publish = { services: Object.fromEntries(Object.entries(exposed).map(([name, port]) => [name, { ports: [`127.0.0.1:${apps[name].port}:${port}`] }])) };
  return { reset: String(doc), publish: stringify(publish) };
}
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
      const actual = index === 0 ? resource.Config.Labels : resource.Labels;
      if (actual?.['dev.testbed.managed'] !== 'true' || actual?.['dev.testbed.slug'] !== slug) throw new Error(`Refusing to touch unowned ${kind} ${resource.Name}`);
    }
  }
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
    if (service.network_mode) throw new Error(`Compose service ${name}: network_mode must be omitted for isolation`);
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
  base.networks ||= { default: {} };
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
  const { parse } = await import('yaml');
  Object.assign(final.services, parse(publish).services);
  await fs.writeFile(portsFile, stringify(final), { mode: 0o600 });
  return { files: [baseFile, resetFile, portsFile], projectDir, expectedServices: Object.entries(base.services).filter(([, s]) => !s.profiles?.length).map(([name]) => name) };
}
export function composeArgs(state, args) {
  return ['compose', '--project-directory', state.compose.projectDir, '-p', state.composeProject, ...state.compose.files.flatMap(f => ['-f', f]), ...args];
}
export async function composeUp(state, env) {
  if (!state.compose || state.compose.expectedServices?.length === 0) return;
  await assertProjectOwned(state.composeProject, state.slug);
  await command('docker', composeArgs(state, ['up', '-d', '--wait', '--wait-timeout', '120']), { cwd: state.projectDir, env });
}
export async function composeDown(state, volumes = false) {
  if (!state.compose) return;
  await assertProjectOwned(state.composeProject, state.slug);
  await command('docker', composeArgs(state, ['down', '--remove-orphans', ...(volumes ? ['--volumes'] : [])]), { cwd: await fs.access(state.projectDir).then(() => state.projectDir, () => undefined) });
}
