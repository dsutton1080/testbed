import { createHash } from 'node:crypto';
import { command } from './util.mjs';
export function makeSlug(name, branch, projectDir, envs = []) {
  const normalized = branch.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
  const full = ['main', 'master'].includes(branch) ? name : `${name}--${normalized || 'detached'}`;
  const hash = createHash('sha1').update(projectDir).digest('hex').slice(0, 6);
  const collision = envs.some(e => e.slug === full && e.projectDir !== projectDir);
  return full.length > 40 || collision ? `${full.slice(0, 33).replace(/-+$/, '')}-${hash}` : full;
}
export async function gitInfo(projectDir) {
  const get = args => command('git', ['-C', projectDir, ...args], { allowFailure: true }).then(r => r.stdout.trim());
  let branch = await get(['rev-parse', '--abbrev-ref', 'HEAD']);
  const commit = await get(['rev-parse', 'HEAD']);
  if (branch === 'HEAD') branch = await get(['rev-parse', '--short', 'HEAD']);
  return { branch: branch || 'main', commit: commit || null };
}
