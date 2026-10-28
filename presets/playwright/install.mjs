#!/usr/bin/env node
import { readFile, writeFile, realpath, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { buildVendor, VENDOR_REL } from './vendor.mjs';
if (process.argv.length !== 3) throw new Error('Usage: install.sh <projectDir>');
const projectDir = await realpath(path.resolve(process.argv[2]));
await readFile(path.join(projectDir, 'package.json'));

// npm reads .npmrc from the workspace root for workspace installs, so find it.
const globToRegExp = pattern => new RegExp(`^${pattern.replace(/^\.\//, '').replace(/\/+$/, '').split('/').map(part => part === '**' ? '.*' : part.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '[^/]*').replace(/\?/g, '[^/]')).join('/')}$`);
async function workspaceRoot(dir) {
  for (let current = path.dirname(dir); ; current = path.dirname(current)) {
    try {
      const pkg = JSON.parse(await readFile(path.join(current, 'package.json'), 'utf8'));
      const patterns = Array.isArray(pkg.workspaces) ? pkg.workspaces : pkg.workspaces?.packages;
      const relative = path.relative(current, dir).split(path.sep).join('/');
      const included = (patterns || []).filter(item => !item.startsWith('!')).some(item => globToRegExp(item).test(relative));
      const excluded = (patterns || []).filter(item => item.startsWith('!')).some(item => globToRegExp(item.slice(1)).test(relative));
      if (included && !excluded) return current;
    } catch (error) { if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error; }
    if (path.dirname(current) === current) return null;
  }
}
const root = await workspaceRoot(projectDir);
const configDir = root ?? projectDir;
const npmrc = path.join(configDir, '.npmrc');
// Never touch the user-level npm config.
const homes = new Set([os.homedir(), process.env.HOME].filter(Boolean));
for (const home of [...homes]) homes.add(await realpath(home).catch(() => home));
if (homes.has(configDir)) throw new Error(`Refusing to write ${npmrc}: that is the user-level npm config. Run this inside a project directory.`);

let content = await readFile(npmrc, 'utf8').catch(error => { if (error.code === 'ENOENT') return ''; throw error; });
content = content.replace(/^\s*install-links\s*=.*(?:\r?\n|$)/gm, '');
await writeFile(npmrc, `${content}${content && !content.endsWith('\n') ? '\n' : ''}install-links=true\n`);
const presetDir = fileURLToPath(new URL('.', import.meta.url));
// Vendor the preset into the project and depend on it by a RELATIVE path, so the
// lockfile has no machine-specific absolute paths and `npm ci` works in CI/Docker.
const vendorDir = path.join(projectDir, VENDOR_REL);
await rm(vendorDir, { recursive: true, force: true });
await buildVendor(presetDir, vendorDir);
console.log(`vendored preset into ${vendorDir}`);
const args = ['i', '-D', `@testbed/playwright@file:./${VENDOR_REL}`];
if (root) { args.push('-w', path.relative(root, projectDir).split(path.sep).join('/')); console.log(`npm workspace detected; wrote install-links=true to ${npmrc}`); }
const result = spawnSync('npm', args, { cwd: configDir, stdio: 'inherit' });
if (result.error) throw result.error;
process.exitCode = result.status ?? 1;
