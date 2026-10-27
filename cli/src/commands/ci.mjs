import { createServer } from 'node:net';
import { randomInt } from 'node:crypto';
import { spawn } from 'node:child_process';
import { readdir, mkdir, mkdtemp } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { tmpdir, homedir } from 'node:os';

async function artifactPort() {
  const start = randomInt(1000);
  for (let i = 0; i < 1000; i++) {
    const port = 21000 + (start + i) % 1000;
    const available = await new Promise(resolve => {
      const server = createServer();
      server.once('error', () => resolve(false));
      server.listen(port, '0.0.0.0', () => server.close(() => resolve(true)));
    });
    if (available) return String(port);
  }
  throw new Error('No free artifact server port in 21000–21999');
}

export async function run({ projectDir, manifest, env = {}, argv = [], json = false }) {
  const finish = (exitCode, extra = {}) => {
    if (json) console.log(JSON.stringify({ status: exitCode === 0 ? 'passed' : 'failed', exitCode, ...extra }));
    return exitCode;
  };
  try {
    const workflows = (await readdir(join(projectDir, '.github/workflows')).catch(e => {
      if (e.code === 'ENOENT') return [];
      throw e;
    })).filter(f => /\.ya?ml$/i.test(f)).sort();
    if (!workflows.length) {
      const error = `No GitHub Actions workflows found in ${join(projectDir, '.github/workflows')}. Add a .yml or .yaml workflow, or use tb test.`;
      if (!json) console.error(error);
      return finish(1, { error });
    }
    const resultsDir = env.TB_RESULTS_DIR ?? process.env.TB_RESULTS_DIR;
    const artifacts = resultsDir
      ? join(resolve(resultsDir), 'act-artifacts')
      : await mkdtemp(join(tmpdir(), 'tb-act-artifacts-'));
    await mkdir(artifacts, { recursive: true });
    const args = [...argv];
    if (args[0] === '--') args.shift();
    const port = await artifactPort();
    const code = await new Promise((resolveCode, reject) => {
      const child = spawn('act', [
        '--container-architecture', 'linux/amd64',
        '-P', 'ubuntu-latest=catthehacker/ubuntu:act-latest',
        '--artifact-server-path', artifacts, '--artifact-server-port', port,
        '--no-cache-server', '--rm', ...args,
      ], { cwd: projectDir, env: { ...process.env, ...env, PATH: `${homedir()}/.local/bin:${process.env.PATH ?? ''}` }, stdio: ['inherit', json ? 'pipe' : 'inherit', 'inherit'] });
      if (json) child.stdout.pipe(process.stderr);
      child.on('error', reject);
      child.on('close', code => resolveCode(code ?? 1));
    });
    return finish(code, { workflows });
  } catch (e) {
    const error = e.code === 'ENOENT' ? 'act is not installed. Install nektos/act into ~/.local/bin.' : e.message;
    if (!json) console.error(error);
    return finish(1, { error });
  }
}
