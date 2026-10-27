import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const repo = fileURLToPath(new URL('../../', import.meta.url));
function invoke(command, fixture, argv) {
  const code = `import {run} from './cli/src/commands/${command}.mjs'; process.exitCode = await run(${JSON.stringify({ projectDir: `${repo}dagger/test-fixtures/${fixture}`, env: {}, argv, json: true })});`;
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', code], {cwd: repo, encoding: 'utf8'});
  assert.equal(result.error, undefined);
  const lines = result.stdout.trim().split('\n');
  assert.equal(lines.length, 1, result.stdout);
  return {code: result.status, value: JSON.parse(lines[0])};
}
test('ci --list emits one JSON object and lists real workflow', () => {
  const result = invoke('ci', 'node', ['--', '--list']);
  assert.equal(result.code, 0);
  assert.deepEqual(result.value, {status:'passed', exitCode:0, workflows:['test.yml']});
});
test('ci missing workflows fails with actionable JSON error', () => {
  const result = invoke('ci', 'python', []);
  assert.equal(result.code, 1);
  assert.match(result.value.error, /No GitHub Actions workflows/);
});
test('dagger missing function fails with JSON usage', () => {
  const result = invoke('dagger', 'node', []);
  assert.equal(result.code, 1);
  assert.match(result.value.error, /Usage: tb dagger/);
});
test('dagger wrapper passes source and suite to real Dagger, keeping stdout JSON', {timeout:120000}, () => {
  const result = invoke('dagger', 'node', ['test', '--suite=unit']);
  assert.equal(result.code, 0);
  assert.deepEqual(result.value, {status:'passed', exitCode:0});
});
