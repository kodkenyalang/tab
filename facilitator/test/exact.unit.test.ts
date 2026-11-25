import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { sponsoredTxHash, writeAheadSubmit } from '../src/exact.ts';

// A sponsored V1 transfer that finalized on testnet (genchi D-024, 21 Nov 2026).
const fx = JSON.parse(fs.readFileSync(new URL('./fixtures.sponsored-tx.testnet.json', import.meta.url), 'utf8'));

test('sponsoredTxHash: V1 hash is the one the chain reported, not the SDK hash', () => {
  const h = sponsoredTxHash(fx.signedTransaction);
  assert.equal(h, fx.chainHash);
  assert.notEqual(h, fx.sdkHash);
});

test('writeAheadSubmit: stores the hash before sending, and sends nothing if storing fails', async () => {
  const order: string[] = [];
  const submit = async () => { order.push('send'); return fx.chainHash; };
  const ok = writeAheadSubmit(submit, () => (h) => order.push(`store ${h}`));
  assert.equal(await ok(fx.signedTransaction), fx.chainHash);
  assert.deepEqual(order, [`store ${fx.chainHash}`, 'send']);

  order.length = 0;
  const failing = writeAheadSubmit(submit, () => () => { throw new Error('disk full'); });
  await assert.rejects(failing(fx.signedTransaction), /disk full/);
  assert.deepEqual(order, []);
});

test('writeAheadSubmit: a different hash from the node is stored, not thrown away', async () => {
  const stored: string[] = [];
  const warnings: string[] = [];
  const other = 'ff'.repeat(32);
  const f = writeAheadSubmit(async () => other, () => (h, exp) => stored.push(`${h}@${exp}`), { warn: (m) => warnings.push(m) });
  assert.equal(await f(fx.signedTransaction), other);
  const exp = fx.signedTransaction.header.expiry;
  assert.deepEqual(stored, [`${fx.chainHash}@${exp}`, `${other}@${exp}`]);
  assert.equal(warnings.length, 1);
});

test('writeAheadSubmit: hands the hook the transaction nonce as well (D-030)', async () => {
  const seen: unknown[] = [];
  const w = writeAheadSubmit(async () => fx.chainHash, () => (h, e, n) => seen.push([h, e, n]));
  await w(fx.signedTransaction);
  assert.deepEqual(seen, [[fx.chainHash, fx.signedTransaction.header.expiry, fx.signedTransaction.header.nonce]]);
});
