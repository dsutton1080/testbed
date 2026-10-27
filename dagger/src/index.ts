import { dag, Container, Directory, Service, func, object, argument } from '@dagger.io/dagger';
import { parse } from 'yaml';
import { installPlan } from './install.js';

type Suite = { cwd?: string; run: string; install?: string; needs?: string | string[]; env?: Record<string, string> };
type Manifest = { version: number; name: string; services?: Record<string, Record<string, string>>; tests?: Record<string, Suite>; apps?: Record<string, Suite & { setup?: string; primary?: boolean; health?: string }>; compose?: unknown; dagger?: { ignore?: string[] } };
type Context = { bindings: Record<string, Service>; values: Record<string, string> };
const token = (s: string) => s.toUpperCase().replace(/[^A-Z0-9]/g, '_');
const needsUp = (s: Suite) => Array.isArray(s.needs) ? s.needs.includes('up') : s.needs === 'up';

@object()
export class Testbed {
  private async manifest(source: Directory): Promise<Manifest> {
    const m = parse(await source.file('testbed.yaml').contents()) as Manifest;
    if (m?.version !== 1 || !m.name || !m.tests) throw new Error('Expected a version: 1 testbed.yaml with name and tests');
    return m;
  }

  private services(m: Manifest, serviceParams?: string): Context {
    if (serviceParams) {
      const resolved = JSON.parse(serviceParams);
      if (!resolved || typeof resolved !== 'object' || Array.isArray(resolved)) throw new Error('service-params must be a JSON mapping');
      m = { ...m, services: resolved };
    }
    for (const [name, params] of Object.entries(m.services ?? {})) for (const [key, value] of Object.entries(params)) {
      if (/\{[^{}]+\}/.test(String(value))) throw new Error(`Unresolved service parameter ${name}.${key}: ${value}. Use tb dagger to resolve host templates, or pass literal --service-params JSON.`);
    }
    const ctx: Context = { bindings: {}, values: { slug: m.name } };
    for (const [name, p] of Object.entries(m.services ?? {})) {
      let c: Container, port: number, url: string;
      if (name === 'postgres') {
        const user = p.user ?? 'app', password = p.password ?? 'app', db = p.db ?? 'app';
        port = 5432;
        c = dag.container().from(`postgres:${p.version ?? '16'}`)
          .withEnvVariable('POSTGRES_USER', user).withEnvVariable('POSTGRES_PASSWORD', password).withEnvVariable('POSTGRES_DB', db);
        url = `postgresql://${encodeURIComponent(user)}:${encodeURIComponent(password)}@${name}:${port}/${encodeURIComponent(db)}`;
        for (const [key, value] of Object.entries({ user, password, db })) ctx.values[`services.${name}.${key}`] = value;
      } else if (name === 'redis') {
        port = 6379;
        c = dag.container().from(`redis:${p.version ?? '7-alpine'}`).withDefaultArgs(['redis-server', '--save', '', '--appendonly', 'no']);
        url = `redis://${name}:${port}/0`;
      } else if (name === 'mongo') {
        port = 27017;
        c = dag.container().from(`mongo:${p.version ?? '7'}`);
        url = `mongodb://${name}:${port}/${p.db ?? 'app'}`;
        ctx.values[`services.${name}.db`] = p.db ?? 'app';
      } else {
        throw new Error(`Dagger service module '${name}' is unsupported (supported: postgres, redis, mongo)`);
      }
      ctx.bindings[name] = c.withExposedPort(port).asService();
      for (const [key, value] of Object.entries({ host: name, port: String(port), url, internalUrl: url })) ctx.values[`services.${name}.${key}`] = value;
      ctx.values[`env.TB_SERVICE_${token(name)}_URL`] = url;
    }
    return ctx;
  }

  private template(value: string, ctx: Context): string {
    return value.replace(/\{(port|slug|(?:apps|services|env)\.[^{}]+)\}/g, (_, key: string) => {
      if (!(key in ctx.values)) throw new Error(`Unknown or unsupported template {${key}}`);
      return ctx.values[key];
    });
  }

  private filter(source: Directory, m: Manifest): Directory {
    const ignore = m.dagger?.ignore ?? [];
    if (!Array.isArray(ignore) || ignore.some(p => typeof p !== 'string')) throw new Error('dagger.ignore must be a list of patterns');
    return ignore.length ? dag.directory().withDirectory('.', source, { exclude: ignore }) : source;
  }

