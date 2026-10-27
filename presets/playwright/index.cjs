const path = require('node:path');
const { realpathSync, readFileSync } = require('node:fs');
// Duplicate-Playwright detection. Deliberately independent of process.cwd(): Playwright may be run
// from the repo root with -c, from a subdirectory, or from a workspace member with a hoisted install.
const within = (parent, child) => { const rel = path.relative(parent, child); return !!rel && !rel.startsWith('..') && !path.isAbsolute(rel); };
// Nearest enclosing package directory (optionally the first whose name matches).
function packageRoot(file, name) {
  for (let dir = path.dirname(file); ; dir = path.dirname(dir)) {
    try {
      const pkg = JSON.parse(readFileSync(path.join(dir, 'package.json'), 'utf8'));
      if (!name || pkg.name === name) return dir;
    } catch {}
    if (path.dirname(dir) === dir) return null;
  }
}
function duplicatePlaywright() {
  const presetPlaywright = realpathSync(require.resolve('@playwright/test'));
  // The CLI that is actually running (the main process; workers run playwright's process.js and are skipped).
  let running = null;
  try {
    const owner = process.argv[1] && packageRoot(realpathSync(process.argv[1]), null);
    if (owner && JSON.parse(readFileSync(path.join(owner, 'package.json'), 'utf8')).name === '@playwright/test') running = owner;
  } catch {}
  // Developing this package itself (a script of the preset, not its dependencies, is the entry point).
  try {
    const own = realpathSync(__dirname);
    const entry = process.argv[1] && realpathSync(process.argv[1]);
    if (entry && within(own, entry) && !within(path.join(own, 'node_modules'), entry)) return false;
  } catch {}
  if (running) return running !== packageRoot(presetPlaywright, '@playwright/test');
  // Otherwise: the preset resolved a private copy inside its own directory.
  return within(realpathSync(__dirname), presetPlaywright);
}
if (duplicatePlaywright()) {
  throw new Error('@testbed/playwright resolved a separate Playwright instance. Install @playwright/test in your project, then run /home/dsutton/testbed/presets/playwright/install.sh <projectDir>. This sets install-links=true in .npmrc and reinstalls the preset as a copy so the consumer peer is shared.');
}
const { test: base, expect, devices } = require('@playwright/test');
const AxeModule = require('@axe-core/playwright');
const AxeBuilder = AxeModule.default || AxeModule;

// Arrays replace, except projects, which extend/merge preset projects by name.
const plain = value => value !== null && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype;
function merge(left, right) {
  if (!plain(left) || !plain(right)) return right;
  const result = { ...left };
  for (const [key, value] of Object.entries(right)) {
    if (['__proto__', 'constructor', 'prototype'].includes(key)) continue;
    result[key] = plain(value) && plain(left[key]) ? merge(left[key], value) : value;
  }
  return result;
}
function defineTestbedConfig(overrides = {}) {
  const results = process.env.TB_RESULTS_DIR || 'test-results';
  const browsers = new Set(['chromium', ...(process.env.TB_BROWSERS || '').split(/[\s,]+/).filter(Boolean)]);
  for (const browser of browsers) {
    if (!['chromium', 'firefox', 'webkit'].includes(browser)) throw new Error(`Unsupported TB_BROWSERS value: ${browser}`);
  }
  const visualMatch = '**/*.visual.spec.*';
  const config = {
    outputDir: path.join(results, 'artifacts'),
    use: { baseURL: process.env.TB_BASE_URL || 'http://127.0.0.1:3000', trace: 'retain-on-failure', screenshot: 'only-on-failure', video: 'retain-on-failure' },
    reporter: [
      ['list'], ['html', { outputFolder: path.join(results, 'playwright-report'), open: 'never' }],
      ['junit', { outputFile: path.join(results, 'junit.xml') }],
      ...(process.env.TB_ALLURE_RESULTS_DIR ? [[require.resolve('allure-playwright'), { resultsDir: process.env.TB_ALLURE_RESULTS_DIR }]] : []),
    ],
    projects: [
      ...[...browsers].map(name => ({ name, testIgnore: visualMatch, use: { ...devices[{ chromium: 'Desktop Chrome', firefox: 'Desktop Firefox', webkit: 'Desktop Safari' }[name]], ...overrides.use } })),
      { name: 'visual', testMatch: visualMatch, use: { ...devices['Desktop Chrome'], viewport: { width: 1280, height: 720 }, colorScheme: 'light', reducedMotion: 'reduce' }, expect: { toHaveScreenshot: { animations: 'disabled', maxDiffPixelRatio: 0.01 } } },
    ],
  };
  const { projects, ...rest } = overrides;
  const result = merge(config, rest);
  if (projects) {
    result.projects = [...config.projects];
    for (const project of projects) {
      const index = result.projects.findIndex(item => item.name === project.name);
      if (index < 0) result.projects.push(project);
      else result.projects[index] = merge(result.projects[index], project);
    }
  }
  return result;
}

