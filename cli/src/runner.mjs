import fs from 'node:fs/promises';
import { openSync, closeSync, createWriteStream } from 'node:fs';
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
// that escaped the process group (setsid, double fork). Without systemd we fall
// back to the process group plus every same-user process that inherited the
// app's random TB_PROCESS_TOKEN. Either way stopApp verifies nothing is left.
let systemd;
export async function systemdAvailable() {
  if (process.env.TB_NO_SYSTEMD === '1') return false;
  systemd ??= command('systemd-run', ['--user', '--scope', '--quiet', '--collect', 'true'], { allowFailure: true }).then(r => r.code === 0, () => false);
  return systemd;
}
export async function startApp(projectDir, spec, app, context, env) {
  const rendered = template(spec, { ...context, port: app.port });
  app.processToken = randomBytes(16).toString('hex');
  delete app.unit;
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
  if (await systemdAvailable()) {
    app.unit = `tb-app-${app.processToken}.scope`;
    // --scope execs the command in place, so the PID is the supervisor shell.
    [bin, args] = ['systemd-run', ['--user', '--scope', '--quiet', '--collect', `--unit=${app.unit}`, '-p', 'TimeoutStopSec=10s', '--', bin, ...args]];
  }
  const fd = openSync(app.logFile, 'a', 0o600);
  let child;
  try {
    child = spawn(bin, args, { cwd: path.resolve(projectDir, rendered.cwd || '.'), env: appEnv, detached: true, stdio: ['ignore', fd, fd] });
    await new Promise((resolve, reject) => { child.once('spawn', resolve); child.once('error', reject); });
    app.pid = child.pid;
    app.processStart = await processStart(child.pid);
    child.unref();
  } finally { closeSync(fd); }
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
async function signalOwned(processes, signal) {
  for (const p of processes) {
    // Re-check identity immediately before signalling to avoid hitting a reused PID.
    if (await processStart(p.pid) !== p.start) continue;
    try { process.kill(p.pid, signal); } catch (e) { if (e.code !== 'ESRCH') throw e; }
  }
}
export async function stopApp(app) {
  if (!app.pid && !app.processToken) return;
  const errors = [];
  if (app.unit) {
    const r = await command('systemctl', ['--user', 'stop', app.unit], { allowFailure: true }).catch(e => ({ code: 1, stderr: e.message }));
    if (r.code && !/not loaded|not found/i.test(r.stderr)) errors.push(`systemctl stop ${app.unit}: ${r.stderr.trim()}`);
  }
  if (await processAlive(app)) { try { process.kill(-app.pid, 'SIGTERM'); } catch (e) { if (e.code !== 'ESRCH') throw e; } }
  let remaining = await tokenProcesses(app.processToken);
  await signalOwned(remaining, 'SIGTERM');
  for (let i = 0; i < 40 && remaining.length; i++) { await sleep(100); remaining = await tokenProcesses(app.processToken); }
  if (remaining.length) {
    await signalOwned(remaining, 'SIGKILL');
    for (let i = 0; i < 20 && remaining.length; i++) { await sleep(100); remaining = await tokenProcesses(app.processToken); }
  }
  if (await processAlive(app)) remaining.push({ pid: app.pid });
  if (remaining.length) errors.push(`processes still running: ${[...new Set(remaining.map(p => p.pid))].join(', ')}`);
  if (errors.length) throw new Error(`Could not stop app on port ${app.port}: ${errors.join('; ')}`);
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