  private async container(source: Directory, cwd: string, preset: Directory, install?: string, image?: string): Promise<Container> {
    if (cwd.startsWith('/') || cwd.split('/').includes('..')) throw new Error('Suite/app cwd must stay inside source');
    const dir = source.directory(cwd), files = await dir.entries();
    const packageJson = files.includes('package.json') ? await dir.file('package.json').contents() : undefined;
    const pyproject = files.includes('pyproject.toml') ? await dir.file('pyproject.toml').contents() : undefined;
    const requirements = files.some(f => f.replace(/\/$/, '') === 'requirements') ? await dir.directory('requirements').entries() : [];
    const plan = installPlan({ files, packageJson, pyproject, requirements }, install);
    let c = dag.container().from(image ?? (plan.stack === 'node' ? 'node:22' : 'python:3.12'))
      .withDirectory('/workspace', source)
      .withMountedDirectory('/home/dsutton/testbed/presets/playwright', preset)
      .withWorkdir(`/workspace/${cwd}`);
    if (plan.stack === 'node') {
      const pkg = JSON.parse(packageJson!);
      const ref = pkg.devDependencies?.['@testbed/playwright'] ?? pkg.dependencies?.['@testbed/playwright'];
      if (typeof ref === 'string' && ref.startsWith('file:/')) c = c.withMountedDirectory(ref.slice(5), preset);
      c = c.withEnvVariable('NPM_CONFIG_INSTALL_LINKS', 'true')
        .withEnvVariable('COREPACK_ENABLE_DOWNLOAD_PROMPT', '0');
      if (plan.manager === 'npm') c = c.withMountedCache('/root/.npm', dag.cacheVolume('testbed-npm-node22'));
      if (plan.manager === 'pnpm') c = c.withEnvVariable('PNPM_HOME', '/pnpm')
        .withEnvVariable('npm_config_store_dir', '/pnpm/store')
        .withMountedCache('/pnpm/store', dag.cacheVolume('testbed-pnpm-node22'));
      if (plan.manager === 'yarn') c = c.withEnvVariable('YARN_CACHE_FOLDER', '/root/.cache/yarn')
        .withMountedCache('/root/.cache/yarn', dag.cacheVolume('testbed-yarn-node22'));
    } else {
      c = c.withMountedCache('/root/.cache/pip', dag.cacheVolume('testbed-pip-python312'));
      if (plan.manager === 'uv') c = c.withMountedCache('/root/.cache/uv', dag.cacheVolume('testbed-uv-python312'))
        .withEnvVariable('UV_PROJECT_ENVIRONMENT', '/opt/venv').withEnvVariable('VIRTUAL_ENV', '/opt/venv')
        .withEnvVariable('PATH', '/opt/venv/bin:$PATH', { expand: true });
    }
    return c.withExec(['sh', '-ec', plan.command]);
  }

  private environment(c: Container, m: Manifest, suite: string, ctx: Context, local: Record<string, string> = {}): Container {
    const vars: Record<string, string> = {
      TB_SLUG: m.name, TB_PROJECT_DIR: '/workspace', TB_RUN_ID: 'dagger', TB_SUITE: suite,
      TB_RESULTS_DIR: `/tmp/testbed-results/${suite}`, TB_ALLURE_RESULTS_DIR: `/tmp/testbed-results/${suite}/allure-results`,
    };
    for (const [key, value] of Object.entries(ctx.values)) if (key.startsWith('env.')) vars[key.slice(4)] = value;
    for (const [key, value] of Object.entries(vars)) ctx.values[`env.${key}`] = value;
    for (const [name, service] of Object.entries(ctx.bindings)) c = c.withServiceBinding(name, service);
    for (const [key, value] of Object.entries({ ...vars, ...local })) c = c.withEnvVariable(key, this.template(String(value), ctx));
    return c.withExec(['mkdir', '-p', vars.TB_ALLURE_RESULTS_DIR]);
  }

