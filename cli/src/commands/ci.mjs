import { createServer, createConnection } from 'node:net';
import { randomInt, randomUUID } from 'node:crypto';
import { writeSync, readdirSync, readlinkSync, realpathSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawn } from 'node:child_process';
import { readdir, mkdir, mkdtemp, readFile, writeFile, open, stat, unlink } from 'node:fs/promises';
import { join, resolve, relative } from 'node:path';
import { tmpdir, homedir, constants as osConstants } from 'node:os';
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

// ---- pre-flight: scan EVERY job of EVERY workflow (fail-closed; no mirroring of act's selection) ----
// tb only understands the few flags it needs; everything else passes through to act untouched.
function scanTargets(args) {
  const out = { workflows: [], directory: undefined };
  const need = (flag, v) => { if (!v) throw new Error(`${flag} requires a value`); return v; };
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    let m;
    if (arg === '-W' || arg === '--workflows') out.workflows.push(need(arg, args[++i]));
    else if ((m = /^--workflows=(.+)$/.exec(arg)) || (m = /^-W=?(.+)$/.exec(arg))) out.workflows.push(m[1]);
    else if (arg === '-C' || arg === '--directory') out.directory = need(arg, args[++i]);
    else if ((m = /^--directory=(.+)$/.exec(arg)) || (m = /^-C=?(.+)$/.exec(arg))) out.directory = m[1];
  }
  return out;
}

