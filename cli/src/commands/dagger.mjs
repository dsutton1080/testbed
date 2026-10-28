import { spawn } from 'node:child_process';
import { readFile, mkdtemp, writeFile, rm } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { homedir, tmpdir, constants as osConstants } from 'node:os';
import { join } from 'node:path';
import { command, template, shellQuote } from '../util.mjs';
import { loadModules } from '../modules.mjs';

const moduleDir = fileURLToPath(new URL('../../../dagger/', import.meta.url));
const presetDir = fileURLToPath(new URL('../../../presets/playwright/', import.meta.url));

// Service modules the Dagger module implements; others are skipped with a warning.
export const SUPPORTED_SERVICES = ['postgres', 'redis', 'mongo'];

export async function resolveServices(manifest, env, { warn = m => console.error(m) } = {}) {
  const all = await loadModules(manifest);   // still rejects unknown (misspelled) module names
  const modules = {};
  for (const [name, module] of Object.entries(all)) {
    if (SUPPORTED_SERVICES.includes(name)) modules[name] = module;
    else warn(`Warning: service module '${name}' is not supported by tb dagger (supported: ${SUPPORTED_SERVICES.join(', ')}); skipping it. Suites whose env/run reference {services.${name}.*} will fail.`);
  }
  const services = {}, outputs = {};
  let pending = Object.entries(modules), last;
  while (pending.length) {
    const next = [];
    for (const [name, module] of pending) {
      try {
        const context = { slug: env.TB_SLUG || manifest.name, env, services: outputs };
        const params = template(module.params, context);
        for (const value of Object.values(params)) if (/\{[^{}]+\}/.test(String(value))) throw new Error(`Unresolved service parameter in ${name}: ${value}`);
        const result = template(module.outputs ?? {}, { ...context, params, ports: module.ports });
        outputs[name] = { ...params, ...result, host: name, port: module.ports?.main, url: result.internalUrl ?? result.url };
        services[name] = params;
      } catch (e) {
        if (!e.message.startsWith('Unknown placeholder:')) throw e;
        last = e; next.push([name, module]);
      }
    }
    if (next.length === pending.length) throw last;
    pending = next;
  }
  return services;
}

const versionOf = text => /\bv?(\d+\.\d+\.\d+)\b/.exec(String(text ?? ''))?.[1];

