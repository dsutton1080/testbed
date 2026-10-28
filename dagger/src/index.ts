import { dag, Container, Directory, File, Service, func, object, argument } from '@dagger.io/dagger';
import { parse } from 'yaml';
import { installPlan, imageKey } from './install.js';

type Suite = { cwd?: string; run: string; install?: string; image?: string; needs?: string | string[]; env?: Record<string, string> };
type Manifest = { version: number; name: string; services?: Record<string, Record<string, string>>; tests?: Record<string, Suite>; apps?: Record<string, Suite & { setup?: string; primary?: boolean; health?: string }>; compose?: unknown; dagger?: { ignore?: string[]; include?: string[] } };
type Context = { bindings: Record<string, Service>; values: Record<string, string>; unsupported: string[]; warnings: string[] };
const SUPPORTED = ['postgres', 'redis', 'mongo'];
// Applied at upload time to `source` (cannot be turned off) ...
const UPLOAD_IGNORE = ['**/node_modules', '**/.venv', '**/venv', '**/__pycache__'];
// ... and, for the rest, inside the function (manifest `dagger.include` removes entries).
const DEFAULT_IGNORE = [...UPLOAD_IGNORE, '.git', '**/.env', '**/.env.*', '!**/.env.example', '!**/.env.sample', '**/.next', '**/dist', '**/test-results', '**/playwright-report'];
const STRICT_UPLOAD_IGNORE = ['**/node_modules', '**/.venv', '**/venv', '**/__pycache__', '.git', '**/.env', '**/.env.*', '!**/.env.example', '!**/.env.sample', '**/.next', '**/dist', '**/test-results', '**/playwright-report'];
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
    let resolved: Record<string, Record<string, string>> = {};
    if (serviceParams) {
      resolved = JSON.parse(serviceParams);
      if (!resolved || typeof resolved !== 'object' || Array.isArray(resolved)) throw new Error('service-params must be a JSON mapping');
    }
    const ctx: Context = { bindings: {}, values: { slug: m.name }, unsupported: [], warnings: [] };
    for (const [name, declared] of Object.entries(m.services ?? {})) {
      if (!SUPPORTED.includes(name)) {
        ctx.unsupported.push(name);
        ctx.warnings.push(`service module '${name}' is not supported by the Dagger module (supported: ${SUPPORTED.join(', ')}); skipped. Suites referencing {services.${name}.*} fail.`);
        continue;
      }
      const p = resolved[name] ?? declared ?? {};
      for (const [key, value] of Object.entries(p)) {
        if (/\{[^{}]+\}/.test(String(value))) throw new Error(`Unresolved service parameter ${name}.${key}: ${value}. Use tb dagger to resolve host templates, or pass literal --service-params JSON file.`);
      }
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
        continue;
      }
      ctx.bindings[name] = c.withExposedPort(port).asService();
      for (const [key, value] of Object.entries({ host: name, port: String(port), url, internalUrl: url })) ctx.values[`services.${name}.${key}`] = value;
      ctx.values[`env.TB_SERVICE_${token(name)}_URL`] = url;
    }
    return ctx;
  }

  private template(value: string, ctx: Context): string {
    return value.replace(/\{(port|slug|(?:apps|services|env)\.[^{}]+)\}/g, (_, key: string) => {
      if (!(key in ctx.values)) {
        const svc = /^services\.([^.]+)\./.exec(key)?.[1];
        if (svc && ctx.unsupported.includes(svc)) throw new Error(`Template {${key}} references service module '${svc}', which the Dagger module does not support (supported: ${SUPPORTED.join(', ')})`);
        throw new Error(`Unknown or unsupported template {${key}}`);
      }
      return ctx.values[key];
    });
  }

  /** `source` is already filtered at upload time; with `dagger.include`, `full` (unfiltered but for UPLOAD_IGNORE) is filtered here. */
  private filter(source: Directory, m: Manifest, full: boolean): Directory {
    const ignore = m.dagger?.ignore ?? [], include = m.dagger?.include ?? [];
    if (!Array.isArray(ignore) || ignore.some(p => typeof p !== 'string')) throw new Error('dagger.ignore must be a list of patterns');
    if (!Array.isArray(include) || include.some(p => typeof p !== 'string')) throw new Error('dagger.include must be a list of patterns');
    const fixed = include.filter(p => UPLOAD_IGNORE.includes(p));
    if (fixed.length) throw new Error(`dagger.include cannot re-include ${fixed.join(', ')} (excluded at upload time)`);
    if (include.length && !full) throw new Error('dagger.include is set: pass --full-source=<same directory as --source> (tb dagger does this automatically)');
    // Includes that name a default entry remove it; others (e.g. **/.env.test) are re-included with a trailing negation.
    const defaults = full ? DEFAULT_IGNORE.filter(p => !include.includes(p)) : [];
    const negations = include.filter(p => !DEFAULT_IGNORE.includes(p)).map(p => `!${p}`);
    const exclude = [...defaults, ...ignore, ...negations];
    return exclude.length ? dag.directory().withDirectory('.', source, { exclude }) : source;
  }

  private async container(source: Directory, cwd: string, preset: Directory, opts: { install?: string; image?: string; run?: string; notes: string[] }): Promise<Container> {
    if (cwd.startsWith('/') || cwd.split('/').includes('..')) throw new Error('Suite/app cwd must stay inside source');
    const dir = source.directory(cwd), files = await dir.entries();
    const rootFiles = cwd === '.' || cwd === '' ? files : await source.entries();
    const packageJson = files.includes('package.json') ? await dir.file('package.json').contents() : undefined;
    const pyproject = files.includes('pyproject.toml') ? await dir.file('pyproject.toml').contents() : undefined;
    const requirements = files.some(f => f.replace(/\/$/, '') === 'requirements') ? await dir.directory('requirements').entries() : [];
    // Version files: the suite directory wins over the source root.
    const read = async (name: string) => files.includes(name) ? dir.file(name).contents() : rootFiles.includes(name) ? source.file(name).contents() : undefined;
    const versionFiles = { pythonVersion: await read('.python-version'), nvmrc: await read('.nvmrc'), nodeVersion: await read('.node-version') };
    const plan = installPlan({ files, packageJson, pyproject, requirements, versionFiles, run: opts.run }, opts.install, opts.image);
    opts.notes.push(...plan.notes);
    const key = imageKey(plan.image);
    let c = dag.container().from(plan.image)
      .withDirectory('/workspace', source)
      .withMountedDirectory('/home/dsutton/testbed/presets/playwright', preset)
      .withWorkdir(`/workspace/${cwd}`);
    if (plan.stack === 'node') {
      const pkg = JSON.parse(packageJson ?? '{}');
      const ref = pkg.devDependencies?.['@testbed/playwright'] ?? pkg.dependencies?.['@testbed/playwright'];
      if (typeof ref === 'string' && ref.startsWith('file:/')) c = c.withMountedDirectory(ref.slice(5), preset);
      c = c.withEnvVariable('NPM_CONFIG_INSTALL_LINKS', 'true')
        .withEnvVariable('COREPACK_ENABLE_DOWNLOAD_PROMPT', '0');
      if (plan.manager === 'npm') c = c.withMountedCache('/root/.npm', dag.cacheVolume(`testbed-npm-${key}`));
      if (plan.manager === 'pnpm') c = c.withEnvVariable('PNPM_HOME', '/pnpm')
        .withEnvVariable('npm_config_store_dir', '/pnpm/store')
        .withMountedCache('/pnpm/store', dag.cacheVolume(`testbed-pnpm-${key}`));
      if (plan.manager === 'yarn') c = c.withEnvVariable('YARN_CACHE_FOLDER', '/root/.cache/yarn')
        .withMountedCache('/root/.cache/yarn', dag.cacheVolume(`testbed-yarn-${key}`));
    } else {
      c = c.withMountedCache('/root/.cache/pip', dag.cacheVolume(`testbed-pip-${key}`));
      if (plan.manager === 'uv') c = c.withMountedCache('/root/.cache/uv', dag.cacheVolume(`testbed-uv-${key}`))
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
    @argument({ ignore: STRICT_UPLOAD_IGNORE }) source: Directory,
    @argument({ defaultPath: '/presets/playwright', ignore: ['**/node_modules', '.git'] }) preset: Directory,
    suite?: string,
    /** JSON file {module: params} resolved by tb dagger (may hold passwords: pass a 0600 file, not a literal) */
    serviceParams?: File,
    /** Same tree as source, uploaded with only node_modules/venv/__pycache__ excluded; required for manifest dagger.include */
    @argument({ ignore: UPLOAD_IGNORE }) fullSource?: Directory,
  ): Promise<string> {
    const base = fullSource ?? source;
    const m = await this.manifest(base);
    const selected = suite ? [[suite, m.tests![suite]] as const] : Object.entries(m.tests!).filter(([, s]) => !needsUp(s));
    if (!selected.length) throw new Error(Object.entries(m.tests!).map(([name]) => `[${name}] skipped: needs: up; run tb dagger playwright --suite=${name}`).join('\n') || 'No test suites');
    const results: string[] = [];
    if (!suite) for (const [name, spec] of Object.entries(m.tests!)) if (needsUp(spec)) {
      results.push(`[${name}] skipped: needs: up; run tb dagger playwright --suite=${name}`);
    }
    const files = this.filter(base, m, !!fullSource);
    const params = serviceParams ? await serviceParams.contents() : undefined;
    for (const [name, spec] of selected) {
      if (!spec) throw new Error(`Unknown suite '${name}'`);
      if (needsUp(spec)) throw new Error(`Suite '${name}' needs up; use tb dagger playwright --suite=${name}`);
      const ctx = this.services(m, params);
      for (const w of ctx.warnings) results.push(`[${name}] warning: ${w}`);
      const notes: string[] = [];
      let c = await this.container(files, spec.cwd ?? '.', preset, { install: spec.install, image: spec.image, run: spec.run, notes });
      for (const n of notes) results.push(`[${name}] ${n}`);
      c = this.environment(c, m, name, ctx, spec.env);
      results.push(`[${name}]\n${await c.withExec(['sh', '-ec', this.template(spec.run, ctx)]).stdout()}`);
    }
    return results.join('\n');
  }

  /** Browser suite against a single host-process primary app, with no host ports. */
  @func()
  async playwright(
    @argument({ ignore: STRICT_UPLOAD_IGNORE }) source: Directory,
    @argument({ defaultPath: '/presets/playwright', ignore: ['**/node_modules', '.git'] }) preset: Directory,
    suite: string,
    image: string = 'mcr.microsoft.com/playwright:v1.58.2-noble',
    /** JSON file {module: params} resolved by tb dagger */
    serviceParams?: File,
    @argument({ ignore: UPLOAD_IGNORE }) fullSource?: Directory,
  ): Promise<string> {
    const base = fullSource ?? source;
    const m = await this.manifest(base), spec = m.tests![suite];
    if (!spec) throw new Error(`Unknown suite '${suite}'`);
    if (spec.image) throw new Error(`Suite '${suite}' sets image:, which only applies to 'test'; playwright suites run in --image (default mcr.microsoft.com/playwright)`);
    const files = this.filter(base, m, !!fullSource);
    const apps = Object.entries(m.apps ?? {});
    if (m.compose || apps.length !== 1 || !apps[0][1].primary) throw new Error('playwright requires exactly one host-process app with primary: true and no compose');
    const [name, app] = apps[0], ctx = this.services(m, serviceParams ? await serviceParams.contents() : undefined), port = 21000;
    const url = `http://${name}:${port}`;
    Object.assign(ctx.values, { port: String(port), [`apps.${name}.url`]: url, [`apps.${name}.directUrl`]: url, [`apps.${name}.port`]: String(port), 'env.TB_BASE_URL': url, 'env.TB_BASE_URL_DIRECT': url, [`env.TB_${token(name)}_URL`]: url });
    const notes: string[] = [];
    let server = this.environment(await this.container(files, app.cwd ?? '.', preset, { install: app.install, run: app.run, notes }), m, suite, ctx, app.env);
    if (app.setup) server = server.withExec(['sh', '-ec', this.template(app.setup, ctx)]);
    const service = server.withExposedPort(port).asService({ args: ['sh', '-ec', this.template(app.run, ctx)] });
    // Add the app only after constructing its container, avoiding a circular binding.
    ctx.bindings[name] = service;
    let c = this.environment(await this.container(files, spec.cwd ?? '.', preset, { install: spec.install, image, run: spec.run, notes }), m, suite, ctx, spec.env);
    if (app.health) {
      const health = this.template(app.health, ctx);
      if (!health.startsWith('/')) throw new Error('App health must be an HTTP path');
      c = c.withExec(['node', '--input-type=module', '-e', `const url=process.env.TB_BASE_URL+${JSON.stringify(health)}; for(let i=0;i<120;i++){try{const r=await fetch(url);if(r.status>=200&&r.status<400)process.exit(0)}catch{} await new Promise(r=>setTimeout(r,1000))}throw Error('App health timed out: '+url)`]);
    }
    const out = await c.withExec(['sh', '-ec', this.template(spec.run, ctx)]).stdout();
    return [...ctx.warnings.map(w => `warning: ${w}`), ...notes, out].join('\n');
  }
}
