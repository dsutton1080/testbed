import fs from 'node:fs/promises';
import path from 'node:path';
import { parse } from 'yaml';
import { exists } from './util.mjs';
const object = v => !!v && typeof v === 'object' && !Array.isArray(v);
const id = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
export function validateManifest(m) {
  const fail = message => { throw new Error(`Invalid testbed.yaml: ${message}`); };
  if (!object(m) || m.version !== 1) fail('version must be 1');
  if (typeof m.name !== 'string' || !/^[a-z0-9-]+$/.test(m.name)) fail('name must match [a-z0-9-]+');
  // Slugs label resources; these are reserved for shared testbed infrastructure.
  if (['router', 'dagger-engine'].includes(m.name)) fail(`name ${m.name} is reserved`);
  for (const key of ['apps', 'services', 'tests']) {
    if (m[key] !== undefined && !object(m[key])) fail(`${key} must be a mapping`);
    for (const [name, value] of Object.entries(m[key] || {})) {
      if (!id.test(name) || !object(value)) fail(`${key}.${name} must have a valid name and mapping`);
      if (['apps', 'tests'].includes(key) && (typeof value.run !== 'string' || !value.run.trim())) fail(`${key}.${name}.run is required`);
      if (value.env !== undefined && !object(value.env)) fail(`${key}.${name}.env must be a mapping`);
      for (const field of ['cwd', 'setup', 'health']) if (value[field] !== undefined && typeof value[field] !== 'string') fail(`${key}.${name}.${field} must be a string`);
      if (value.primary !== undefined && typeof value.primary !== 'boolean') fail(`${key}.${name}.primary must be boolean`);
      if (key === 'tests' && value.needs !== undefined && value.needs !== 'up') fail(`${key}.${name}.needs must be up`);
      if (key === 'tests' && value.install !== undefined && (typeof value.install !== 'string' || !value.install.trim())) fail(`${key}.${name}.install must be a nonempty string`);
    }
  }
  if (m.compose !== undefined) {
    if (!object(m.compose) || !Array.isArray(m.compose.files) || !m.compose.files.length || m.compose.files.some(f => typeof f !== 'string')) fail('compose.files must be a nonempty list');
    if (m.compose.expose !== undefined && !object(m.compose.expose)) fail('compose.expose must be a mapping');
    if (m.compose.env !== undefined && !object(m.compose.env)) fail('compose.env must be a mapping');
    for (const [name, entry] of Object.entries(m.compose.expose || {})) {
      // Either a container port, or { port, health } where health is an HTTP
      // path or false (rely only on the Docker healthcheck).
      const port = object(entry) ? entry.port : entry;
      if (!id.test(name) || !Number.isInteger(port) || port < 1 || port > 65535) fail(`invalid compose.expose.${name}: expected a port or { port, health }`);
      if (object(entry)) {
        for (const key of Object.keys(entry)) if (!['port', 'health'].includes(key)) fail(`compose.expose.${name}.${key} is not supported`);
        if (entry.health !== undefined && entry.health !== false && !(typeof entry.health === 'string' && entry.health.startsWith('/'))) fail(`compose.expose.${name}.health must be a path starting with / or false`);
      }
      if (m.apps?.[name]) fail(`duplicate app ${name}`);
    }
    if (m.compose.primary && !Object.hasOwn(m.compose.expose || {}, m.compose.primary)) fail('compose.primary must name an exposed service');
  }
  if (m.dagger !== undefined) {
    if (!object(m.dagger)) fail('dagger must be a mapping');
    for (const key of Object.keys(m.dagger)) if (key !== 'ignore') fail(`dagger.${key} is not supported`);
    if (m.dagger.ignore !== undefined && (!Array.isArray(m.dagger.ignore) || m.dagger.ignore.some(p => typeof p !== 'string'))) fail('dagger.ignore must be a list of strings');
  }
  const primaryCount = Object.values(m.apps || {}).filter(a => a.primary).length + (m.compose?.primary ? 1 : 0);
  if (primaryCount > 1) fail('only one primary app is allowed');
  return m;
}
export async function findProject(start) {
  let dir = path.resolve(start);
  while (!(await exists(path.join(dir, 'testbed.yaml')))) {
    const parent = path.dirname(dir);
    if (parent === dir) throw new Error(`No testbed.yaml found from ${start}; run tb init`);
    dir = parent;
  }
  return fs.realpath(dir);
}
export async function readManifest(projectDir) { return validateManifest(parse(await fs.readFile(path.join(projectDir, 'testbed.yaml'), 'utf8'))); }
