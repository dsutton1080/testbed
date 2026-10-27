#!/usr/bin/env node
import path from 'node:path';
import { buildRunSummary, buildDashboard } from './index.mjs';
const [command, dir, ...extra] = process.argv.slice(2);
if (!['run', 'dashboard'].includes(command) || !dir || extra.length) {
  console.error('Usage: node reporting/src/cli.mjs run <runDir> | dashboard <reportsDir>');
  process.exitCode = 2;
} else {
  try {
    if (command === 'run') { await buildRunSummary(dir); console.log(path.resolve(dir, 'summary.html')); }
    else { const { file, warnings } = await buildDashboard(dir); for (const warning of warnings) console.error(`Warning: ${warning}`); console.log(file); }
  } catch (error) { console.error(error.message); process.exitCode = 1; }
}
