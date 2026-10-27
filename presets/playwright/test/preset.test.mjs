import { test } from 'node:test';
import assert from 'node:assert/strict';
import { defineTestbedConfig, createMailpitClient } from '../index.mjs';
test('config merges nested values, extends projects, isolates visual specs and routes reporters', () => {
  const before = { ...process.env };
  try {
    process.env.TB_BASE_URL = 'http://127.0.0.1:21042';
    process.env.TB_RESULTS_DIR = '/tmp/testbed-results/e2e';
    process.env.TB_ALLURE_RESULTS_DIR = '/tmp/testbed-results/e2e/allure-results';
    process.env.TB_BROWSERS = 'firefox,webkit';
    const config = defineTestbedConfig({ use: { locale: 'en-GB' }, projects: [{ name: 'chromium', use: { timezoneId: 'Europe/London' } }, { name: 'custom', testMatch: '*.custom.mjs' }], webServer: { command: 'node server.mjs', port: 21042 } });
    assert.deepEqual(config.projects.map(project => project.name), ['chromium', 'firefox', 'webkit', 'visual', 'custom']);
    assert.equal(config.use.baseURL, process.env.TB_BASE_URL);
    assert.equal(config.use.trace, 'retain-on-failure');
    assert.equal(config.use.locale, 'en-GB');
    assert.equal(config.projects[0].use.timezoneId, 'Europe/London');
    assert.equal(config.projects[0].testIgnore, '**/*.visual.spec.*');
    assert.equal(config.projects[3].expect.toHaveScreenshot.animations, 'disabled');
    assert.equal(config.reporter.find(([name]) => name === 'junit')[1].outputFile, '/tmp/testbed-results/e2e/junit.xml');
    assert.equal(config.reporter.find(([name]) => name.includes('allure-playwright'))[1].resultsDir, process.env.TB_ALLURE_RESULTS_DIR);
    assert.equal(config.webServer.port, 21042);
    assert.deepEqual(defineTestbedConfig({ reporter: [['dot']] }).reporter, [['dot']]);
  } finally { process.env = before; }
});
test('Mailpit chooses newest exact recipient, retrieves detail, waits and times out', async () => {
  let calls = 0;
  const client = createMailpitClient('http://127.0.0.1:21001/', { fetch: async url => {
    calls++;
    if (url.includes('/message/')) { assert.match(url, /\/message\/new$/); return Response.json({ ID: 'new', Text: 'hello' }); }
    assert.match(url, /query=to%3A/);
    return Response.json({ messages: calls === 1 ? [] : [
      { ID: 'wrong', To: [{ Address: 'not-user@example.test' }], Created: '2026-10-28' },
      { ID: 'old', To: [{ Address: 'user@example.test' }], Created: '2026-10-26' },
      { ID: 'new', To: [{ Address: 'USER@example.test' }], Created: '2026-10-27' },
    ] });
  } });
  assert.equal((await client.waitForMessageTo('user@example.test', { timeout: 1000 })).Text, 'hello');
  const empty = createMailpitClient('http://127.0.0.1:21001', { fetch: async () => Response.json({ messages: [] }) });
  assert.equal(await empty.latestMessageTo('missing@example.test'), null);
  await assert.rejects(empty.waitForMessageTo('missing@example.test', { timeout: 20 }), /Timed out after 20ms/);
  assert.throws(() => createMailpitClient(), /requires TB_SERVICE_MAILPIT_URL/);
  const broken = createMailpitClient('http://127.0.0.1:21001', { fetch: async () => new Response('error', { status: 500 }) });
  await assert.rejects(broken.latestMessageTo('user@example.test'), /Mailpit HTTP 500/);
});
