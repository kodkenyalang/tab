// D-019: spikes/ holds evidence scripts. They may import product code; product code never imports
// them, and each must at least parse. Guarded here so the rule cannot drift.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const root = new URL('../../', import.meta.url).pathname;
function files(dir: string, ext: RegExp): string[] {
  const out: string[] = [];
  for (const e of fs.readdirSync(path.join(root, dir), { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory() && !['node_modules', '.vercel', 'target'].includes(e.name)) out.push(...files(p, ext));
    else if (e.isFile() && ext.test(e.name)) out.push(p);
  }
  return out;
}

test('no product code imports from spikes/', () => {
  const product = ['facilitator/src', 'packages/client/src', 'demo/seller/src', 'demo/agent/src', 'explorer/src'].flatMap((d) => files(d, /\.(ts|mjs|js)$/));
  assert.ok(product.length > 20);
  const imports = /^\s*(?:import|export)\b[^;]*?from\s*['"][^'"]*spikes\/|\bimport\(\s*['"][^'"]*spikes\//m;
  for (const f of product) assert.doesNotMatch(fs.readFileSync(path.join(root, f), 'utf8'), imports, f);
});

test('every spike parses', () => {
  const spikes = files('spikes', /\.mjs$/);
  assert.ok(spikes.length >= 10);
  for (const f of spikes) execFileSync(process.execPath, ['--check', path.join(root, f)]);
});
