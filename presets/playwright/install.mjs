#!/usr/bin/env node
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
if (process.argv.length !== 3) throw new Error('Usage: install.sh <projectDir>');
const projectDir = path.resolve(process.argv[2]);
await readFile(path.join(projectDir, 'package.json'));
const npmrc = path.join(projectDir, '.npmrc');
let content = await readFile(npmrc, 'utf8').catch(error => { if (error.code === 'ENOENT') return ''; throw error; });
content = content.replace(/^\s*install-links\s*=.*(?:\r?\n|$)/gm, '');
await writeFile(npmrc, `${content}${content && !content.endsWith('\n') ? '\n' : ''}install-links=true\n`);
const presetDir = fileURLToPath(new URL('.', import.meta.url));
const result = spawnSync('npm', ['i', '-D', `@testbed/playwright@file:${presetDir}`], { cwd: projectDir, stdio: 'inherit' });
if (result.error) throw result.error;
process.exitCode = result.status ?? 1;
