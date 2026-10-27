export type Layout = { files: string[]; requirements?: string[]; packageJson?: string; pyproject?: string };
export type InstallPlan = { stack: 'node' | 'python'; manager: string; command: string };

export function installPlan(layout: Layout, override?: string): InstallPlan {
  const { files, requirements = [] } = layout;
  if (files.includes('package.json')) {
    const pkg = JSON.parse(layout.packageJson ?? '{}');
    const declared = String(pkg.packageManager ?? '').split('@')[0];
    if (declared && !['npm', 'pnpm', 'yarn'].includes(declared)) throw new Error(`Unsupported packageManager '${pkg.packageManager}'; use suite install:`);
    const manager = declared || (files.includes('pnpm-lock.yaml') ? 'pnpm' : files.includes('yarn.lock') ? 'yarn' : 'npm');
    const yarn1 = /^yarn@1\./.test(pkg.packageManager ?? '') || (!pkg.packageManager && files.includes('yarn.lock') && !files.includes('.yarnrc.yml'));
    const command = manager === 'pnpm' ? 'corepack enable && pnpm i --frozen-lockfile'
      : manager === 'yarn' ? `corepack enable && yarn install ${yarn1 ? '--frozen-lockfile' : '--immutable'}`
      : files.includes('package-lock.json') || files.includes('npm-shrinkwrap.json') ? 'npm ci' : 'npm install';
    return { stack: 'node', manager, command: override ?? command };
  }
  if (files.includes('uv.lock')) return { stack: 'python', manager: 'uv', command: override ?? 'python -m pip install uv && uv sync --frozen' };
  const preferred = ['test.txt', 'development.txt', 'dev.txt'].find(f => requirements.includes(f));
  if (preferred) return { stack: 'python', manager: 'pip', command: override ?? `pip install -r requirements/${preferred}` };
  if (files.includes('requirements.txt')) {
    const extra = ['requirements-test.txt', 'requirements-dev.txt'].filter(f => files.includes(f));
    return { stack: 'python', manager: 'pip', command: override ?? `pip install -r requirements.txt${extra.map(f => ` -r ${f}`).join('')}` };
  }
  if (files.includes('pyproject.toml')) {
    const project = /^\s*\[project\]\s*$/m.test(layout.pyproject ?? '');
    return { stack: 'python', manager: 'pip', command: override ?? (project ? "pip install -e '.[test,dev]' || pip install -e ." : 'pip install -e .') };
  }
  if (override) return { stack: 'python', manager: 'pip', command: override };
  throw new Error('Cannot detect stack: expected package.json, requirements/{test,development,dev}.txt, requirements.txt, pyproject.toml or uv.lock; set suite install: to override');
}