/** A lightweight Mailpit client. Requests have deadlines, including while polling. */
function createMailpitClient(url, { fetch: fetcher = globalThis.fetch } = {}) {
  if (!url) throw new Error('mailpit fixture requires TB_SERVICE_MAILPIT_URL');
  const root = url.replace(/\/$/, '');
  async function get(route, timeout) {
    const response = await fetcher(`${root}${route}`, { signal: AbortSignal.timeout(Math.max(1, timeout)) });
    if (!response.ok) throw new Error(`Mailpit HTTP ${response.status} for ${route}`);
    return response.json();
  }
  async function latest(address, timeout = 10_000) {
    const started = Date.now();
    // Search is only a prefilter: exact recipient comparison prevents substring matches.
    const data = await get(`/api/v1/search?query=${encodeURIComponent(`to:${JSON.stringify(address)}`)}&limit=100`, timeout);
    const messages = (data.messages || []).filter(message => (message.To || []).some(to => to.Address?.toLowerCase() === address.toLowerCase()));
    messages.sort((a, b) => Date.parse(b.Created) - Date.parse(a.Created));
    if (!messages.length) return null;
    return get(`/api/v1/message/${encodeURIComponent(messages[0].ID)}`, Math.max(1, timeout - (Date.now() - started)));
  }
  return {
    latestMessageTo: address => latest(address),
    async waitForMessageTo(address, { timeout = 30_000 } = {}) {
      if (!Number.isFinite(timeout) || timeout <= 0) throw new Error('Mailpit timeout must be a positive number');
      const deadline = Date.now() + timeout;
      while (Date.now() < deadline) {
        try {
          const message = await latest(address, deadline - Date.now());
          if (message) return message;
        } catch (error) {
          if (Date.now() < deadline) throw error;
        }
        const remaining = deadline - Date.now();
        if (remaining > 0) await new Promise(resolve => setTimeout(resolve, Math.min(250, remaining)));
      }
      throw new Error(`Timed out after ${timeout}ms waiting for Mailpit message to ${address}`);
    },
  };
}

const test = base.extend({
  axe: async ({}, use, testInfo) => {
    await use({
      async check(page, { disableRules = [] } = {}) {
        let builder = new AxeBuilder({ page });
        if (disableRules.length) builder = builder.disableRules(disableRules);
        const report = await builder.analyze();
        await testInfo.attach('axe-report', { body: JSON.stringify(report, null, 2), contentType: 'application/json' });
        expect(report.violations.filter(item => ['serious', 'critical'].includes(item.impact)), 'Serious/critical accessibility violations (see axe-report attachment)').toEqual([]);
        return report;
      },
    });
  },
  mailpit: async ({}, use) => { await use(createMailpitClient(process.env.TB_SERVICE_MAILPIT_URL)); },
});
module.exports = { defineTestbedConfig, createMailpitClient, test, expect };
