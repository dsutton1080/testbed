import { spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { homedir } from 'node:os';
import { command, template, shellQuote } from '../util.mjs';
import { loadModules } from '../modules.mjs';

const moduleDir = fileURLToPath(new URL('../../../dagger/', import.meta.url));
const presetDir = fileURLToPath(new URL('../../../presets/playwright/', import.meta.url));

export async function resolveServices(manifest, env) {
  const modules = await loadModules(manifest);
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

export async function checkEngine(env) {
  const config = JSON.parse(await readFile(`${moduleDir}/dagger.json`, 'utf8'));
  const version = config.engineVersion.replace(/^v/, '');
  const runner = env._EXPERIMENTAL_DAGGER_RUNNER_HOST;
  if (runner && !runner.startsWith('docker-container://')) throw new Error('tb dagger requires a local labeled docker-container:// engine; unset _EXPERIMENTAL_DAGGER_RUNNER_HOST or select a labeled local engine');
  const name = runner ? runner.slice('docker-container://'.length) : `dagger-engine-v${version}`;
  let inspect = await command('docker', ['container', 'inspect', name], { env, allowFailure: true });
  if (inspect.code) {
    // Only the default (auto-bootstrap) name is provisioned: otherwise the Dagger CLI would
    // create a fresh engine without testbed labels. We create it, so we may label it.
    if (runner) throw new Error(`Dagger engine '${name}' (from _EXPERIMENTAL_DAGGER_RUNNER_HOST) does not exist. Provision it labeled, or unset the variable. Docker: ${inspect.stderr.trim()}`);
    const args = ['run', '-d', '--name', name, '--privileged', '--restart', 'unless-stopped', '--label', 'dev.testbed.managed=true', '--label', 'dev.testbed.slug=dagger-engine', '-v', `testbed-dagger-engine-${version}:/var/lib/dagger`, `registry.dagger.io/engine:v${version}`, '--debug'];
    console.error(`Provisioning labeled Dagger engine: docker ${args.map(shellQuote).join(' ')}`);
    const created = await command('docker', args, { env, allowFailure: true });
    if (created.code) throw new Error(`Could not provision the labeled Dagger engine. Run it yourself:\ndocker ${args.map(shellQuote).join(' ')}\nDocker: ${created.stderr.trim()}`);
    inspect = await command('docker', ['container', 'inspect', name], { env });
  }
  const engine = JSON.parse(inspect.stdout)[0];
  const labels = engine.Config?.Labels ?? {};
  if (labels['dev.testbed.managed'] !== 'true' || labels['dev.testbed.slug'] !== 'dagger-engine') throw new Error(`Dagger engine '${name}' is not labeled dev.testbed.managed=true and dev.testbed.slug=dagger-engine. Refusing to use or modify it; provision a separate labeled engine and select it with _EXPERIMENTAL_DAGGER_RUNNER_HOST=docker-container://<name>.`);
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
    await command('dagger', ['version'], { env: childEnv });
    childEnv._EXPERIMENTAL_DAGGER_RUNNER_HOST = await checkEngine(childEnv);
    const services = await resolveServices(manifest ?? {}, childEnv);
    const exitCode = await new Promise((resolveCode, reject) => {
      const child = spawn('dagger', ['-m', moduleDir, 'call', fn, `--source=${projectDir}`, `--preset=${presetDir}`, `--service-params=${JSON.stringify(services)}`, ...args], {
        cwd: projectDir, env: childEnv, stdio: ['inherit', json ? 'pipe' : 'inherit', 'inherit'],
      });
      if (json) child.stdout.pipe(process.stderr);
      child.on('error', reject);
      child.on('close', code => resolveCode(code ?? 1));
    });
    return finish(exitCode);
  } catch (e) {
    const error = e.code === 'ENOENT' ? `${e.path ?? 'dagger'} is not installed. Install the Dagger CLI into ~/.local/bin and ensure Docker is available.` : e.message;
    if (!json) console.error(error);
    return finish(1, { error });
  }
}
