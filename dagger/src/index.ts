import { dag, Container, Directory, Service, func, object } from '@dagger.io/dagger';
import { parse } from 'yaml';

type Suite = { cwd?: string; run: string; needs?: string | string[]; env?: Record<string, string> };
type Manifest = { version: number; name: string; services?: Record<string, Record<string, string>>; tests?: Record<string, Suite>; apps?: Record<string, Suite & { setup?: string; primary?: boolean; health?: string }>; compose?: unknown };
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

  private services(m: Manifest): Context {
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

  private async container(source: Directory, cwd: string, image?: string): Promise<Container> {
    if (cwd.startsWith('/') || cwd.split('/').includes('..')) throw new Error('Suite/app cwd must stay inside source');
    const files = await source.directory(cwd).entries();
    const node = files.includes('package.json');
    const python = files.includes('pyproject.toml') || files.includes('requirements.txt');
    if (!image && !node && !python) throw new Error(`Cannot detect stack in ${cwd}: expected package.json, pyproject.toml or requirements.txt`);
    let c = dag.container().from(image ?? (node ? 'node:22' : 'python:3.12'))
      .withDirectory('/workspace', source, { exclude: ['**/node_modules', '**/.venv', '**/__pycache__', '.git'] })
      .withWorkdir(`/workspace/${cwd}`);
    if (node) {
      c = c.withMountedCache('/root/.npm', dag.cacheVolume('testbed-npm-node22'))
        .withExec(['sh', '-ec', files.includes('package-lock.json') ? 'npm ci' : 'npm install']);
    } else if (python) {
      c = c.withMountedCache('/root/.cache/pip', dag.cacheVolume('testbed-pip-python312'))
        .withExec(['sh', '-ec', files.includes('requirements.txt') ? 'pip install -r requirements.txt' : 'pip install -e .']);
    }
    return c;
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
  async test(source: Directory, suite?: string): Promise<string> {
    const m = await this.manifest(source);
    const selected = suite ? [[suite, m.tests![suite]] as const] : Object.entries(m.tests!).filter(([, s]) => !needsUp(s));
    if (!selected.length) throw new Error('No suites without needs: up; use playwright for browser suites');
    const results: string[] = [];
    for (const [name, spec] of selected) {
      if (!spec) throw new Error(`Unknown suite '${name}'`);
      if (needsUp(spec)) throw new Error(`Suite '${name}' needs up; use tb dagger playwright --suite=${name}`);
      const ctx = this.services(m);
      let c = await this.container(source, spec.cwd ?? '.');
      c = this.environment(c, m, name, ctx, spec.env);
      results.push(`[${name}]\n${await c.withExec(['sh', '-ec', this.template(spec.run, ctx)]).stdout()}`);
    }
    return results.join('\n');
  }

  /** Browser suite against a single host-process primary app, with no host ports. */
  @func()
  async playwright(source: Directory, suite: string, image: string = 'mcr.microsoft.com/playwright:v1.58.2-noble'): Promise<string> {
    const m = await this.manifest(source), spec = m.tests![suite];
    if (!spec) throw new Error(`Unknown suite '${suite}'`);
    const apps = Object.entries(m.apps ?? {});
    if (m.compose || apps.length !== 1 || !apps[0][1].primary) throw new Error('playwright requires exactly one host-process app with primary: true and no compose');
    const [name, app] = apps[0], ctx = this.services(m), port = 21000;
    const url = `http://${name}:${port}`;
    Object.assign(ctx.values, { port: String(port), [`apps.${name}.url`]: url, [`apps.${name}.directUrl`]: url, [`apps.${name}.port`]: String(port), 'env.TB_BASE_URL': url, 'env.TB_BASE_URL_DIRECT': url, [`env.TB_${token(name)}_URL`]: url });
    let server = this.environment(await this.container(source, app.cwd ?? '.'), m, suite, ctx, app.env);
    if (app.setup) server = server.withExec(['sh', '-ec', this.template(app.setup, ctx)]);
    const service = server.withExposedPort(port).asService({ args: ['sh', '-ec', this.template(app.run, ctx)] });
    // Add the app only after constructing its container, avoiding a circular binding.
    ctx.bindings[name] = service;
    let c = this.environment(await this.container(source, spec.cwd ?? '.', image), m, suite, ctx, spec.env);
    if (app.health) {
      const health = this.template(app.health, ctx);
      if (!health.startsWith('/')) throw new Error('App health must be an HTTP path');
      c = c.withExec(['node', '--input-type=module', '-e', `const url=process.env.TB_BASE_URL+${JSON.stringify(health)}; for(let i=0;i<120;i++){try{const r=await fetch(url);if(r.status>=200&&r.status<400)process.exit(0)}catch{} await new Promise(r=>setTimeout(r,1000))}throw Error('App health timed out: '+url)`]);
    }
    return c.withExec(['sh', '-ec', this.template(spec.run, ctx)]).stdout();
  }
}
