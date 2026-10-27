import fs from 'node:fs/promises';
import path from 'node:path';
import { parse } from 'yaml';
import { ROOT, template, exists, composeEscape } from './util.mjs';
export async function loadModules(manifest) {
  const result = {};
  for (const [name, params] of Object.entries(manifest.services || {})) {
    const file = path.join(ROOT, 'modules', name, 'module.yml');
    if (!await exists(file)) throw new Error(`Unknown service module: ${name}`);
    const module = parse(await fs.readFile(file, 'utf8'));
    for (const key of Object.keys(params)) if (!Object.hasOwn(module.params || {}, key)) throw new Error(`Unknown ${name} parameter: ${key}`);
    result[name] = { ...module, params: { ...module.params, ...params } };
  }
  return result;
}
export function materializeModules(modules, allocated, context, projectDir) {
  const services = {}, outputs = {};
  let pending = Object.entries(modules);
  let unresolved;
  while (pending.length) {
    const next = [];
    for (const [name, module] of pending) {
      try {
        const ports = Object.fromEntries(Object.keys(module.ports || {}).map(k => [k, allocated[`services.${name}.${k}`]]));
        const local = { ...context, services: { ...context.services, ...outputs }, params: template(module.params, { ...context, services: { ...context.services, ...outputs } }), ports };
        // Substituted values (params, outputs, env) are literal data: escape `$`
        // so Compose does not interpolate them (`pass$word` must stay intact).
        // Intentional `$$`/`${...}` in the module's own service text is kept.
        const service = template(module.service, local, composeEscape);
        const output = template(module.outputs || {}, local);
        service.ports = Object.entries(module.ports || {}).map(([k, target]) => `127.0.0.1:${ports[k]}:${target}`);
        if (name === 'wiremock') service.volumes = [`${composeEscape(path.resolve(projectDir, local.params.mappings))}:/home/wiremock/mappings:ro`];
        if (output.port) output.port = Number(output.port);
        services[name] = service; outputs[name] = output;
      } catch (e) {
        if (!e.message.startsWith('Unknown placeholder:')) throw e;
        unresolved = e; next.push([name, module]);
      }
    }
    if (next.length === pending.length) throw unresolved;
    pending = next;
  }
  return { services, outputs };
}