// cliVersion: output of `dagger version` (optional). Returns the engine host URL to use.
export async function checkEngine(env, cliVersionText) {
  const config = JSON.parse(await readFile(`${moduleDir}/dagger.json`, 'utf8'));
  const version = config.engineVersion.replace(/^v/, '');
  const cli = versionOf(cliVersionText);
  if (cliVersionText !== undefined && !cli) console.error(`Warning: could not parse the dagger CLI version from '${String(cliVersionText).trim()}'`);
  if (cli && cli !== version) throw new Error(`dagger CLI v${cli} does not match the module's engine version v${version} (dagger/dagger.json). A mismatched CLI would replace the labeled engine with an unlabeled one. Install dagger v${version} into ~/.local/bin, or bump dagger.json deliberately.`);
  const runner = env._EXPERIMENTAL_DAGGER_RUNNER_HOST;
  if (runner && !runner.startsWith('docker-container://')) throw new Error('tb dagger requires a local labeled docker-container:// engine; unset _EXPERIMENTAL_DAGGER_RUNNER_HOST or select a labeled local engine');
  const name = runner ? runner.slice('docker-container://'.length) : `dagger-engine-v${version}`;
  let inspect = await command('docker', ['container', 'inspect', name], { env, allowFailure: true });
  if (inspect.code) {
    // Only the default (auto-bootstrap) name is provisioned: otherwise the Dagger CLI would
    // create a fresh engine without testbed labels. We create it, so we may label it.
    if (runner) throw new Error(`Dagger engine '${name}' (from _EXPERIMENTAL_DAGGER_RUNNER_HOST) does not exist. Provision it labeled, or unset the variable. Docker: ${inspect.stderr.trim()}`);
    const volume = `testbed-dagger-engine-${version}`;
    const labels = ['--label', 'dev.testbed.managed=true', '--label', 'dev.testbed.slug=dagger-engine'];
    const args = ['run', '-d', '--name', name, '--privileged', '--restart', 'unless-stopped', ...labels, '-v', `${volume}:/var/lib/dagger`, `registry.dagger.io/engine:v${version}`, '--debug'];
    console.error(`Provisioning labeled Dagger engine: docker volume create ${labels.map(shellQuote).join(' ')} ${volume}; docker ${args.map(shellQuote).join(' ')}`);
    // `volume create` is idempotent: an existing volume keeps its labels.
    const vol = await command('docker', ['volume', 'create', ...labels, volume], { env, allowFailure: true });
    if (vol.code) throw new Error(`Could not create the labeled Dagger engine volume: ${vol.stderr.trim()}`);
    const created = await command('docker', args, { env, allowFailure: true });
    // A concurrent first run may have created it between our inspect and run: use theirs.
    inspect = await command('docker', ['container', 'inspect', name], { env, allowFailure: true });
    if (inspect.code) throw new Error(`Could not provision the labeled Dagger engine. Run it yourself:\ndocker volume create ${labels.map(shellQuote).join(' ')} ${volume}\ndocker ${args.map(shellQuote).join(' ')}\nDocker: ${created.stderr.trim()}`);
    if (created.code) console.error(`Dagger engine '${name}' was created concurrently; using it.`);
  }
  const engine = JSON.parse(inspect.stdout)[0];
  const labels = engine.Config?.Labels ?? {};
  if (labels['dev.testbed.managed'] !== 'true' || labels['dev.testbed.slug'] !== 'dagger-engine') throw new Error(`Dagger engine '${name}' is not labeled dev.testbed.managed=true and dev.testbed.slug=dagger-engine. Refusing to use or modify it; provision a separate labeled engine and select it with _EXPERIMENTAL_DAGGER_RUNNER_HOST=docker-container://<name>.`);
  const engineVersion = versionOf(String(engine.Config?.Image ?? '').split(':').pop());
  if (engineVersion && cli && engineVersion !== cli) throw new Error(`Dagger engine '${name}' runs v${engineVersion} but the dagger CLI is v${cli}. Use matching versions (select the engine for v${cli} via _EXPERIMENTAL_DAGGER_RUNNER_HOST, or install dagger v${engineVersion}).`);
  if (!engine.State?.Running) throw new Error(`Labeled Dagger engine '${name}' is stopped. Start it explicitly: docker start ${shellQuote(name)}`);
  return `docker-container://${name}`;
}

