import fs from 'node:fs/promises';
import { openSync, closeSync, createWriteStream, statSync } from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { available, command, exists, sleep, template } from './util.mjs';
export async function shellInvocation(projectDir, script) {
  const mise = (await exists(path.join(projectDir, '.mise.toml')) || await exists(path.join(projectDir, '.tool-versions'))) && await available('mise');
  return mise ? ['mise', ['exec', '--', 'bash', '-c', script]] : ['bash', ['-c', script]];
}
export async function runShell(projectDir, cwd, script, env, output) {
  const [bin, args] = await shellInvocation(projectDir, script);
  return command(bin, args, { cwd: path.resolve(projectDir, cwd || '.'), env, output, allowFailure: true });
}
export async function processStart(pid) {
  try { return (await fs.readFile(`/proc/${pid}/stat`, 'utf8')).split(') ')[1].split(' ')[19]; } catch { return null; }
}
export async function processAlive(app) {
  if (!app.pid || !app.processStart) return false;
  return await processStart(app.pid) === app.processStart;
}
// Host apps run inside a transient systemd user scope when a user manager is
// available: stopping the unit kills the whole cgroup, including descendants
// that escaped the process group (setsid, double fork, `env -i`). Without
// systemd we fall back to best-effort matching (see ownedProcesses). Either way
// stopApp verifies nothing it can identify is left.
//
// Agent sessions often lack XDG_RUNTIME_DIR / DBUS_SESSION_BUS_ADDRESS, which
// makes `systemctl --user` fail with "Failed to connect to bus". When they are
// missing and the user's bus socket exists, fill them in.
export function userBusEnv(env = process.env, { uid = process.getuid(), existsSync = p => { try { statSync(p); return true; } catch { return false; } } } = {}) {
  if (env.XDG_RUNTIME_DIR && env.DBUS_SESSION_BUS_ADDRESS) return env;
  const runtime = env.XDG_RUNTIME_DIR || `/run/user/${uid}`;
  const bus = path.join(runtime, 'bus');
  if (!existsSync(bus)) return env;
  return { ...env, XDG_RUNTIME_DIR: runtime, DBUS_SESSION_BUS_ADDRESS: env.DBUS_SESSION_BUS_ADDRESS || `unix:path=${bus}` };
}
const systemctl = args => command('systemctl', ['--user', ...args], { allowFailure: true, env: userBusEnv() }).catch(e => ({ code: 1, stdout: '', stderr: e.message }));
let systemd;
export async function systemdAvailable() {
  if (process.env.TB_NO_SYSTEMD === '1') return false;
  systemd ??= command('systemd-run', ['--user', '--scope', '--quiet', '--collect', 'true'], { allowFailure: true, env: userBusEnv() }).then(r => r.code === 0, () => false);
  return systemd;
}
export function resetSystemdCache() { systemd = undefined; }
// cgroup v2 path of a process ("0::/user.slice/.../tb-app-x.scope").
export async function processCgroup(pid) {
  try { return (await fs.readFile(`/proc/${pid}/cgroup`, 'utf8')).split('\n').find(l => l.startsWith('0::'))?.slice(3) || null; } catch { return null; }
}
const cgroupDir = cgroup => path.join('/sys/fs/cgroup', cgroup);
export async function cgroupProcs(cgroup) {
  if (!cgroup) return [];
  try { return (await fs.readFile(path.join(cgroupDir(cgroup), 'cgroup.procs'), 'utf8')).split('\n').filter(Boolean).map(Number); }
  catch (e) { if (e.code === 'ENOENT') return []; throw e; }
}
async function procStat(pid) {
  try {
    const stat = await fs.readFile(`/proc/${pid}/stat`, 'utf8');
    const f = stat.slice(stat.lastIndexOf(') ') + 2).split(' ');
    return { pid: Number(pid), state: f[0], ppid: Number(f[1]), pgid: Number(f[2]), sid: Number(f[3]), start: f[19] };
  } catch { return null; }
}
export async function startApp(projectDir, spec, app, context, env) {
  const rendered = template(spec, { ...context, port: app.port });
  app.processToken = randomBytes(16).toString('hex');
  delete app.unit; delete app.cgroup; delete app.sid;
  const appEnv = { ...env, ...rendered.env, TB_PROCESS_TOKEN: app.processToken };
  await fs.mkdir(path.dirname(app.logFile), { recursive: true });
  if (rendered.setup) {
    const stream = createWriteStream(app.logFile, { flags: 'a' });
    try {
      const r = await runShell(projectDir, rendered.cwd, rendered.setup, appEnv, stream);
      if (r.code) throw new Error(`App setup failed (${r.code}); see ${app.logFile}`);
    } finally { stream.end(); }
  }
  let [bin, args] = await shellInvocation(projectDir, rendered.run);
  // Keep a supervisor alive as process-group leader, even if its command exits.
  args = [...args.slice(0, -1), `${args.at(-1)}\ncode=$?\nexit "$code"`];
  let spawnEnv = appEnv;
  if (await systemdAvailable()) {
    app.unit = `tb-app-${app.processToken}.scope`;
    spawnEnv = userBusEnv(appEnv);
    // --scope execs the command in place, so the PID is the supervisor shell.
    [bin, args] = ['systemd-run', ['--user', '--scope', '--quiet', '--collect', `--unit=${app.unit}`, '-p', 'TimeoutStopSec=10s', '--', bin, ...args]];
  }
  const fd = openSync(app.logFile, 'a', 0o600);
  let child;
  try {
    child = spawn(bin, args, { cwd: path.resolve(projectDir, rendered.cwd || '.'), env: spawnEnv, detached: true, stdio: ['ignore', fd, fd] });
    await new Promise((resolve, reject) => { child.once('spawn', resolve); child.once('error', reject); });
    app.pid = child.pid;
    app.processStart = await processStart(child.pid);
    // detached => setsid(): the supervisor leads its own session.
    app.sid = (await procStat(child.pid))?.sid ?? child.pid;
    child.unref();
  } finally { closeSync(fd); }
  if (app.unit) {
    // systemd-run moves itself into the scope before exec; record the cgroup so
    // cleanup can verify (and kill) it even when the user bus is unreachable.
    for (let i = 0; i < 40; i++) {
      const cg = await processCgroup(app.pid);
      if (cg?.endsWith(`/${app.unit}`)) { app.cgroup = cg; break; }
      if (!await processAlive(app)) break;
      await sleep(25);
    }
  }
}
// Same-user processes carrying this app's token, with their start times.
export async function tokenProcesses(token) {
  if (!token) return [];
  const uid = process.getuid();
  const found = [];
  for (const pid of (await fs.readdir('/proc')).filter(p => /^\d+$/.test(p))) {
    if (Number(pid) === process.pid) continue;
    try {
      if ((await fs.stat(`/proc/${pid}`)).uid !== uid) continue;
      const env = (await fs.readFile(`/proc/${pid}/environ`, 'utf8')).split('\0');
      if (!env.includes(`TB_PROCESS_TOKEN=${token}`)) continue;
      found.push({ pid: Number(pid), start: await processStart(pid) });
    } catch {}
  }
  return found;
}
// Every same-user process tb can attribute to this app:
//  1. processes carrying the app's TB_PROCESS_TOKEN (inherited env);
//  2. processes in the app's cgroup (systemd scope), when recorded;
//  3. while the supervisor is alive (so its session id cannot be reused):
//     members of its session (catches `env -i` children that dropped the token);
//  4. live descendants (by parent PID) of any of the above (catches
//     `setsid env -i ...` while its parent is still alive).
// Limitation without systemd: a process that both drops the token (`env -i`)
// and leaves the session (`setsid`) AND whose parent has already exited is
// re-parented to init/a subreaper and cannot be attributed; only the systemd
// scope (cgroup) catches it.
export async function ownedProcesses(app) {
  const uid = process.getuid();
  const all = [];
  for (const pid of (await fs.readdir('/proc')).filter(p => /^\d+$/.test(p))) {
    if (Number(pid) === process.pid) continue;
    try { if ((await fs.stat(`/proc/${pid}`)).uid !== uid) continue; } catch { continue; }
    const st = await procStat(pid);
    if (st && st.state !== 'Z') all.push(st);
  }
  const owned = new Map();
  const add = st => owned.set(st.pid, { pid: st.pid, start: st.start });
  if (app.processToken) for (const p of await tokenProcesses(app.processToken)) { const st = all.find(s => s.pid === p.pid); if (st) add(st); }
  for (const pid of await cgroupProcs(app.cgroup).catch(() => [])) { const st = all.find(s => s.pid === pid); if (st) add(st); }
  if (app.sid && await processAlive(app)) for (const st of all) if (st.sid === app.sid) add(st);
  for (let grew = true; grew;) {
    grew = false;
    for (const st of all) if (!owned.has(st.pid) && owned.has(st.ppid)) { add(st); grew = true; }
  }
  return [...owned.values()];
}
async function signalOwned(processes, signal) {
  for (const p of processes) {
    // Re-check identity immediately before signalling to avoid hitting a reused PID.
    if (await processStart(p.pid) !== p.start) continue;
    try { process.kill(p.pid, signal); } catch (e) { if (e.code !== 'ESRCH') throw e; }
  }
}
async function killCgroup(cgroup) {
  if (!cgroup) return;
  try { await fs.writeFile(path.join(cgroupDir(cgroup), 'cgroup.kill'), '1'); } catch {}
}
export async function stopApp(app) {
  if (!app.pid && !app.processToken) return;
  const errors = [], warnings = [];
  let unitError;
  if (app.unit) {
    const r = await systemctl(['stop', app.unit]);
    if (r.code && !/not loaded|not found/i.test(r.stderr)) {
      unitError = `systemctl --user stop ${app.unit}: ${r.stderr.trim()}`;
      // No bus (or another systemctl failure): kill the scope's cgroup directly.
      await killCgroup(app.cgroup);
    }
  }
  // Snapshot the whole attributed set BEFORE signalling anything: killing a
  // parent re-parents its children and would hide them from the lineage walk.
  let remaining = await ownedProcesses(app);
  if (await processAlive(app)) { try { process.kill(-app.pid, 'SIGTERM'); } catch (e) { if (e.code !== 'ESRCH') throw e; } }
  await signalOwned(remaining, 'SIGTERM');
  for (let i = 0; i < 40 && remaining.length; i++) { await sleep(100); remaining = await stillAlive([...remaining, ...await ownedProcesses(app)]); }
  if (remaining.length) {
    await signalOwned(remaining, 'SIGKILL');
    await killCgroup(app.cgroup);
    for (let i = 0; i < 20 && remaining.length; i++) { await sleep(100); remaining = await stillAlive((await ownedProcesses(app)).concat(remaining)); }
  }
  if (await processAlive(app)) remaining.push({ pid: app.pid });
  // Post-check. A systemctl failure (e.g. "Failed to connect to bus") is not
  // fatal when nothing is left: no attributed process, empty scope cgroup and,
  // if the bus is reachable, the unit is not active.
  const cgroupLeft = await cgroupProcs(app.cgroup).catch(() => []);
  if (cgroupLeft.length) remaining.push(...cgroupLeft.map(pid => ({ pid })));
  if (app.unit) {
    const active = await systemctl(['is-active', app.unit]);
    const state = active.stdout.trim();
    if (state === 'active' || state === 'deactivating') errors.push(`unit ${app.unit} is still ${state}`);
    if (unitError) (remaining.length || errors.length ? errors : warnings).push(unitError);
  }
  if (remaining.length) errors.push(`processes still running: ${[...new Set(remaining.map(p => p.pid))].join(', ')}`);
  if (errors.length) throw new Error(`Could not stop app on port ${app.port}: ${errors.join('; ')}`);
  return { warnings };
}
async function stillAlive(processes) {
  const seen = new Map();
  for (const p of processes) if (!seen.has(p.pid) && p.start && await processStart(p.pid) === p.start) {
    const st = await procStat(p.pid);
    if (st && st.state !== 'Z') seen.set(p.pid, p);
  }
  return [...seen.values()];
}
export function tcpOpen(port, host = '127.0.0.1') {
  return new Promise(resolve => {
    const socket = net.connect({ port, host });
    socket.setTimeout(1500);
    socket.once('connect', () => { socket.destroy(); resolve(true); });
    socket.once('error', () => { socket.destroy(); resolve(false); });
    socket.once('timeout', () => { socket.destroy(); resolve(false); });
  });
}
// check: { type: 'http', path, accept: 'success' (2xx/3xx) | 'below500' } |
//        { type: 'tcp' } | { type: 'none' }
export async function waitHealth(app, check = { type: 'http', path: '/', accept: 'success' }, timeoutMs = 120_000, hostProcess = false) {
  if (typeof check === 'string') check = { type: 'http', path: check, accept: 'success' };
  if (check.type === 'none') return;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (hostProcess && !await processAlive(app)) throw new Error(`App exited before health check: ${app.logFile}`);
    if (check.type === 'tcp') { if (await tcpOpen(app.port)) return; }
    else try {
      const response = await fetch(new URL(check.path, app.directUrl), { signal: AbortSignal.timeout(1500), redirect: 'manual' });
      await response.body?.cancel();
      if (check.accept === 'below500' ? response.status < 500 : response.status >= 200 && response.status < 400) return;
    } catch {}
    await sleep(250);
  }
  throw new Error(`Health check (${check.type}${check.path ? ` ${check.path}` : ''}) timed out for ${app.directUrl}; see ${app.logFile || 'compose logs'}`);
}
