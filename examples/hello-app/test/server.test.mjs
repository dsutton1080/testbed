import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, page } from '../server.mjs';
import { once } from 'node:events';

test('HTML has accessible form and escapes submitted names', () => {
  assert.match(page(), /<html lang="en">/);
  assert.match(page(), /<label for="name">Your name<\/label>/);
  assert.match(page('<script>'), /Hello, &lt;script&gt;!/);
  assert.doesNotMatch(page('<script>'), /<script>/);
});
test('health, greeting POST, invalid input and 404', async t => {
  const server = createServer();
  t.after(() => new Promise(resolve => server.close(resolve)));
  // Never ask the OS for an ephemeral port outside the homelab allocation range.
  let bound = false;
  for (let port = 21850; port <= 21999; port++) {
    server.listen(port, '127.0.0.1');
    try { await once(server, 'listening'); bound = true; break; } catch (error) { if (error.code !== 'EADDRINUSE') throw error; }
  }
  assert.ok(bound, 'a free testbed port is available');
  const root = `http://127.0.0.1:${server.address().port}`;
  assert.deepEqual(await (await fetch(`${root}/healthz`)).json(), { ok: true });
  const response = await fetch(`${root}/greet`, { method: 'POST', body: new URLSearchParams({ name: 'Sam <admin>' }) });
  assert.equal(response.status, 200);
  assert.match(await response.text(), /Hello, Sam &lt;admin&gt;!/);
  assert.equal((await fetch(`${root}/greet`, { method: 'POST', body: 'name=' })).status, 400);
  assert.equal((await fetch(`${root}/missing`)).status, 404);
});