  /** Run selected unit/integration suite, or all suites that do not need up. */
  @func()
  async test(
    @argument({ ignore: ['**/node_modules', '**/.venv', '**/venv', '**/__pycache__', '.git', '**/.env', '**/.env.*', '!**/.env.example', '!**/.env.sample', '**/.next', '**/dist', '**/test-results', '**/playwright-report'] }) source: Directory,
    @argument({ defaultPath: '/presets/playwright', ignore: ['**/node_modules', '.git'] }) preset: Directory,
    suite?: string,
    serviceParams?: string,
  ): Promise<string> {
    const m = await this.manifest(source);
    const selected = suite ? [[suite, m.tests![suite]] as const] : Object.entries(m.tests!).filter(([, s]) => !needsUp(s));
    if (!selected.length) throw new Error(Object.entries(m.tests!).map(([name]) => `[${name}] skipped: needs: up; run tb dagger playwright --suite=${name}`).join('\n') || 'No test suites');
    const results: string[] = [];
    if (!suite) for (const [name, spec] of Object.entries(m.tests!)) if (needsUp(spec)) {
      results.push(`[${name}] skipped: needs: up; run tb dagger playwright --suite=${name}`);
    }
    source = this.filter(source, m);
    for (const [name, spec] of selected) {
      if (!spec) throw new Error(`Unknown suite '${name}'`);
      if (needsUp(spec)) throw new Error(`Suite '${name}' needs up; use tb dagger playwright --suite=${name}`);
      const ctx = this.services(m, serviceParams);
      let c = await this.container(source, spec.cwd ?? '.', preset, spec.install);
      c = this.environment(c, m, name, ctx, spec.env);
      results.push(`[${name}]\n${await c.withExec(['sh', '-ec', this.template(spec.run, ctx)]).stdout()}`);
    }
    return results.join('\n');
  }

  /** Browser suite against a single host-process primary app, with no host ports. */
  @func()
  async playwright(
    @argument({ ignore: ['**/node_modules', '**/.venv', '**/venv', '**/__pycache__', '.git', '**/.env', '**/.env.*', '!**/.env.example', '!**/.env.sample', '**/.next', '**/dist', '**/test-results', '**/playwright-report'] }) source: Directory,
    @argument({ defaultPath: '/presets/playwright', ignore: ['**/node_modules', '.git'] }) preset: Directory,
    suite: string,
    image: string = 'mcr.microsoft.com/playwright:v1.58.2-noble',
    serviceParams?: string,
  ): Promise<string> {
    const m = await this.manifest(source), spec = m.tests![suite];
    if (!spec) throw new Error(`Unknown suite '${suite}'`);
    source = this.filter(source, m);
    const apps = Object.entries(m.apps ?? {});
    if (m.compose || apps.length !== 1 || !apps[0][1].primary) throw new Error('playwright requires exactly one host-process app with primary: true and no compose');
    const [name, app] = apps[0], ctx = this.services(m, serviceParams), port = 21000;
    const url = `http://${name}:${port}`;
    Object.assign(ctx.values, { port: String(port), [`apps.${name}.url`]: url, [`apps.${name}.directUrl`]: url, [`apps.${name}.port`]: String(port), 'env.TB_BASE_URL': url, 'env.TB_BASE_URL_DIRECT': url, [`env.TB_${token(name)}_URL`]: url });
    let server = this.environment(await this.container(source, app.cwd ?? '.', preset, app.install), m, suite, ctx, app.env);
    if (app.setup) server = server.withExec(['sh', '-ec', this.template(app.setup, ctx)]);
    const service = server.withExposedPort(port).asService({ args: ['sh', '-ec', this.template(app.run, ctx)] });
    // Add the app only after constructing its container, avoiding a circular binding.
    ctx.bindings[name] = service;
    let c = this.environment(await this.container(source, spec.cwd ?? '.', preset, spec.install, image), m, suite, ctx, spec.env);
    if (app.health) {
      const health = this.template(app.health, ctx);
      if (!health.startsWith('/')) throw new Error('App health must be an HTTP path');
      c = c.withExec(['node', '--input-type=module', '-e', `const url=process.env.TB_BASE_URL+${JSON.stringify(health)}; for(let i=0;i<120;i++){try{const r=await fetch(url);if(r.status>=200&&r.status<400)process.exit(0)}catch{} await new Promise(r=>setTimeout(r,1000))}throw Error('App health timed out: '+url)`]);
    }
    return c.withExec(['sh', '-ec', this.template(spec.run, ctx)]).stdout();
  }
}
