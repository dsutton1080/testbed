import { cp, mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

export const VENDOR_REL = 'vendor/testbed-playwright';
// Explicit allowlist: no node_modules, tests, lockfile or installer scripts.
export const FILES = ['package.json', 'index.mjs', 'index.cjs', 'index.d.ts', 'index.d.cts', 'README.md'];
export const NOTE = '> Generated copy of @testbed/playwright. Do not edit; re-run `install.sh` from the testbed repo to update.\n\n';

const git = (dir, ...args) => { const r = spawnSync('git', ['-C', dir, ...args], { encoding: 'utf8' }); return r.status === 0 ? r.stdout.trim() : null; };

export function sourceInfo(presetDir) {
  const commit = git(presetDir, 'rev-parse', 'HEAD') ?? 'unknown';
  const date = git(presetDir, 'log', '-1', '--format=%cI') ?? 'unknown';
  const dirty = git(presetDir, 'status', '--porcelain', '--', '.') ? ' (uncommitted changes in preset)' : '';
  return `testbed-commit: ${commit}${dirty}\ncommit-date: ${date}\n`;
}

export async function buildVendor(presetDir, dest) {
  await mkdir(dest, { recursive: true });
  for (const file of FILES) {
    if (file === 'README.md') await writeFile(path.join(dest, file), NOTE + await readFile(path.join(presetDir, file), 'utf8'));
    else await cp(path.join(presetDir, file), path.join(dest, file));
  }
  await writeFile(path.join(dest, '.testbed-source'), sourceInfo(presetDir));
}
