import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { homedir } from 'node:os';

const moduleDir = fileURLToPath(new URL('../../../dagger/', import.meta.url));
export async function run({ projectDir, manifest, env = {}, argv = [], json = false }) {
  const finish = (exitCode, extra = {}) => {
    if (json) console.log(JSON.stringify({ status: exitCode === 0 ? 'passed' : 'failed', exitCode, ...extra }));
    return exitCode;
  };
  const args = [...argv];
  if (args[0] === '--') args.shift();
  const fn = args.shift();
  if (!fn || fn.startsWith('-')) {
    const error = 'Usage: tb dagger <test|playwright> [--suite=<name>] [Dagger function arguments]';
    if (!json) console.error(error);
    return finish(1, { error });
  }
  if (args[0] === '--') args.shift();
  try {
    const exitCode = await new Promise((resolve, reject) => {
      const child = spawn('dagger', ['-m', moduleDir, 'call', fn, `--source=${projectDir}`, ...args], {
        cwd: projectDir, env: { ...process.env, ...env, PATH: `${homedir()}/.local/bin:${process.env.PATH ?? ''}` },
        stdio: ['inherit', json ? 'pipe' : 'inherit', 'inherit'],
      });
      if (json) child.stdout.pipe(process.stderr);
      child.on('error', reject);
      child.on('close', code => resolve(code ?? 1));
    });
    return finish(exitCode);
  } catch (e) {
    const error = e.code === 'ENOENT' ? 'dagger is not installed. Install the Dagger CLI into ~/.local/bin.' : e.message;
    if (!json) console.error(error);
    return finish(1, { error });
  }
}
