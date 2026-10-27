import { createServer, createConnection } from 'node:net';
import { randomInt, randomUUID } from 'node:crypto';
import { writeSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawn } from 'node:child_process';
import { readdir, mkdir, mkdtemp, readFile, writeFile, open, stat, unlink } from 'node:fs/promises';
import { join, resolve, relative } from 'node:path';
import { tmpdir, homedir } from 'node:os';
import { parse } from 'yaml';

const pause = ms => new Promise(r => setTimeout(r, ms));
export const lockPaths = stateHome => ({ dir: join(stateHome, 'testbed'), lock: join(stateHome, 'testbed', 'act.lock'), info: join(stateHome, 'testbed', 'act.lock.info') });
const NO_CONTAINER_FLAGS = new Set(['-l', '--list', '-n', '--dryrun', '-g', '--graph', '--version', '-h', '--help']);

async function holderInfo(info) {
  try { const h = JSON.parse(await readFile(info, 'utf8')); return `PID ${h.pid}, ${h.projectDir}, since ${h.startedAt}`; }
  catch { return 'an unknown tb ci run'; }
}

// Is the kernel flock currently held by someone else? (informational only)
const lockBusy = (lock) => new Promise(r => {
  const c = spawn('flock', ['-n', '-E', '99', lock, 'true'], { stdio: 'ignore' });
  c.on('error', () => r(false)); c.on('close', code => r(code === 99));
});

function selection(args) {
  let workflow = '.github/workflows', job, event = 'push';
  // act flags that consume a following argument; other flag values are ignored
  // conservatively rather than mistaking them for an event.
  const values = new Set(['-P', '--platform', '-s', '--secret', '--secret-file', '--var', '--var-file', '--env', '--env-file', '-e', '--eventpath', '--input', '--matrix', '--container-architecture', '--container-options', '--artifact-server-path', '--artifact-server-port', '--artifact-server-addr', '--workdir', '--directory', '--actor', '--github-instance', '--remote-name', '--defaultbranch', '--default-branch', '--action-cache-path', '--cache-server-path', '--cache-server-port', '--cache-server-addr']);
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (['-W', '--workflows'].includes(arg)) { workflow = args[++i]; continue; }
    if (/^(?:--workflows=|-W=?).+/.test(arg)) { workflow = arg.replace(/^(?:--workflows=|-W=?)/, ''); continue; }
    if (['-j', '--job'].includes(arg)) { job = args[++i]; continue; }
    if (/^(?:--job=|-j=?).+/.test(arg)) { job = arg.replace(/^(?:--job=|-j=?)/, ''); continue; }
    if (values.has(arg)) { i++; continue; }
    if (!arg.startsWith('-')) event = arg;
  }
  if (!workflow) throw new Error('-W/--workflows requires a path');
  return { workflow, job, event };
}

export async function selectedWorkflows(projectDir, args) {
  const { workflow, job, event } = selection(args);
  const target = resolve(projectDir, workflow);
  let info;
  try { info = await stat(target); } catch (e) { if (e.code !== 'ENOENT') throw e; }
  const files = info?.isFile() ? [target] : info?.isDirectory() ? (await readdir(target)).filter(f => /\.ya?ml$/i.test(f)).sort().map(f => join(target, f)) : [];
  if (!files.length) throw new Error(`No GitHub Actions workflows found in ${target}. Add a .yml or .yaml workflow, or use tb test.`);
  const selected = [];
  for (const file of files) {
    const content = parse(await readFile(file, 'utf8'));
    const on = content?.on;
    if (on && !(typeof on === 'string' ? on === event : Array.isArray(on) ? on.includes(event) : Object.hasOwn(on, event))) continue;
    // Include needs recursively: act may start dependencies of a selected job.
    const jobs = content?.jobs ?? {};
    const include = new Set(job ? [job] : Object.keys(jobs));
    const visit = name => {
      const needs = jobs[name]?.needs;
      for (const dep of Array.isArray(needs) ? needs : needs ? [needs] : []) if (!include.has(dep)) { include.add(dep); visit(dep); }
    };
    if (job) visit(job);
    selected.push({ file, name: relative(projectDir, file), jobs: Object.entries(jobs).filter(([name]) => include.has(name)) });
  }
  return selected;
}

