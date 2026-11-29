// Runs the built functions in-process. /api/ledger reads CCDScan over HTTPS (live); the gRPC
// functions are checked for their refusals only, since a cloud session may have no gRPC.
import { test } from 'node:test';
import assert from 'node:assert/strict';

async function call(mod, query) {
  const h = (await import(`../api/${mod}.js`)).default;
  let status, headers, body = '';
  const res = { writeHead: (s, hd) => { status = s; headers = hd; return res; }, end: (b) => { body = b; } };
  await h({ url: `/api/${mod}?${query}` }, res);
  return { status, headers, body: JSON.parse(body) };
}
const reachable = await fetch('https://api-ccdscan.testnet.concordium.com/api/graphql', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"query":"{ __typename }"}', signal: AbortSignal.timeout(10000) }).then((r) => r.ok, () => false);

test('ledger 13057,0 rebuilt from its testnet events: 6 tabs, 3 delinquent, every event decoded', { skip: !reachable && 'CCDScan unreachable' }, async () => {
  const r = await call('ledger', 'ledger=13057,0');
  assert.equal(r.status, 200);
  assert.equal(r.body.version, '0.1.0');
  assert.equal(r.body.eventCount, 16, '15 updates + the init');
  assert.ok(r.body.events.every((e) => !e.error), 'every event decodes');
  const tabs = r.body.tabs;
  assert.equal(tabs.length, 6);
  assert.equal(tabs.filter((t) => t.delinquent).length, 3);
  const b = tabs.find((t) => t.delinquent?.tx?.startsWith('4ac96f39'));
  assert.deepEqual([b.delinquent.kind, b.delinquent.outstanding, b.seq], ['unreachable', '9832950', '3'], 'the 22 Nov tab B');
  assert.match(r.headers['cache-control'], /s-maxage/);
});

test('bad input is a 400, not a crash', async () => {
  assert.equal((await call('ledger', 'ledger=nope')).status, 400);
  assert.equal((await call('tab', 'ledger=13057,0&id=xyz')).status, 400);
  assert.equal((await call('agent', 'token=-1')).status, 400);
});

test('a contract that is not a tab-ledger is refused', { skip: !reachable && 'CCDScan unreachable' }, async () => {
  const r = await call('ledger', 'ledger=12802,0');
  assert.equal(r.status, 404);
  assert.equal(r.body.contractName, 'CIS-8004');
});
