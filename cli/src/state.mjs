import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import { parse } from 'yaml';
import { atomicJSON, exists, expandHome } from './util.mjs';
// XDG base directory spec: a relative value is invalid and must be ignored.
export function xdgDir(variable, fallback) {
  const value = process.env[variable];
  return value && path.isAbsolute(value) ? value : path.join(os.homedir(), fallback);
}
export function stateRoot() { return path.join(xdgDir('XDG_STATE_HOME', '.local/state'), 'testbed'); }
export const DEFAULT_STATE_ROOT = () => path.join(os.homedir(), '.local/state', 'testbed');
// The default installation (~/.local/state/testbed) keeps the original names
// (compose project tb-<slug>, router testbed-router on 8700/2719). Any other
// state root is a separate installation whose Docker resources are namespaced
// by a short hash of its state root.
export const isDefaultInstallation = (root = stateRoot()) => path.resolve(root) === path.resolve(DEFAULT_STATE_ROOT());
export const installationHash = (root = stateRoot()) => createHash('sha256').update(path.resolve(root)).digest('hex').slice(0, 8);
export const composeProjectName = (slug, root = stateRoot()) => isDefaultInstallation(root) ? `tb-${slug}` : `tb-${installationHash(root)}-${slug}`;
export const stateFile = slug => path.join(stateRoot(), 'envs', `${slug}.json`);
export const envDir = slug => path.join(stateRoot(), 'envs', slug, '.state');
export async function readState(slug) { try { return JSON.parse(await fs.readFile(stateFile(slug), 'utf8')); } catch (e) { if (e.code === 'ENOENT') return null; throw e; } }
async function readStates(root) {
  const dir = path.join(root, 'envs');
  const files = (await fs.readdir(dir)).filter(f => f.endsWith('.json'));
  return (await Promise.all(files.map(async f => { try { return JSON.parse(await fs.readFile(path.join(dir, f), 'utf8')); } catch (e) { if (e.code === 'ENOENT') return null; throw e; } }))).filter(Boolean);
}
export async function listStates() {
  await fs.mkdir(path.join(stateRoot(), 'envs'), { recursive: true });
  return readStates(stateRoot());
}
// Ports reserved by the default installation's state. A separate installation
// must not hand them out even when nothing listens on them yet (a stopped
// container of the default installation can come back on its reserved port).
// Unreadable/absent default state yields no extra reservations.
export async function defaultInstallationPorts() {
  if (isDefaultInstallation()) return [];
  try { return (await readStates(DEFAULT_STATE_ROOT())).flatMap(s => Object.values(s.ports || {})).filter(Number.isInteger); }
  catch { return []; }
}
export async function saveState(state) { state.updatedAt = new Date().toISOString(); await atomicJSON(stateFile(state.slug), state); }
export async function config() {
  const file = path.join(xdgDir('XDG_CONFIG_HOME', '.config'), 'testbed/config.yaml');
  const custom = await exists(file) ? parse(await fs.readFile(file, 'utf8')) : {};
  const c = { maxEnvs: 4, portRange: [21000, 21999], routerPort: 8700, routerAdminPort: 2719, routerName: 'testbed-router', reportsDir: '~/testbed/reports', ...custom };
  if (!Number.isInteger(c.maxEnvs) || c.maxEnvs < 1) throw new Error('maxEnvs must be a positive integer');
  if (!Array.isArray(c.portRange) || c.portRange.length !== 2 || c.portRange.some(p => !Number.isInteger(p)) || c.portRange[0] < 21000 || c.portRange[1] > 21999 || c.portRange[0] > c.portRange[1]) throw new Error('portRange must be within 21000–21999');
  // The shared router uses 8700/2719; a separate installation (tests, temporary
  // state) must pick its own router name and ports inside the testbed range.
  const testbedPort = p => Number.isInteger(p) && p >= 21000 && p <= 21999;
  if (c.routerPort !== 8700 && !testbedPort(c.routerPort)) throw new Error('routerPort must be 8700 or within 21000–21999');
  if (c.routerAdminPort !== 2719 && !testbedPort(c.routerAdminPort)) throw new Error('routerAdminPort must be 2719 or within 21000–21999');
  if (c.routerPort === c.routerAdminPort) throw new Error('routerPort and routerAdminPort must differ');
  if (typeof c.routerName !== 'string' || !/^testbed-router(?:-[a-z0-9]+)*$/.test(c.routerName)) throw new Error('routerName must be testbed-router or testbed-router-<suffix> ([a-z0-9-])');
  // A scratch installation must never claim the shared router's identity, even
  // while the real router is absent (it would then own testbed-router/8700/2719).
  if (!isDefaultInstallation()) {
    const shared = [c.routerName === 'testbed-router' && 'routerName testbed-router', c.routerPort === 8700 && 'routerPort 8700', c.routerAdminPort === 2719 && 'routerAdminPort 2719'].filter(Boolean);
    if (shared.length) throw new Error(`This testbed installation (state root ${stateRoot()}) is not the default (${DEFAULT_STATE_ROOT()}), so it must not use the shared router's ${shared.join(', ')}. Set routerName: testbed-router-<suffix>, routerPort and routerAdminPort (21000–21999) in ${file}.`);
  }
  c.reportsDir = path.resolve(expandHome(c.reportsDir));
  return c;
}
// Kernel-released advisory lock (flock(2) via util-linux flock(1)).
// Node opens the lock file (O_CLOEXEC, so app processes never inherit it) and
// hands the descriptor to `flock -x 3`, which locks the shared open file
// description and exits. The lock then lives exactly as long as this process's
// descriptor: it is released on close or when the process dies for any reason
// (crash, SIGKILL), so there is no stale-lock recovery, no PID reuse ambiguity
// and no window in which a waiter can delete another owner's lock. The lock
// file is never unlinked (unlinking flock files reintroduces races). Its
// contents are informational only (current holder, for error messages).
// Locks are re-entrant within one async call chain (e.g. `tb test` holding the
// env lock calls `up`), tracked with AsyncLocalStorage.
const heldLocks = new AsyncLocalStorage();
export async function withLock(fn, name = 'ports.lock', { wait = true, timeoutMs = 600_000 } = {}) {
  const file = path.join(stateRoot(), name);
  const held = heldLocks.getStore() || new Set();
  if (held.has(file)) return fn();
  await fs.mkdir(path.dirname(file), { recursive: true });
  const handle = await fs.open(file, 'a', 0o600);
  try {
    const args = ['-x', ...(wait ? ['-w', String(Math.max(1, Math.ceil(timeoutMs / 1000)))] : ['-n']), '3'];
    const code = await new Promise((resolve, reject) => {
      const child = spawn('flock', args, { stdio: ['ignore', 'ignore', 'pipe', handle.fd] });
      let stderr = '';
      child.stderr.on('data', d => { stderr += d; });
      child.once('error', e => reject(e.code === 'ENOENT' ? new Error('flock(1) from util-linux is required for testbed locking') : e));
      child.once('close', (status, signal) => resolve(status ?? (signal ? 128 : 1)));
    });
    if (code !== 0) {
      let holder = 'another tb process';
      try { const h = JSON.parse(await fs.readFile(file, 'utf8')); holder = `PID ${h.pid} (${h.command}) since ${h.since}`; } catch {}
      throw new Error(`${wait ? 'Timed out waiting for' : 'Could not acquire'} ${file}; held by ${holder}`);
    }
    await handle.truncate(0);
    await handle.write(JSON.stringify({ pid: process.pid, command: process.argv.slice(2).join(' '), since: new Date().toISOString() }));
    return await heldLocks.run(new Set([...held, file]), fn);
  } finally { await handle.close(); }
}
// Per-environment lifecycle lock: up/down/test of one slug serialize, different
// slugs run in parallel. The global ports.lock is held only for allocation.
export const envLockName = slug => path.join('locks', `${slug}.lock`);
export const ENV_LOCK_TIMEOUT_MS = 30 * 60_000;
export const withEnvLock = (slug, fn, opts = {}) => withLock(fn, envLockName(slug), { timeoutMs: ENV_LOCK_TIMEOUT_MS, ...opts });