const listening = (host, port) => new Promise((resolveProbe, reject) => {
  const socket = createConnection({ host, port });
  socket.setTimeout(1000);
  socket.once('connect', () => { socket.destroy(); resolveProbe(true); });
  socket.once('error', e => { socket.destroy(); if (['ECONNREFUSED', 'ENETUNREACH', 'EHOSTUNREACH', 'EADDRNOTAVAIL'].includes(e.code)) resolveProbe(false); else reject(e); });
  socket.once('timeout', () => { socket.destroy(); reject(new Error(`Cannot determine whether ${host}:${port} is listening (probe timed out)`)); });
});

export async function preflight(workflows) {
  for (const workflow of workflows) for (const [job, spec] of workflow.jobs) for (const [service, s] of Object.entries(spec.services ?? {})) {
    for (const binding of s.ports ?? []) {
      const text = String(binding);
      if (/\$\{\{|\{|\}/.test(text)) { console.error(`Warning: cannot pre-flight dynamic service port '${text}' in ${workflow.name} (${job}/${service}); use a literal host port`); continue; }
      const parts = text.replace(/\/(tcp|udp)$/, '').split(':');
      // A single container port requests a random host port: refuse unbounded binds.
      if (parts.length < 2) { console.error(`Warning: service port '${text}' in ${workflow.name} (${job}/${service}) lets Docker pick a random host port (act isolation exception); declare a host port in 21000–21999`); continue; }
      const range = parts.at(-2).split('-').map(Number);
      const start = range[0], end = range[1] ?? start;
      if (!Number.isInteger(start) || start < 1 || end > 65535 || end < start) throw new Error(`Invalid service host port '${text}' in ${workflow.name}`);
      if (text.endsWith('/udp')) { console.error(`Warning: cannot pre-flight UDP service port '${text}' in ${workflow.name}`); continue; }
      for (let port = start; port <= end; port++) {
        if (port < 21000 || port > 21999) console.error(`Warning: host port ${port} in ${workflow.name} (${job}/${service}) is outside 21000–21999 (act isolation exception)`);
        const host = parts.length > 2 ? parts.slice(0, -2).join(':').replace(/^\[|\]$/g, '') : undefined;
        const hosts = host && !['0.0.0.0', '::'].includes(host) ? [host] : ['127.0.0.1', '::1'];
        for (const address of hosts) if (await listening(address, port)) throw new Error(`Host port ${port} is already listening (${workflow.name}, job ${job}, service ${service}); refusing to start act. Stop whatever uses it or use tb dagger.`);
      }
    }
  }
}

async function artifactPort() {
  const start = randomInt(1000);
  for (let i = 0; i < 1000; i++) {
    const port = 21000 + (start + i) % 1000;
    const available = await new Promise(resolveProbe => {
      const server = createServer();
      server.once('error', () => resolveProbe(false));
      server.listen(port, '127.0.0.1', () => server.close(() => resolveProbe(true)));
    });
    if (available) return String(port);
  }
  throw new Error('No free artifact server port in 21000–21999');
}

const ACT_DEFAULTS = (artifacts, port) => [
  '--container-architecture', 'linux/amd64', '--network', 'host',
  '-P', 'ubuntu-latest=catthehacker/ubuntu:act-latest',
  '--artifact-server-path', artifacts, '--artifact-server-port', port, '--artifact-server-addr', '127.0.0.1',
  '--no-cache-server', '--rm',
];

// Runs inside `flock <act.lock>`: the kernel holds the lock for as long as this process
// (or act, which inherits the descriptor) lives, even if the parent is SIGKILLed.
async function lockedMain() {
  const { projectDir, args, info, artifacts } = JSON.parse(process.env.TB_CI_PAYLOAD);
  delete process.env.TB_CI_PAYLOAD;
  const token = randomUUID();
  const tell = line => { try { writeSync(3, line + '\n'); } catch {} };
  let child;
  try {
    await writeFile(info, JSON.stringify({ pid: process.pid, projectDir, startedAt: new Date().toISOString(), args, token }), { mode: 0o600 });
    tell('LOCKED');
    await preflight(await selectedWorkflows(projectDir, args));
    await mkdir(artifacts, { recursive: true });
    const port = await artifactPort();
    child = spawn('act', [...ACT_DEFAULTS(artifacts, port), ...args], { cwd: projectDir, env: process.env, stdio: ['inherit', 'inherit', 'inherit'] });
  } catch (e) {
    tell(`ERROR ${e.message.replaceAll('\n', ' ')}`);
    process.exit(e.code === 'ENOENT' ? 127 : 3);
  }
  for (const s of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(s, () => child.kill(s));
  child.on('error', e => { tell(`ERROR ${e.code === 'ENOENT' ? 'act is not installed. Install nektos/act into ~/.local/bin.' : e.message}`); process.exit(127); });
  child.on('close', async (code, sig) => {
    try { if (JSON.parse(await readFile(info, 'utf8')).token === token) await unlink(info); } catch {}
    process.exit(code ?? (sig ? 128 : 1));
  });
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href && process.argv[2] === '--locked') lockedMain();

export async function run({ projectDir, manifest, env = {}, argv = [], json = false }) {
  const finish = (exitCode, extra = {}) => {
    if (json) console.log(JSON.stringify({ status: exitCode === 0 ? 'passed' : 'failed', exitCode, ...extra }));
    return exitCode;
  };
  try {
    const childEnv = { ...process.env, ...env };
    childEnv.PATH = `${childEnv.PATH ?? ''}:${homedir()}/.local/bin`;
    const noWait = argv.includes('--no-wait');
    const args = argv.filter(a => a !== '--no-wait');
    if (args[0] === '--') args.shift();
    const workflows = await selectedWorkflows(projectDir, args);
    const names = workflows.map(w => w.name.replace(/^\.github\/workflows\//, ''));
    const stdio = ['inherit', json ? 'pipe' : 'inherit', 'inherit'];
    // Listing/dry-run never starts containers: no lock or pre-flight needed.
    if (args.some(a => NO_CONTAINER_FLAGS.has(a))) {
      const code = await new Promise((res, rej) => {
        const c = spawn('act', args, { cwd: projectDir, env: childEnv, stdio });
        if (json) c.stdout.pipe(process.stderr);
        c.on('error', rej); c.on('close', code => res(code ?? 1));
      });
      return finish(code, { workflows: names });
    }
    const stateHome = childEnv.XDG_STATE_HOME || join(homedir(), '.local/state');
    const paths = lockPaths(stateHome);
    await mkdir(paths.dir, { recursive: true });
    await writeFile(paths.lock, '', { flag: 'a', mode: 0o600 });
    if (await lockBusy(paths.lock)) {
      const who = await holderInfo(paths.info);
      if (noWait) throw new Error(`act lock held by ${who}; omit --no-wait to wait (${paths.lock})`);
      console.error(`Waiting for act lock held by ${who} (${paths.lock})`);
    }
    const resultsDir = childEnv.TB_RESULTS_DIR;
    const artifacts = resultsDir ? join(resolve(resultsDir), 'act-artifacts') : await mkdtemp(join(tmpdir(), 'tb-act-artifacts-'));
    childEnv.TB_CI_PAYLOAD = JSON.stringify({ projectDir, args, info: paths.info, artifacts });
    let control = '';
    const code = await new Promise((res, rej) => {
      const flockArgs = ['-E', '98', ...(noWait ? ['-n'] : []), paths.lock, process.execPath, fileURLToPath(import.meta.url), '--locked'];
      const c = spawn('flock', flockArgs, { cwd: projectDir, env: childEnv, stdio: [...stdio, 'pipe'] });
      if (json) c.stdout.pipe(process.stderr);
      c.stdio[3].on('data', d => { control += d; });
      const forward = sig => () => c.kill(sig);
      const handlers = ['SIGINT', 'SIGTERM', 'SIGHUP'].map(s => [s, forward(s)]);
      for (const [s, h] of handlers) process.on(s, h);
      const done = () => { for (const [s, h] of handlers) process.removeListener(s, h); };
      c.on('error', e => { done(); rej(e); });
      c.on('close', code => { done(); res(code ?? 1); });
    });
    if (!control.includes('LOCKED')) {
      if (code === 98) throw new Error(`act lock held by ${await holderInfo(paths.info)}; omit --no-wait to wait (${paths.lock})`);
    }
    const err = control.split('\n').find(l => l.startsWith('ERROR '));
    if (err) throw new Error(err.slice(6));
    return finish(code, { workflows: names });
  } catch (e) {
    const error = e.code === 'ENOENT' ? `${e.path ?? 'a required binary'} is not installed. Install ${e.path === 'flock' ? 'util-linux flock' : 'nektos/act into ~/.local/bin'}.` : e.message;
    if (!json) console.error(error);
    return finish(1, { error });
  }
}