async function yamlFilesUnder(path, depth = 0) {
  let info;
  try { info = await stat(path); } catch (e) { if (e.code === 'ENOENT') return []; throw e; }
  if (info.isFile()) return [path];
  if (!info.isDirectory() || depth > 8) return [];
  const found = [];
  for (const entry of (await readdir(path, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
    const full = join(path, entry.name);
    if (entry.isDirectory()) found.push(...await yamlFilesUnder(full, depth + 1));   // act recurses unless --no-recurse
    else if (/\.ya?ml$/i.test(entry.name)) found.push(full);
  }
  return found;
}

// Every workflow file act could run: all of .github/workflows (recursively), any -W path,
// and local reusable workflows (`uses: ./path`), relative to the project and to act's -C directory.
export async function scanWorkflows(projectDir, args, { lenient = false } = {}) {
  const { workflows: given, directory } = scanTargets(args);
  const bases = [...new Set([resolve(projectDir), ...(directory ? [resolve(projectDir, directory)] : [])])];
  const queue = [];
  for (const base of bases) {
    queue.push(...await yamlFilesUnder(join(base, '.github/workflows')));
    for (const w of given) queue.push(...await yamlFilesUnder(resolve(base, w)));
  }
  const seen = new Set(), scanned = [], warnings = [];
  while (queue.length) {
    const file = queue.shift();
    if (seen.has(file)) continue;
    seen.add(file);
    let content;
    try { content = parse(await readFile(file, 'utf8')); }
    catch (e) {
      if (lenient) { warnings.push(`Warning: cannot parse ${relative(projectDir, file)}: ${e.message.split('\n')[0]}`); continue; }
      throw new Error(`Cannot parse workflow ${relative(projectDir, file)} for the port pre-flight: ${e.message.split('\n')[0]} (fix it, or pass --skip-port-check)`);
    }
    const jobs = content && typeof content === 'object' && content.jobs && typeof content.jobs === 'object' ? content.jobs : {};
    if (!content?.jobs && !content?.on && !content?.runs) continue;   // not a workflow (e.g. stray yaml)
    scanned.push({ file, name: relative(projectDir, file), jobs: Object.entries(jobs) });
    for (const [id, spec] of Object.entries(jobs)) {
      const uses = typeof spec?.uses === 'string' ? spec.uses : undefined;
      if (!uses) continue;
      if (uses.startsWith('./') || uses.startsWith('../')) {
        for (const base of bases) queue.push(...await yamlFilesUnder(resolve(base, uses.replace(/@[^/]*$/, ''))));
      } else warnings.push(`Warning: job ${id} in ${relative(projectDir, file)} calls remote reusable workflow '${uses}'; its service ports cannot be pre-flighted`);
    }
  }
  if (!scanned.length) throw new Error(`No GitHub Actions workflows found in ${join(projectDir, '.github/workflows')}. Add a .yml or .yaml workflow, or use tb test.`);
  return { workflows: scanned, warnings };
}

const listening = (host, port) => new Promise((resolveProbe, reject) => {
  const socket = createConnection({ host, port });
  socket.setTimeout(1000);
  socket.once('connect', () => { socket.destroy(); resolveProbe(true); });
  socket.once('error', e => { socket.destroy(); if (['ECONNREFUSED', 'ENETUNREACH', 'EHOSTUNREACH', 'EADDRNOTAVAIL'].includes(e.code)) resolveProbe(false); else reject(e); });
  socket.once('timeout', () => { socket.destroy(); reject(new Error(`Cannot determine whether ${host}:${port} is listening (probe timed out)`)); });
});

// Host ports tb has handed to environments ($XDG_STATE_HOME/testbed/envs/*.json), listening or not.
export async function reservedPorts(stateHome) {
  const reserved = new Map(), dir = join(stateHome, 'testbed', 'envs');
  let files = [];
  try { files = (await readdir(dir)).filter(f => f.endsWith('.json')); } catch {}
  for (const f of files) {
    let env;
    try { env = JSON.parse(await readFile(join(dir, f), 'utf8')); } catch { continue; }
    const add = (port, what) => { if (Number.isInteger(Number(port)) && Number(port) > 0 && !reserved.has(Number(port))) reserved.set(Number(port), `${env.slug ?? f.replace(/\.json$/, '')} (${what})`); };
    for (const [key, port] of Object.entries(env.ports ?? {})) add(port, key);
  }
  return reserved;
}

// Throws one error listing every conflicting binding.
export async function preflight(workflows, { stateHome } = {}) {
  const reserved = stateHome ? await reservedPorts(stateHome) : new Map();
  const problems = [];
  for (const workflow of workflows) for (const [job, spec] of workflow.jobs) {
    const services = spec?.services && typeof spec.services === 'object' ? spec.services : {};
    for (const [service, s] of Object.entries(services)) {
      const where = `${workflow.name}, job ${job}, service ${service}`;
      const bindings = s?.ports === undefined || s?.ports === null ? [] : Array.isArray(s.ports) ? s.ports : [s.ports];   // scalar `ports: "21560:5432"` is tolerated
      for (const binding of bindings) {
        const text = String(binding);
        if (/\$\{\{|\{|\}/.test(text)) { console.error(`Warning: cannot pre-flight dynamic service port '${text}' in ${where}; use a literal host port`); continue; }
        const parts = text.replace(/\/(tcp|udp)$/, '').split(':');
        if (parts.length < 2) { console.error(`Warning: service port '${text}' in ${where} lets Docker pick a random host port (act isolation exception); declare a host port in 21000–21999`); continue; }
        const range = parts.at(-2).split('-').map(Number);
        const start = range[0], end = range[1] ?? start;
        if (!Number.isInteger(start) || !Number.isInteger(end) || start < 1 || end > 65535 || end < start) { problems.push(`Invalid service host port '${text}' (${where})`); continue; }
        if (end - start > 4096) { problems.push(`Host port range '${text}' (${where}) is too wide to pre-flight`); continue; }
        if (text.endsWith('/udp')) { console.error(`Warning: cannot pre-flight UDP service port '${text}' in ${where}`); continue; }
        const host = parts.length > 2 ? parts.slice(0, -2).join(':').replace(/^\[|\]$/g, '') : undefined;
        const hosts = host && !['0.0.0.0', '::'].includes(host) ? [host] : ['127.0.0.1', '::1'];
        for (let port = start; port <= end; port++) {
          if (port < 21000 || port > 21999) console.error(`Warning: host port ${port} in ${where} is outside 21000–21999 (act isolation exception)`);
          if (reserved.has(port)) { problems.push(`Host port ${port} is reserved by testbed env ${reserved.get(port)} (${where})`); continue; }
          for (const address of hosts) {
            try { if (await listening(address, port)) { problems.push(`Host port ${port} is already listening (${where})`); break; } }
            catch (e) { problems.push(`${e.message} (${where})`); break; }
          }
        }
      }
    }
  }
  if (problems.length) throw new Error(`${problems.join('\n')}\nRefusing to start act. Stop whatever uses the port(s), change the workflow's host ports, use tb dagger, or (unsafe on this shared host) pass --skip-port-check.`);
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

// Find the descriptor `flock -F` left open on the lock file (flock execs us without forking, so
// this process owns the open file description that holds the kernel lock).
function findLockFd(lock) {
  const want = realpathSync(lock);
  for (const name of readdirSync('/proc/self/fd')) {
    try { if (realpathSync(readlinkSync(`/proc/self/fd/${name}`)) === want) return Number(name); } catch {}
  }
  throw new Error(`Cannot locate the held lock descriptor for ${lock}`);
}

// Runs as `flock -F <act.lock> node ci.mjs --locked`. flock does not fork, so this process holds
// the lock. act does NOT inherit descriptors implicitly (Node/Go close them), so the locked fd is
// handed to act explicitly as an extra stdio entry (fd 4 in act): act itself then holds the open
// file description, and the lock survives even if this helper is SIGKILLed while act runs.
async function lockedMain() {
  const { projectDir, args, info, artifacts, lock, stateHome, skipPortCheck } = JSON.parse(process.env.TB_CI_PAYLOAD);
  delete process.env.TB_CI_PAYLOAD;
  const token = randomUUID();
  const tell = line => { try { writeSync(3, line + '\n'); } catch {} };
  let child;
  try {
    await writeFile(info, JSON.stringify({ pid: process.pid, projectDir, startedAt: new Date().toISOString(), args, token }), { mode: 0o600 });
    const lockFd = findLockFd(lock);
    tell('LOCKED');
    if (!skipPortCheck) {
      const scan = await scanWorkflows(projectDir, args);
      for (const w of scan.warnings) console.error(w);
      await preflight(scan.workflows, { stateHome });
    }
    await mkdir(artifacts, { recursive: true });
    const port = await artifactPort();
    child = spawn('act', [...ACT_DEFAULTS(artifacts, port), ...args], { cwd: projectDir, env: process.env, stdio: ['inherit', 'inherit', 'inherit', lockFd] });
  } catch (e) {
    tell(`ERROR ${JSON.stringify(e.message)}`);
    process.exit(e.code === 'ENOENT' ? 127 : 3);
  }
  for (const s of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(s, () => child.kill(s));
  child.on('error', e => { tell(`ERROR ${JSON.stringify(e.code === 'ENOENT' ? 'act is not installed. Install nektos/act into ~/.local/bin.' : e.message)}`); process.exit(127); });
  child.on('close', async (code, sig) => {
    try { if (JSON.parse(await readFile(info, 'utf8')).token === token) await unlink(info); } catch {}
    process.exit(code ?? (sig ? 128 + (osConstants.signals[sig] ?? 0) : 1));
  });
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href && process.argv[2] === '--locked') lockedMain();

const groupAlive = pgid => { try { process.kill(-pgid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };

export async function run({ projectDir, manifest, env = {}, argv = [], json = false }) {
  const finish = (exitCode, extra = {}) => {
    if (json) console.log(JSON.stringify({ status: exitCode === 0 ? 'passed' : 'failed', exitCode, ...extra }));
    return exitCode;
  };
  try {
    const childEnv = { ...process.env, ...env };
    childEnv.PATH = `${childEnv.PATH ?? ''}:${homedir()}/.local/bin`;
    const noWait = argv.includes('--no-wait');
    const skipPortCheck = argv.includes('--skip-port-check');
    const args = argv.filter(a => a !== '--no-wait' && a !== '--skip-port-check');
    if (args[0] === '--') args.shift();
    const scan = await scanWorkflows(projectDir, args, { lenient: skipPortCheck });
    const names = scan.workflows.map(w => w.name.replace(/^\.github\/workflows\//, ''));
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
    if (skipPortCheck) console.error('WARNING: --skip-port-check given: the host-port pre-flight is DISABLED. act may bind ports used by live services on this shared homelab box (act is exempt from testbed port isolation). You are responsible for any collision.');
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
    childEnv.TB_CI_PAYLOAD = JSON.stringify({ projectDir, args, info: paths.info, artifacts, lock: paths.lock, stateHome, skipPortCheck });
    let control = '';
    const grace = Number(childEnv.TB_CI_KILL_GRACE_MS) || 10000;
    const code = await new Promise((res, rej) => {
      // -F: flock execs the helper instead of forking, so signals reach it directly and it holds the lock.
      const flockArgs = ['-F', '-E', '98', ...(noWait ? ['-n'] : []), paths.lock, process.execPath, fileURLToPath(import.meta.url), '--locked'];
      // Own process group (setsid): signals are forwarded to the whole group, escalating to SIGKILL.
      const c = spawn('flock', flockArgs, { cwd: projectDir, env: childEnv, stdio: [...stdio, 'pipe'], detached: true });
      if (json) c.stdout.pipe(process.stderr);
      c.stdio[3].on('data', d => { control += d; });
      let forwarded = false;
      const hardKill = () => { try { process.kill(-c.pid, 'SIGKILL'); } catch {} };
      const forward = sig => () => {
        try { process.kill(-c.pid, sig); } catch {}
        if (!forwarded) { forwarded = true; setTimeout(hardKill, grace).unref(); }
      };
      const handlers = ['SIGINT', 'SIGTERM', 'SIGHUP'].map(s => [s, forward(s)]);
      for (const [s, h] of handlers) process.on(s, h);
      const done = () => { for (const [s, h] of handlers) process.removeListener(s, h); };
      c.on('error', e => { done(); rej(e); });
      c.on('close', async (code, signal) => {
        // After a forwarded signal, do not return until every process in the group is gone.
        if (forwarded) {
          const end = Date.now() + grace + 5000;
          while (groupAlive(c.pid) && Date.now() < end) await pause(100);
        }
        done();
        res(code ?? (signal ? 128 + (osConstants.signals[signal] ?? 0) : 1));
      });
    });
    if (!control.includes('LOCKED')) {
      if (code === 98) throw new Error(`act lock held by ${await holderInfo(paths.info)}; omit --no-wait to wait (${paths.lock})`);
    }
    const err = control.split('\n').find(l => l.startsWith('ERROR '));
    if (err) throw new Error(JSON.parse(err.slice(6)));
    return finish(code, { workflows: names });
  } catch (e) {
    const error = e.code === 'ENOENT' ? `${e.path ?? 'a required binary'} is not installed. Install ${e.path === 'flock' ? 'util-linux flock' : 'nektos/act into ~/.local/bin'}.` : e.message;
    if (!json) console.error(error);
    return finish(1, { error });
  }
}
