export type Layout = {
  files: string[]; requirements?: string[]; packageJson?: string; pyproject?: string;
  /** Contents of .python-version / .nvmrc / .node-version (suite dir first, then the source root). */
  versionFiles?: { pythonVersion?: string; nvmrc?: string; nodeVersion?: string };
  /** The suite's `run` command; disambiguates a directory with both Node and Python markers. */
  run?: string;
};
export type InstallPlan = { stack: 'node' | 'python'; manager: string; command: string; image: string; notes: string[] };

const DEFAULT_IMAGE = { node: 'node:22', python: 'python:3.12' };
const PY_REQ = ['test.txt', 'development.txt', 'dev.txt', 'local.txt'];
const pythonRun = /(^|[\s;&|(])(pytest|py\.test|python3?|manage\.py|tox|nox|coverage|uv run|poetry run)(\s|$)/;
const nodeRun = /(^|[\s;&|(])(npm|npx|node|yarn|pnpm|jest|vitest|playwright|mocha|tsx|ts-node)(\s|$)/;

/** `v20.11.0` / `20` / `3.11.4` -> tag; anything else (lts/*, system, pyenv paths) -> undefined. */
export function versionTag(content?: string): string | undefined {
  const first = (content ?? '').split('\n').map(l => l.trim()).find(l => l && !l.startsWith('#'));
  const m = first && /^v?(\d+(?:\.\d+){0,2})$/.exec(first);
  return m ? m[1] : undefined;
}

/** Cache-volume key for an image; the defaults keep their historical names. */
export function imageKey(image: string): string {
  if (image === DEFAULT_IMAGE.node) return 'node22';
  if (image === DEFAULT_IMAGE.python) return 'python312';
  return image.replace(/[^a-zA-Z0-9]+/g, '-').replace(/^-|-$/g, '').toLowerCase();
}

export function installPlan(layout: Layout, override?: string, imageOverride?: string): InstallPlan {
  const { files, requirements = [] } = layout;
  const notes: string[] = [];
  const hasNode = files.includes('package.json');
  const pyLocks = ['uv.lock', 'poetry.lock', 'Pipfile.lock'].some(f => files.includes(f));
  const pyReqs = files.includes('requirements.txt') || files.some(f => /^requirements-.+\.txt$/.test(f)) || requirements.some(f => PY_REQ.includes(f));
  const pyMarkers = pyLocks || pyReqs || files.includes('pyproject.toml');
  let stack: 'node' | 'python';
  if (hasNode && pyMarkers) {
    const run = layout.run ?? '';
    const py = pythonRun.test(run), node = nodeRun.test(run);
    if (py && !node) { stack = 'python'; notes.push('Both package.json and Python markers found; chose Python because the suite run command is a Python command'); }
    else if (node && !py) { stack = 'node'; notes.push('Both package.json and Python markers found; chose Node because the suite run command is a Node command'); }
    else if (pyLocks || pyReqs) { stack = 'python'; notes.push('Both package.json and Python markers found; chose Python because a Python lockfile/requirements file exists (set suite image:/install: to override)'); }
    else { stack = 'node'; notes.push('Both package.json and pyproject.toml found; chose Node (set suite image:/install: to override)'); }
  } else if (hasNode) stack = 'node';
  else if (pyMarkers) stack = 'python';
  else if (imageOverride && /node/.test(imageOverride) && !/python/.test(imageOverride)) stack = 'node';
  else if (override || imageOverride) stack = 'python';
  else throw new Error('Cannot detect stack: expected package.json, requirements/{test,development,dev,local}.txt, requirements.txt, pyproject.toml or uv.lock; set suite install:/image: to override');

  const v = layout.versionFiles ?? {};
  let image = imageOverride, source = 'image override';
  if (!image) {
    const tag = stack === 'python' ? versionTag(v.pythonVersion) : versionTag(v.nvmrc) ?? versionTag(v.nodeVersion);
    const from = stack === 'python' ? '.python-version' : versionTag(v.nvmrc) ? '.nvmrc' : '.node-version';
    image = tag ? `${stack === 'python' ? 'python' : 'node'}:${tag}` : DEFAULT_IMAGE[stack];
    source = tag ? from : 'default';
  }
  notes.push(`Using image ${image} (${source}), ${stack} stack`);

  if (stack === 'node') {
    if (!hasNode) return { stack, manager: 'npm', command: override ?? 'npm install', image, notes };
    const pkg = JSON.parse(layout.packageJson ?? '{}');
    const declared = String(pkg.packageManager ?? '').split('@')[0];
    if (declared && !['npm', 'pnpm', 'yarn'].includes(declared)) throw new Error(`Unsupported packageManager '${pkg.packageManager}'; use suite install:`);
    const manager = declared || (files.includes('pnpm-lock.yaml') ? 'pnpm' : files.includes('yarn.lock') ? 'yarn' : 'npm');
    const yarn1 = /^yarn@1\./.test(pkg.packageManager ?? '') || (!pkg.packageManager && files.includes('yarn.lock') && !files.includes('.yarnrc.yml'));
    const command = manager === 'pnpm' ? 'corepack enable && pnpm i --frozen-lockfile'
      : manager === 'yarn' ? `corepack enable && yarn install ${yarn1 ? '--frozen-lockfile' : '--immutable'}`
      : files.includes('package-lock.json') || files.includes('npm-shrinkwrap.json') ? 'npm ci' : 'npm install';
    return { stack, manager, command: override ?? command, image, notes };
  }
  const py = (manager: string, command: string): InstallPlan => ({ stack, manager, command: override ?? command, image, notes });
  if (files.includes('uv.lock')) return py('uv', 'python -m pip install uv && uv sync --frozen');
  const preferred = PY_REQ.find(f => requirements.includes(f));
  if (preferred) return py('pip', `pip install -r requirements/${preferred}`);
  if (files.includes('requirements.txt')) {
    const extra = ['requirements-test.txt', 'requirements-dev.txt'].filter(f => files.includes(f));
    return py('pip', `pip install -r requirements.txt${extra.map(f => ` -r ${f}`).join('')}`);
  }
  if (files.includes('pyproject.toml')) {
    const project = /^\s*\[project\]\s*$/m.test(layout.pyproject ?? '');
    return py('pip', project ? "pip install -e '.[test,dev]' || pip install -e ." : 'pip install -e .');
  }
  if (override) return py('pip', override);
  throw new Error('Cannot detect Python dependencies: expected requirements/{test,development,dev,local}.txt, requirements.txt, pyproject.toml or uv.lock; set suite install: to override');
}
