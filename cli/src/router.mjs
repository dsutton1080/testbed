import fs from 'node:fs/promises';
import path from 'node:path';
import { command, sleep } from './util.mjs';
import { stateRoot, listStates, withLock, config } from './state.mjs';
import { isPortFree } from './ports.mjs';
import { assertNotProtected } from './compose.mjs';
export const INSTALLATION_LABEL = 'dev.testbed.installation';
const routerDir = () => path.join(stateRoot(), 'router');
export const endpoints = cfg => ({ name: cfg.routerName, port: cfg.routerPort, admin: `127.0.0.1:${cfg.routerAdminPort}` });
// Router name and admin endpoint are machine-global, while routes come from the
// state directory. A router therefore belongs to exactly one installation
// (state root), recorded as a label. Routers created before the label existed
// are recognised by their bind-mounted config directory instead.
export function routerOwnership(container, root = stateRoot()) {
  const labels = container.Config?.Labels || {};
  const name = container.Name?.replace(/^\//, '');
  if (labels['dev.testbed.managed'] !== 'true' || labels['dev.testbed.slug'] !== 'router') return { owned: false, fatal: true, reason: `Refusing to touch unowned container ${name} (missing testbed router labels)` };
  // Legacy routers bind-mount <stateRoot>/router at /etc/testbed.
  const mount = (container.Mounts || []).find(m => m.Destination === '/etc/testbed')?.Source;
  const installation = labels[INSTALLATION_LABEL] ?? (mount && path.basename(mount) === 'router' ? path.dirname(mount) : undefined);
  if (installation !== root) return { owned: false, installation, reason: `Router ${name} belongs to another testbed installation (${installation || 'unknown'}), not ${root}. Refusing to reload or remove it. Set routerName, routerPort and routerAdminPort in this installation's config.yaml to run a separate router.` };
  return { owned: true, installation };
}
async function inspect(cfg) {
  const r = await command('docker', ['container', 'inspect', cfg.routerName], { allowFailure: true });
  if (r.code) {
    if (/No such (container|object)/i.test(r.stderr)) return null;
    throw new Error(r.stderr || 'Cannot inspect router');
  }
  const container = JSON.parse(r.stdout)[0];
  assertNotProtected(container.Name?.replace(/^\//, ''));
  const ownership = routerOwnership(container);
  if (ownership.fatal) throw new Error(ownership.reason);
  return { container, ...ownership };
}
export async function routerStatus() {
  const cfg = await config();
  const c = await inspect(cfg);
  return { ...endpoints(cfg), running: !!c?.container.State.Running, owned: c ? c.owned : null, ...(c && !c.owned ? { installation: c.installation, error: c.reason } : {}) };
}
export function caddyConfig(states, cfg = { routerPort: 8700, routerAdminPort: 2719 }) {
  const routes = states.filter(e => e.status === 'running').flatMap(e => Object.values(e.apps || {}).map(a => ({
    match: [{ host: [new URL(a.url).hostname] }],
    handle: [{ handler: 'reverse_proxy', upstreams: [{ dial: `127.0.0.1:${a.port}` }] }],
    terminal: true,
  })));
  routes.push({ handle: [{ handler: 'static_response', status_code: 404, body: 'No testbed route\n' }] });
  return { admin: { listen: `127.0.0.1:${cfg.routerAdminPort}` }, apps: { http: { servers: { testbed: { listen: [`127.0.0.1:${cfg.routerPort}`], routes, automatic_https: { disable: true } } } } } };
}
// skipForeign: environment cleanup only needs to remove its own routes. A router
// owned by another installation never contained them, so leave it untouched.
export async function routerAction(action, { skipForeign = false } = {}) {
  if (!['up', 'down', 'reload'].includes(action)) throw new Error('Usage: tb router up|down|reload');
  const cfg = await config();
  const info = endpoints(cfg);
  return withLock(async () => {
    const dir = routerDir();
    await fs.mkdir(dir, { recursive: true });
    const c = await inspect(cfg);
    if (c && !c.owned) {
      if (skipForeign) return { ...info, running: false, skipped: c.reason };
      throw new Error(c.reason);
    }
    if (action === 'down') {
      if (c) await command('docker', ['rm', '-f', cfg.routerName]);
      return { ...info, running: false };
    }
    const payload = caddyConfig(await listStates(), cfg);
    const routes = payload.apps.http.servers.testbed.routes.length - 1;
    await fs.writeFile(path.join(dir, 'caddy.json'), JSON.stringify(payload, null, 2));
    if (action === 'reload' && !c?.container.State.Running) return { ...info, running: false, routes };
    if (!c?.container.State.Running) {
      for (const p of [cfg.routerPort, cfg.routerAdminPort]) if (!await isPortFree(p)) throw new Error(`Router requires free localhost port ${p}; existing listener left untouched`);
      if (c) await command('docker', ['rm', cfg.routerName]);
      await command('docker', ['run', '-d', '--name', cfg.routerName, '--network', 'host', '--label', 'dev.testbed.managed=true', '--label', 'dev.testbed.slug=router', '--label', `${INSTALLATION_LABEL}=${stateRoot()}`, '--memory', '128m', '--restart', 'no', '-v', `${dir}:/etc/testbed:ro`, 'caddy:2', 'caddy', 'run', '--config', '/etc/testbed/caddy.json']);
    }
    let last;
    for (let n = 0; n < 80; n++) {
      try {
        const r = await fetch(`http://${info.admin}/load`, { method: 'POST', headers: { 'content-type': 'application/json', origin: `http://${info.admin}` }, body: JSON.stringify(payload), signal: AbortSignal.timeout(1000) });
        if (!r.ok) throw new Error(`Caddy reload failed: ${await r.text()}`);
        return { ...info, running: true, routes };
      } catch (e) { last = e; await sleep(100); }
    }
    throw last;
  }, 'router.lock');
}
