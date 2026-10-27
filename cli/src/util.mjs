import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
export const sleep = ms => new Promise(r => setTimeout(r, ms));
export const exists = p => fs.access(p).then(() => true, () => false);
export const expandHome = p => p === '~' ? os.homedir() : p.replace(/^~\//, `${os.homedir()}/`);
export const shellQuote = s => `'${String(s).replaceAll("'", "'\\''")}'`;
export async function atomicJSON(file, value) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  await fs.writeFile(tmp, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 });
  await fs.rename(tmp, file);
}
export async function command(bin, args = [], opts = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, { cwd: opts.cwd, env: opts.env || process.env, stdio: opts.stdio || ['ignore', 'pipe', 'pipe'] });
    let stdout = '', stderr = '';
    child.stdout?.on('data', d => { stdout += d; opts.output?.write(d); });
    child.stderr?.on('data', d => { stderr += d; opts.output?.write(d); });
    child.on('error', reject);
    child.on('close', (code, signal) => {
      const result = { code: code ?? 1, signal, stdout, stderr };
      if (result.code && !opts.allowFailure) reject(new Error(`${bin} ${args.slice(0, 4).join(' ')} failed (${result.code}): ${stderr.trim() || stdout.trim()}`));
      else resolve(result);
    });
  });
}
export async function available(bin) { return command('sh', ['-c', `command -v ${shellQuote(bin)}`], { allowFailure: true }).then(r => r.code === 0); }
// `transform` post-processes each substituted value (not the template text),
// e.g. to escape `$` for Compose interpolation.
export function template(value, context, transform = v => v) {
  if (typeof value === 'string') return value.replace(/(?<!\$)\{([a-zA-Z_][\w.-]*)\}/g, (_, key) => {
    let found = context;
    for (const part of key.split('.')) found = found != null && Object.hasOwn(Object(found), part) ? found[part] : undefined;
    if (found === undefined || found === null || typeof found === 'object') throw new Error(`Unknown placeholder: {${key}}`);
    return transform(String(found));
  });
  if (Array.isArray(value)) return value.map(v => template(v, context, transform));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, template(v, context, transform)]));
  return value;
}
// Compose interpolates `$VAR`/`${VAR}` in every string; `$$` is a literal `$`.
export const composeEscape = v => v.replaceAll('$', '$$$$');
