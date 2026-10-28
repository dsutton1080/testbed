#!/usr/bin/env node
import { readFile, mkdtemp, rm, realpath } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildVendor, FILES, VENDOR_REL } from './vendor.mjs';
if (process.argv.length !== 3) { console.error('Usage: check-drift.sh <projectDir>'); process.exit(2); }
const presetDir = fileURLToPath(new URL('.', import.meta.url));
const vendored = path.join(await realpath(path.resolve(process.argv[2])), VENDOR_REL);
const tmp = await mkdtemp(path.join(os.tmpdir(), 'tb-drift-'));
try {
  const fresh = path.join(tmp, 'v');
  await buildVendor(presetDir, fresh);
  const read = async file => readFile(file, 'utf8').catch(() => null);
  if (await read(path.join(vendored, '.testbed-source')) === null) { console.log(`MISSING: ${vendored} (run install.sh)`); process.exitCode = 2; }
  else {
    const diff = [];
    for (const file of FILES) if (await read(path.join(fresh, file)) !== await read(path.join(vendored, file))) diff.push(file);
    const src = (await read(path.join(vendored, '.testbed-source')) ?? '').match(/testbed-commit: (\S+)/)?.[1];
    if (diff.length) { console.log(`DRIFT: vendored copy differs from the current preset in: ${diff.join(', ')} (vendored from ${src}). Re-run install.sh.`); process.exitCode = 1; }
    else console.log(`OK: vendored copy matches the current preset (vendored from ${src}).`);
  }
} finally { await rm(tmp, { recursive: true, force: true }); }
