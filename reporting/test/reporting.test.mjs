import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, readdir, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { buildRunSummary, buildDashboard } from '../src/index.mjs';
async function temporary(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'testbed-report-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}
async function suite(run, name, status = 'passed') {
  const root = path.join(run, name);
  await mkdir(root, { recursive: true });
  const value = { suite: name, status, exitCode: status === 'passed' ? 0 : 1, durationMs: 1200, startedAt: '2026-10-27T12:00:00Z', finishedAt: '2026-10-27T12:00:01Z' };
  await writeFile(path.join(root, 'result.json'), JSON.stringify(value));
  return root;
}
test('aggregates statuses, metadata, report links, escaped failure tail', async t => {
  const root = await temporary(t);
  const run = path.join(root, 'runs', 'hello', '20261027-120000-abcd');
  const unit = await suite(run, 'unit');
  const failed = await suite(run, 'e2e', 'failed');
  await writeFile(path.join(run, 'run.json'), JSON.stringify({ runId: '20261027-120000-abcd', slug: 'hello', name: '<Hello>', branch: 'feature', commit: 'abc', finishedAt: '2026-10-27T12:00:05Z' }));
  await writeFile(path.join(failed, 'stdout.log'), Array.from({ length: 100 }, (_, i) => `line-${i} <script>alert("x")</script>`).join('\n'));
  await mkdir(path.join(unit, 'playwright-report'));
  await writeFile(path.join(unit, 'playwright-report', 'index.html'), 'report');
  await mkdir(path.join(run, 'allure-report', 'awesome'), { recursive: true });
  await writeFile(path.join(run, 'allure-report', 'awesome', 'index.html'), 'allure');
  const value = await buildRunSummary(run);
  assert.equal(value.status, 'failed');
  assert.equal(value.branch, 'feature');
  assert.equal(value.suites.length, 2);
  assert.deepEqual(JSON.parse(await readFile(path.join(run, 'run.json'))), value);
  const html = await readFile(path.join(run, 'summary.html'), 'utf8');
  assert.match(html, /&lt;Hello&gt;/);
  assert.match(html, /&lt;script&gt;alert\(&quot;x&quot;\)&lt;\/script&gt;/);
  assert.doesNotMatch(html, /line-39\s/);
  assert.match(html, /line-40 /);
  assert.match(html, /unit\/playwright-report\/index.html/);
  assert.match(html, /allure-report\/awesome\/index.html/);
  assert.match(html, /1.20s/);
  assert.match(html, /var\(--foreground,/);
  const dashboard = (await buildDashboard(root)).file;
  assert.match(await readFile(dashboard, 'utf8'), /runs\/hello\/20261027-120000-abcd\/summary.html/);
});
test('error outranks failed; no suites cannot pass; malformed input fails', async t => {
  const root = await temporary(t);
  const run = path.join(root, 'runs', 'hello', '20261027-120000-abcd');
  assert.equal((await buildRunSummary(run)).status, 'failed');
  await suite(run, 'unit', 'error');
  await suite(run, 'e2e', 'failed');
  assert.equal((await buildRunSummary(run)).status, 'error');
  await writeFile(path.join(run, 'unit', 'result.json'), '{');
  await assert.rejects(buildRunSummary(run), SyntaxError);
});
test('retains latest 20 contract run IDs per slug, preserving unrelated directories', async t => {
  const root = await temporary(t);
  for (const slug of ['one', 'two']) {
    for (let i = 0; i < 22; i++) {
      const run = path.join(root, 'runs', slug, `20261027-1200${String(i).padStart(2, '0')}-abcd`);
      await suite(run, 'unit');
      await buildRunSummary(run);
    }
    await mkdir(path.join(root, 'runs', slug, 'notes'));
  }
  await buildDashboard(root);
  for (const slug of ['one', 'two']) {
    const names = await readdir(path.join(root, 'runs', slug));
    assert.equal(names.length, 21);
    assert.ok(names.includes('notes'));
    assert.ok(!names.includes('20261027-120000-abcd'));
    assert.ok(names.includes('20261027-120021-abcd'));
  }
});
test('Allure failure is visible and does not block summary', async t => {
  const root = await temporary(t);
  const run = path.join(root, 'runs', 'hello', '20261027-120000-abcd');
  const unit = await suite(run, 'unit');
  await mkdir(path.join(unit, 'allure-results'));
  await writeFile(path.join(unit, 'allure-results', 'broken-result.json'), '{');
  // Supply a bad CLI option through an invalid config, forcing an actual CLI failure.
  await writeFile(path.join(run, 'allurerc.mjs'), 'throw new Error("synthetic Allure failure");');
  assert.equal((await buildRunSummary(run)).status, 'passed');
  assert.match(await readFile(path.join(run, 'summary.html'), 'utf8'), /Allure report generation failed/);
});

test('retention refuses symlinked runs root, slug, and run without deleting external data', async t => {
  const { symlink } = await import('node:fs/promises');
  for (const level of ['runs', 'slug', 'run']) {
    const root = await temporary(t);
    const external = path.join(root, 'external');
    const reports = path.join(root, 'reports');
    const externalSlug = path.join(external, 'hello');
    for (let i = 0; i < 21; i++) {
      const run = path.join(externalSlug, `20261027-1200${String(i).padStart(2, '0')}-abcd`);
      await mkdir(run, { recursive: true });
      await writeFile(path.join(run, 'run.json'), JSON.stringify({ startedAt: new Date(i * 1000).toISOString(), finishedAt: new Date().toISOString() }));
    }
    await mkdir(reports);
    if (level === 'runs') await symlink(external, path.join(reports, 'runs'));
    else {
      await mkdir(path.join(reports, 'runs'));
      if (level === 'slug') await symlink(externalSlug, path.join(reports, 'runs', 'hello'));
      else {
        await mkdir(path.join(reports, 'runs', 'hello'));
        await symlink(path.join(externalSlug, '20261027-120000-abcd'), path.join(reports, 'runs', 'hello', '20261027-120000-abcd'));
      }
    }
    if (level === 'runs') await assert.rejects(buildDashboard(reports), /symlinked/);
    else {
      const { warnings } = await buildDashboard(reports);
      assert.equal(warnings.length, 1);
      assert.match(warnings[0], /symlinked/);
      assert.ok(await readFile(path.join(reports, 'index.html'), 'utf8'));
    }
    await assert.rejects(buildRunSummary(path.join(reports, 'runs', 'hello', '20261027-120000-abcd')), /symlinked/);
    assert.equal((await readdir(externalSlug)).length, 21);
    assert.ok(JSON.parse(await readFile(path.join(externalSlug, '20261027-120000-abcd', 'run.json'))).finishedAt);
  }
});

test('overlapping runs preserve incomplete and protected runs; retention uses startedAt, not IDs or mtime', async t => {
  const { utimes } = await import('node:fs/promises');
  const root = await temporary(t);
  const slugDir = path.join(root, 'runs', 'overlap');
  const runPath = i => path.join(slugDir, `20261027-1200${String(i).padStart(2, '0')}-abcd`);
  for (let i = 0; i < 23; i++) {
    await mkdir(runPath(i), { recursive: true });
    await writeFile(path.join(runPath(i), 'run.json'), JSON.stringify({ runId: path.basename(runPath(i)), startedAt: new Date((23 - i) * 1000).toISOString(), finishedAt: new Date().toISOString() }));
    await utimes(runPath(i), new Date(i * 1000), new Date(i * 1000));
  }
  for (let i = 23; i < 50; i++) {
    await mkdir(runPath(i), { recursive: true });
    await writeFile(path.join(runPath(i), 'stdout.log'), 'still running');
  }
  await writeFile(path.join(runPath(23), 'run.json'), JSON.stringify({ startedAt: new Date().toISOString() }));
  await buildDashboard(root, { protect: [runPath(22)] });
  const remaining = await readdir(slugDir);
  assert.equal(remaining.length, 48);
  for (const i of [0, 19, 22, 23, 49]) assert.ok(remaining.includes(path.basename(runPath(i))));
  for (const i of [20, 21]) assert.ok(!remaining.includes(path.basename(runPath(i))));
  await suite(runPath(23), 'unit');
  const running = await buildRunSummary(runPath(23), { protect: [runPath(23)] });
  assert.equal(running.finishedAt, null);
  assert.equal(running.status, 'running');
  await buildDashboard(root);
  assert.ok((await readdir(slugDir)).includes(path.basename(runPath(23))));
  const finished = JSON.parse(await readFile(path.join(runPath(23), 'run.json'), 'utf8'));
  await writeFile(path.join(runPath(23), 'run.json'), JSON.stringify({ ...finished, finishedAt: new Date().toISOString() }));
  assert.ok((await buildRunSummary(runPath(23))).finishedAt);
});

test('a run.json with finishedAt:null stays running, unprunable, and shown as running', async t => {
  const root = await temporary(t);
  const slugDir = path.join(root, 'runs', 'live');
  const id = i => `20261027-1200${String(i).padStart(2, '0')}-abcd`;
  for (let i = 0; i < 25; i++) {
    await mkdir(path.join(slugDir, id(i)), { recursive: true });
    await writeFile(path.join(slugDir, id(i), 'run.json'), JSON.stringify({ runId: id(i), startedAt: new Date(i * 1000).toISOString(), finishedAt: i === 0 ? null : new Date().toISOString(), status: i === 0 ? 'running' : 'passed', suites: [] }));
  }
  await suite(path.join(slugDir, id(0)), 'unit');
  const run = await buildRunSummary(path.join(slugDir, id(0)));
  assert.equal(run.finishedAt, null);
  assert.equal(run.status, 'running');
  assert.match(await readFile(path.join(slugDir, id(0), 'summary.html'), 'utf8'), /class="status running"/);
  await buildDashboard(root);
  const left = await readdir(slugDir);
  assert.ok(left.includes(id(0)));
  assert.equal(left.length, 21);
  assert.match(await readFile(path.join(root, 'index.html'), 'utf8'), /class="status running"/);
  // No run.json at all: infer.
  const bare = path.join(slugDir, '20261027-130000-abcd');
  await suite(bare, 'unit');
  assert.ok((await buildRunSummary(bare)).finishedAt);
});

test('prune goes through .trash-*; leftovers are cleaned and never listed', async t => {
  const root = await temporary(t);
  const slugDir = path.join(root, 'runs', 'prune');
  for (let i = 0; i < 22; i++) {
    const dir = path.join(slugDir, `20261027-1200${String(i).padStart(2, '0')}-abcd`);
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, 'run.json'), JSON.stringify({ startedAt: new Date(i * 1000).toISOString(), finishedAt: new Date().toISOString(), status: 'passed' }));
  }
  await mkdir(path.join(root, '.trash-leftover', 'x'), { recursive: true });
  await writeFile(path.join(root, '.trash-leftover', 'x', 'f'), 'x');
  await buildDashboard(root);
  assert.deepEqual((await readdir(root)).filter(name => name.startsWith('.trash-')), []);
  assert.equal((await readdir(slugDir)).length, 20);
  assert.doesNotMatch(await readFile(path.join(root, 'index.html'), 'utf8'), /trash/);
});

