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

test('ledger 13275,0 (0.2.0, 7 Dec): defaults recorded under registry tokens and paid late', { skip: !reachable && 'CCDScan unreachable' }, async () => {
  const r = await call('ledger', 'ledger=13275,0');
  assert.equal(r.status, 200);
  assert.equal(r.body.version, '0.2.0');
  assert.equal(r.body.moduleRef, 'd70ddca7c39474baabd3d6467afe2376dc152281cc85f6d83d17249fb8cafeb7');
  assert.ok(r.body.events.every((e) => !e.error), 'every event decodes');
  const late = r.body.tabs.filter((t) => t.delinquent);
  assert.deepEqual(late.map((t) => [t.agentToken, t.delinquent.kind, t.settled]).sort(), [['1937', 'unreachable', '15000000'], ['1939', 'unreachable', '15000000']]);
  const t1939 = late.find((t) => t.agentToken === '1939');
  assert.equal(t1939.owner, '3GNZXfYaNuai7YBJjCgWoqjwFyL2W1tXGax7myHsmXiD8dJAX4', 'the owner is a separate account (D-017)');
  assert.equal(t1939.agent, '4kFxtiapMrCstpnyNPKUgJ8GeAq9c3aazLMbVcLCqNVGaoVkJD');
});

// The live demo signs on testnet, so tests only check its guards; it never runs here.
async function demo(method, env = {}) {
  const saved = {};
  for (const [k, v] of Object.entries(env)) { saved[k] = process.env[k]; process.env[k] = v; }
  try {
    const h = (await import('../api/demo.js')).default;
    let status, body = '';
    const res = { setHeader() {}, writeHead: (s) => { status = s; return res; }, end: (b) => { body = b; } };
    await h({ method, url: '/api/demo', headers: {} }, res);
    return { status, body: JSON.parse(body) };
  } finally { for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k]; else process.env[k] = v; }
}

test('demo: GET describes it and says whether it is configured; other methods are refused', async () => {
  const g = await demo('GET');
  assert.equal(g.status, 200);
  assert.equal(g.body.configured, false);
  assert.match(g.body.what, /one sponsored settlement/);
  assert.equal((await demo('PUT')).status, 405);
});

test('demo: without its testnet keys a POST fails closed before touching the chain', async () => {
  const r = await demo('POST');
  assert.equal(r.status, 502);
  assert.equal(r.body.error, 'demo_failed');
  assert.match(r.body.message, /TAB_DEMO_LEDGER is not set/);
});

test('demo: a second POST within a minute is told to wait, before any key is read', async () => {
  const r = await demo('POST', { TAB_DEMO_LEDGER: '13275,0', TAB_DEMO_TOKEN: '1939', TAB_DEMO_OPERATOR: '{"address":"x","signKey":"nothex"}', TAB_DEMO_SPONSOR: '{}', TAB_DEMO_AGENT: '{}', TAB_DEMO_SELLER: 'x' });
  assert.equal(r.status, 429, 'the previous POST started the cooldown');
  assert.equal(r.body.error, 'cooldown');
});
