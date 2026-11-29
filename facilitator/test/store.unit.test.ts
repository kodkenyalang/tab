import { test } from 'node:test';
import assert from 'node:assert/strict';
import { TabStore, type TabRecord } from '../src/store.ts';
import { startDunning } from '../src/dunning.ts';

const rec = (tabId: string, status: TabRecord['status'] = 'open'): TabRecord => ({
  tabId, status, network: 'ccd:x', ledger: '1,0', agent: 'a', owner: 'a', payTo: 'b', asset: 'CCD', limit: '10', dueAt: 1, graceSeconds: 1,
  minVoucherExpiry: 3, openTx: null, latest: null, settled: '0', settlement: null, dunning: startDunning(1000), ledgerWrites: [], createdAt: 0, updatedAt: 0,
});

test('insert refuses a second tab with the same id or open key', () => {
  const s = new TabStore(':memory:');
  assert.equal(s.insert(rec('t1'), 'k1', { at: 0, type: 'opening', data: null }), true);
  assert.equal(s.insert(rec('t1'), null, { at: 0, type: 'opening', data: null }), false);
  assert.equal(s.insert(rec('t2'), 'k1', { at: 0, type: 'opening', data: null }), false);
  assert.equal(s.byOpenKey('k1')?.tabId, 't1');
});

test('save replaces the record and appends one event, atomically', () => {
  const s = new TabStore(':memory:');
  s.insert(rec('t1'), null, { at: 0, type: 'opening', data: null });
  s.save({ ...rec('t1', 'settling'), settled: '5' }, { at: 1, type: 'x', data: { n: 5n } });
  assert.equal(s.get('t1')?.settled, '5');
  assert.deepEqual(s.events('t1').map((e) => [e.type, e.data]), [['opening', null], ['x', { n: '5' }]]);
  assert.throws(() => s.save(rec('nope'), { at: 1, type: 'x', data: null }), /no tab/);
  assert.equal(s.events('nope').length, 0, 'a failed save leaves no event behind');
});

test('withStatus lists tabs in the given states', () => {
  const s = new TabStore(':memory:');
  for (const [id, st] of [['a', 'open'], ['b', 'settled'], ['c', 'settling']] as const) s.insert(rec(id, st), null, { at: 0, type: 'opening', data: null });
  assert.deepEqual(s.withStatus('open', 'settling').map((r) => r.tabId), ['a', 'c']);
});

test('rateTake: a rolling window per key, kept in the database (D-034)', () => {
  const s = new TabStore(':memory:');
  assert.deepEqual([s.rateTake('a', 0, 2, 3600_000), s.rateTake('a', 1, 2, 3600_000)], [0, 0]);
  assert.ok(s.rateTake('a', 2, 2, 3600_000) > 0);
  assert.equal(s.rateTake('b', 2, 2, 3600_000), 0, 'other keys unaffected');
  assert.equal(s.rateTake('a', 3600_001, 2, 3600_000), 0, 'the window rolls');
});