test('stray symlinks under runs/ are skipped with warnings, not fatal', async t => {
  const { symlink } = await import('node:fs/promises');
  const root = await temporary(t);
  const slugDir = path.join(root, 'runs', 'ok');
  await mkdir(path.join(slugDir, '20261027-120000-abcd'), { recursive: true });
  await writeFile(path.join(slugDir, '20261027-120000-abcd', 'run.json'), JSON.stringify({ runId: '20261027-120000-abcd', startedAt: '2026-10-27T12:00:00Z', finishedAt: '2026-10-27T12:00:01Z', status: 'passed' }));
  await mkdir(path.join(root, 'elsewhere'));
  await symlink(path.join(root, 'elsewhere'), path.join(root, 'runs', 'stray'));
  await symlink(path.join(root, 'elsewhere'), path.join(slugDir, '20261027-110000-abcd'));
  const { warnings } = await buildDashboard(root);
  assert.equal(warnings.length, 2);
  assert.match(await readFile(path.join(root, 'index.html'), 'utf8'), /20261027-120000-abcd/);
});

test('summary lists absolute artifact paths and writes an embed variant', async t => {
  const root = await temporary(t);
  const run = path.join(root, 'runs', 'hello', '20261027-120000-abcd');
  const failed = await suite(run, 'e2e', 'failed');
  await writeFile(path.join(failed, 'stdout.log'), 'boom');
  await mkdir(path.join(failed, 'playwright-report'));
  await writeFile(path.join(failed, 'playwright-report', 'index.html'), 'r');
  await buildRunSummary(run);
  const html = await readFile(path.join(run, 'summary.html'), 'utf8');
  const embed = await readFile(path.join(run, 'summary.embed.html'), 'utf8');
  for (const doc of [html, embed]) {
    assert.match(doc, /<h2>Artifacts<\/h2>/);
    assert.ok(doc.includes(`<code>${run}</code>`) || doc.includes(`<code>${(await import('node:fs/promises').then(m => m.realpath(run)))}</code>`));
    assert.match(doc, /<code>[^<]*e2e\/stdout\.log<\/code>/);
    assert.match(doc, /<code>[^<]*e2e\/playwright-report\/index\.html<\/code>/);
    assert.match(doc, /href="e2e\/stdout.log"/);
  }
  assert.doesNotMatch(html, /main\{max-width:none/);
  assert.match(embed, /background:transparent/);
  assert.match(embed, /main\{max-width:none;width:100%;padding:8px 0\}/);
});
