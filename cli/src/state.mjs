import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { parse } from 'yaml';
import { atomicJSON, exists, expandHome, sleep } from './util.mjs';
export function stateRoot() { return path.join(process.env.XDG_STATE_HOME || path.join(os.homedir(), '.local/state'), 'testbed'); }
export const stateFile = slug => path.join(stateRoot(), 'envs', `${slug}.json`);
export const envDir = slug => path.join(stateRoot(), 'envs', slug, '.state');
export async function readState(slug) { try { return JSON.parse(await fs.readFile(stateFile(slug), 'utf8')); } catch (e) { if (e.code === 'ENOENT') return null; throw e; } }
export async function listStates() {
  const dir = path.join(stateRoot(), 'envs');
  await fs.mkdir(dir, { recursive: true });
  return Promise.all((await fs.readdir(dir)).filter(f => f.endsWith('.json')).map(async f => JSON.parse(await fs.readFile(path.join(dir, f), 'utf8'))));
}
export async function saveState(state) { state.updatedAt = new Date().toISOString(); await atomicJSON(stateFile(state.slug), state); }
export async function config() {
  const file = path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'testbed/config.yaml');
  const custom = await exists(file) ? parse(await fs.readFile(file, 'utf8')) : {};
  const c = { maxEnvs: 4, portRange: [21000, 21999], routerPort: 8700, reportsDir: '~/testbed/reports', ...custom };
  if (!Number.isInteger(c.maxEnvs) || c.maxEnvs < 1) throw new Error('maxEnvs must be a positive integer');
  if (!Array.isArray(c.portRange) || c.portRange.length !== 2 || c.portRange.some(p => !Number.isInteger(p)) || c.portRange[0] < 21000 || c.portRange[1] > 21999 || c.portRange[0] > c.portRange[1]) throw new Error('portRange must be within 21000–21999');
  if (c.routerPort !== 8700) throw new Error('This host requires routerPort 8700');
  c.reportsDir = path.resolve(expandHome(c.reportsDir));
  return c;
}
export async function withLock(fn, name = 'ports.lock') {
  await fs.mkdir(stateRoot(), { recursive: true });
  const file = path.join(stateRoot(), name);
  const deadline = Date.now() + 600_000;
  let handle;
  while (!handle) {
    try { handle = await fs.open(file, 'wx', 0o600); }
    catch (e) {
      if (e.code !== 'EEXIST') throw e;
      // Serialize stale-file recovery: two waiters must not unlink a new owner's lock.
      const reaper = `${file}.reap`;
      let reap = false;
      try {
        await fs.mkdir(reaper); reap = true;
        const pid = Number(await fs.readFile(file, 'utf8'));
        if (pid > 0) { try { process.kill(pid, 0); } catch (err) { if (err.code === 'ESRCH') await fs.unlink(file); } }
      } catch (err) { if (!['ENOENT', 'EEXIST'].includes(err.code)) throw err; }
      finally { if (reap) await fs.rmdir(reaper); }
      if (Date.now() > deadline) throw new Error(`Timed out waiting for ${file}`);
      await sleep(50);
    }
  }
  try { await handle.writeFile(String(process.pid)); return await fn(); }
  finally { await handle.close(); await fs.unlink(file).catch(() => {}); }
}