export async function run({ projectDir, manifest, env = {}, argv = [], json = false }) {
  const finish = (exitCode, extra = {}) => {
    if (json) console.log(JSON.stringify({ status: exitCode === 0 ? 'passed' : 'failed', exitCode, ...extra }));
    return exitCode;
  };
  const args = [...argv];
  if (args[0] === '--') args.shift();
  const fn = args.shift();
  if (!fn || fn.startsWith('-')) {
    const error = 'Usage: tb dagger <test|playwright> [--suite=<name>] [Dagger function arguments]';
    if (!json) console.error(error);
    return finish(1, { error });
  }
  if (args[0] === '--') args.shift();
  try {
    if (fn === 'test' && !args.some(a => /^--suite(=|$)/.test(a))) {
      for (const [name, suite] of Object.entries(manifest?.tests ?? {})) {
        if (suite?.needs === 'up' || (Array.isArray(suite?.needs) && suite.needs.includes('up'))) {
          console.error(`Skipped suite '${name}': needs: up (requires a running app). Run: tb dagger playwright --suite=${name}  (or tb test ${name})`);
        }
      }
    }
    const childEnv = { DAGGER_NO_NAG: '1', DO_NOT_TRACK: '1', ...process.env, ...env };
    childEnv.PATH = `${childEnv.PATH ?? ''}:${homedir()}/.local/bin`;
    // Probe before Docker so a missing CLI gets its own actionable error.
    const version = await command('dagger', ['version'], { env: childEnv });
    childEnv._EXPERIMENTAL_DAGGER_RUNNER_HOST = await checkEngine(childEnv, version.stdout);
    const services = await resolveServices(manifest ?? {}, childEnv);
    // Resolved params can hold passwords: hand them over as a 0600 file in a 0700 temp dir
    // (never on the command line, where `ps` shows it), deleted afterwards. A File argument also
    // keeps Dagger's call cache keyed on the content.
    let tmp, child, cancelled, killTimer, settleCancellation;
    const graceValue = Number(childEnv.TB_DAGGER_KILL_GRACE_MS);
    const grace = Number.isFinite(graceValue) && graceValue > 0 ? graceValue : 10000;
    const groupSignal = signal => {
      if (child?.pid) try { process.kill(-child.pid, signal); } catch (e) { if (e.code !== 'ESRCH') throw e; }
    };
    const groupAlive = () => {
      if (!child?.pid) return false;
      try { process.kill(-child.pid, 0); return true; } catch { return false; }
    };
    const cancellation = new Promise(resolve => { settleCancellation = resolve; });
    const handlers = ['SIGINT', 'SIGTERM', 'SIGHUP'].map(signal => [signal, () => {
      // Install before creating the secret file: cancellation during an async filesystem
      // operation must still reach finally, and must not launch Dagger afterwards.
      if (cancelled) return;
      cancelled = signal;
      groupSignal(signal);
      if (child) killTimer = setTimeout(() => {
        groupSignal('SIGKILL');
        settleCancellation();
      }, grace);
    }]);
    for (const [signal, handler] of handlers) process.on(signal, handler);
    let exitCode;
    try {
      const extra = [];
      if (Object.keys(services).length) {
        tmp = await mkdtemp(join(tmpdir(), 'tb-dagger-'));
        if (cancelled) return finish(128 + osConstants.signals[cancelled]);
        const file = join(tmp, 'service-params.json');
        await writeFile(file, JSON.stringify(services), { mode: 0o600 });
        extra.push(`--service-params=${file}`);
      }
      // With dagger.include the default ignore list is applied inside the function, so the
      // module needs the tree that was not filtered at upload time.
      if (manifest?.dagger?.include?.length) extra.push(`--full-source=${projectDir}`);
      if (cancelled) return finish(128 + osConstants.signals[cancelled]);
      exitCode = await new Promise((resolveCode, reject) => {
        child = spawn('dagger', ['-m', moduleDir, 'call', fn, `--source=${projectDir}`, `--preset=${presetDir}`, ...extra, ...args], {
          detached: true, cwd: projectDir, env: childEnv, stdio: ['inherit', json ? 'pipe' : 'inherit', 'inherit'],
        });
        if (json) child.stdout.pipe(process.stderr);
        child.on('error', reject);
        child.on('close', (code, signal) => resolveCode(code ?? (signal ? 128 + osConstants.signals[signal] : 1)));
      });
      // A gracefully exiting leader can leave descendants behind (even with closed
      // stdio). Keep the escalation timer alive until its entire group is gone.
      if (cancelled && groupAlive()) await cancellation;
    } finally {
      try {
        if (tmp) await rm(tmp, { recursive: true, force: true });
      } finally {
        clearTimeout(killTimer);
        for (const [signal, handler] of handlers) process.removeListener(signal, handler);
      }
    }
    return finish(cancelled ? 128 + osConstants.signals[cancelled] : exitCode);
  } catch (e) {
    const error = e.code === 'ENOENT' ? `${e.path ?? 'dagger'} is not installed. Install the Dagger CLI into ~/.local/bin and ensure Docker is available.` : e.message;
    if (!json) console.error(error);
    return finish(1, { error });
  }
}
