import test from 'node:test';
import assert from 'node:assert/strict';
test('container has expected testbed environment', () => {
  assert.equal(process.version.split('.')[0], 'v22');
  assert.equal(process.env.TB_SUITE, 'unit');
  assert.equal(2 + 2, 4);
});
