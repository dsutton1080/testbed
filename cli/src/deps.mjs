// Host-side Node dependency handling for `tb test`.
//
// Fresh worktrees have no node_modules (it is gitignored), so suites that run
// `npx playwright test` or `node_modules/.bin/...` used to fail, or make npx
// download the tool into the shared ~/.npm/_npx cache, where concurrent runs
// collide (ENOTEMPTY on rename). tb therefore installs a suite directory's
// locked dependencies when they are missing, and keeps any remaining npx
// downloads in a per-env cache.
import fs from 'node:fs/promises';
import path from 'node:path';
import { exists } from './util.mjs';
import { stateRoot } from './state.mjs';

// First match wins; only lockfile installs, so tb never re-resolves versions.
const LOCKFILES = [
  ['package-lock.json', 'npm ci'],
  ['npm-shrinkwrap.json', 'npm ci'],
  ['pnpm-lock.yaml', 'pnpm install --frozen-lockfile'],
  ['yarn.lock', 'yarn install --frozen-lockfile'],
];
// Machine-wide: concurrent installs share the package manager's cache.
export const INSTALL_LOCK = path.join('locks', 'node-install.lock');
export const INSTALL_TIMEOUT_MS = 30 * 60_000;

export async function inferInstall(dir) {
  for (const [file, script] of LOCKFILES) if (await exists(path.join(dir, file))) return script;
  return null;
}
const hasNodeModules = dir => exists(path.join(dir, 'node_modules'));

// What to install before a suite in `dir`, or null.
// - `--install` (force): the suite's `install:` command, else the lockfile install.
// - Otherwise only when dir has package.json but no node_modules: same choice.
export async function planInstall(dir, specInstall, force) {
  if (!force && (!await exists(path.join(dir, 'package.json')) || await hasNodeModules(dir))) return null;
  const script = specInstall || await inferInstall(dir);
  if (!script) return null;
  return { script, reason: force ? '--install' : 'node_modules missing' };
}

// npx keeps downloads in $npm_config_cache/_npx. When a suite dir still has no
// local node_modules, give the env its own npm cache so concurrent tb runs
// never race on the shared one. An explicit npm_config_cache is respected.
export async function npxIsolation(dir, slug, env) {
  if (await hasNodeModules(dir) || env.npm_config_cache || env.NPM_CONFIG_CACHE) return null;
  const cache = path.join(stateRoot(), 'npm-cache', slug);
  await fs.mkdir(cache, { recursive: true, mode: 0o700 });
  return cache;
}
