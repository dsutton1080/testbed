import fs from 'node:fs/promises';
import path from 'node:path';
import { command, sleep } from './util.mjs';
import { stateRoot, listStates, withLock } from './state.mjs';
import { isPortFree } from './ports.mjs';
const NAME = 'testbed-router';
export const ADMIN = '127.0.0.1:2719';
async function inspect() {
  const r = await command('docker', ['container', 'inspect', NAME], { allowFailure: true });
  if (r.code) {
    if (r.stderr.includes('No such')) return null;
    throw new Error(r.stderr || 'Cannot inspect router');
  }
  const c = JSON.parse(r.stdout)[0];
  if (c.Config.Labels?.['dev.testbed.managed'] !== 'true' || c.Config.Labels?.['dev.testbed.slug'] !== 'router') throw new Error(`Refusing to touch unowned container ${NAME}`);
  return c;
}
export async function routerStatus() { const c = await inspect(); return { running: !!c?.State.Running, port: 8700, admin: ADMIN }; }
export function caddyConfig(states) {
  const routes = states.filter(e => e.status === 'running').flatMap(e => Object.values(e.apps || {}).map(a => ({
    match: [{ host: [new URL(a.url).hostname] }],
    handle: [{ handler: 'reverse_proxy', upstreams: [{ dial: `127.0.0.1:${a.port}` }] }],
    terminal: true,
  })));
  routes.push({ handle: [{ handler: 'static_response', status_code: 404, body: 'No testbed route\n' }] });
  return { admin: { listen: ADMIN }, apps: { http: { servers: { testbed: { listen: ['127.0.0.1:8700'], routes, automatic_https: { disable: true } } } } } };
}
export async function routerAction(action) {
  return withLock(async () => {
    const dir = path.join(stateRoot(), 'router');
    await fs.mkdir(dir, { recursive: true });
    const c = await inspect();
    if (action === 'down') {
      if (c) await command('docker', ['rm', '-f', NAME]);
      return { running: false, port: 8700, admin: ADMIN };
    }
    if (!['up', 'reload'].includes(action)) throw new Error('Usage: tb router up|down|reload');
    const payload = caddyConfig(await listStates());
    await fs.writeFile(path.join(dir, 'caddy.json'), JSON.stringify(payload, null, 2));
    if (action === 'reload' && !c?.State.Running) return { running: false, port: 8700, admin: ADMIN, routes: payload.apps.http.servers.testbed.routes.length - 1 };
    if (!c?.State.Running) {
      for (const p of [8700, 2719]) if (!await isPortFree(p)) throw new Error(`Router requires free localhost port ${p}; existing listener left untouched`);
      if (c) await command('docker', ['rm', NAME]);
      await command('docker', ['run', '-d', '--name', NAME, '--network', 'host', '--label', 'dev.testbed.managed=true', '--label', 'dev.testbed.slug=router', '--memory', '128m', '--restart', 'no', '-v', `${dir}:/etc/testbed:ro`, 'caddy:2', 'caddy', 'run', '--config', '/etc/testbed/caddy.json']);
    }
    let last;
    for (let n = 0; n < 80; n++) {
      try {
        const r = await fetch(`http://${ADMIN}/load`, { method: 'POST', headers: { 'content-type': 'application/json', origin: `http://${ADMIN}` }, body: JSON.stringify(payload), signal: AbortSignal.timeout(1000) });
        if (!r.ok) throw new Error(`Caddy reload failed: ${await r.text()}`);
        return { running: true, port: 8700, admin: ADMIN, routes: payload.apps.http.servers.testbed.routes.length - 1 };
      } catch (e) { last = e; await sleep(100); }
    }
    throw last;
  }, 'router.lock');
}
