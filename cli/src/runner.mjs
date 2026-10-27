import fs from 'node:fs/promises';
import { openSync, closeSync, createWriteStream } from 'node:fs';
import path from 'node:path';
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
export async function startApp(projectDir, spec, app, context, env) {
  const rendered = template(spec, { ...context, port: app.port });
  app.processToken = randomBytes(16).toString('hex');
  const appEnv = { ...env, ...rendered.env, TB_PROCESS_TOKEN: app.processToken };
  await fs.mkdir(path.dirname(app.logFile), { recursive: true });
  if (rendered.setup) {
    const stream = createWriteStream(app.logFile, { flags: 'a' });
    try {
      const r = await runShell(projectDir, rendered.cwd, rendered.setup, appEnv, stream);
      if (r.code) throw new Error(`App setup failed (${r.code}); see ${app.logFile}`);
    } finally { stream.end(); }
  }
  const [bin, args] = await shellInvocation(projectDir, rendered.run);
  const fd = openSync(app.logFile, 'a', 0o600);
  let child;
  try {
    // Keep a supervisor alive as process-group leader, even if its command exits.
    child = spawn(bin, [ ...args.slice(0, -1), `${args.at(-1)}\ncode=$?\nexit "$code"` ], { cwd: path.resolve(projectDir, rendered.cwd || '.'), env: appEnv, detached: true, stdio: ['ignore', fd, fd] });
    await new Promise((resolve, reject) => { child.once('spawn', resolve); child.once('error', reject); });
    app.pid = child.pid;
    app.processStart = await processStart(child.pid);
    child.unref();
  } finally { closeSync(fd); }
}
export async function stopApp(app) {
  if (!app.pid) return;
  let owned = await processAlive(app);
  // A command can exit while leaving descendants in its group. Authenticate them
  // with an inherited token before signalling a group whose leader is gone.
  if (!owned && app.processToken) for (const pid of (await fs.readdir('/proc')).filter(p => /^\d+$/.test(p))) {
    try {
      const stat = (await fs.readFile(`/proc/${pid}/stat`, 'utf8')).split(') ')[1].split(' ');
      if (Number(stat[2]) !== app.pid) continue;
      const env = (await fs.readFile(`/proc/${pid}/environ`, 'utf8')).split('\0');
      if (env.includes(`TB_PROCESS_TOKEN=${app.processToken}`)) { owned = true; break; }
    } catch {}
  }
  if (!owned) return;
  const pid = app.pid;
  try { process.kill(-pid, 'SIGTERM'); } catch (e) { if (e.code !== 'ESRCH') throw e; }
  for (let i = 0; i < 40; i++) {
    try { process.kill(-pid, 0); } catch (e) { if (e.code === 'ESRCH') return; throw e; }
    await sleep(100);
  }
  try { process.kill(-pid, 'SIGKILL'); } catch (e) { if (e.code !== 'ESRCH') throw e; }
}
export async function waitHealth(app, health = '/', timeoutMs = 120_000, hostProcess = false) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (hostProcess && !await processAlive(app)) throw new Error(`App exited before health check: ${app.logFile}`);
    try { const response = await fetch(new URL(health, app.directUrl), { signal: AbortSignal.timeout(1500), redirect: 'manual' }); await response.body?.cancel(); if (response.status >= 200 && response.status < 400) return; } catch {}
    await sleep(250);
  }
  throw new Error(`Health check timed out for ${app.directUrl}${health}; see ${app.logFile || 'compose logs'}`);
}
