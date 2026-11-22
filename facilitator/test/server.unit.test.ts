// HTTP layer: routes, status codes and error bodies, against a service with stubbed methods.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { createServer } from '../src/server.ts';
import { TabError, type TabService } from '../src/service.ts';

const TAB = '00112233445566778899aabbccddeeff';
const calls: unknown[] = [];
const svc = {
  open: async (b: any) => { calls.push(['open', b]); if (b.agent === 'x') throw new TabError(403, 'owner_not_eligible', 'no', { reasons: ['credential_expired'] }); return { created: true, tab: { tabId: TAB }, voucherTemplate: {} }; },
  get: (id: string) => ({ tabId: id, big: 10n }),
  events: () => [],
  settlementInfo: async () => ({ required: false, reason: 'nothing_due' }),
  recordLatest: async () => ({ txHash: null, seq: 0 }),
  verify: async (r: any) => { calls.push(['verify', r]); return r.price === '1' ? { isValid: true, payer: 'a', applied: true } : { isValid: false, invalidReason: 'tab_exhausted', invalidMessage: 'settle' }; },
  settle: async (id: string, p: any) => { calls.push(['settle', id, p]); return { success: true, transaction: 'h', state: 'finalized' }; },
} as unknown as TabService;

const server = createServer(svc, { kinds: [{ scheme: 'batch-settlement' }] });
await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
const call = async (method: string, path: string, body?: unknown) => {
  const r = await fetch(base + path, { method, body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body) });
  return { status: r.status, body: await r.json() };
};

test('routes map to the service with the right status codes', async () => {
  assert.equal((await call('GET', '/supported')).body.kinds[0].scheme, 'batch-settlement');
  assert.equal((await call('POST', '/tabs', { agent: 'a' })).status, 201);
  const g = await call('GET', `/tabs/${TAB}`);
  assert.deepEqual([g.status, g.body.big], [200, '10'], 'bigint serialised as a string');
  assert.equal((await call('GET', `/tabs/${TAB}/settlement`)).status, 200);
  assert.equal((await call('POST', `/tabs/${TAB}/record`)).status, 200);
  assert.equal((await call('POST', '/settle', { tabId: TAB, paymentPayload: { x: 1 } })).status, 200);
});

test('POST /verify takes the x402 facilitator shape and answers 402 on refusal', async () => {
  const ok = await call('POST', '/verify', { paymentPayload: { payload: { v: 1 } }, paymentRequirements: { amount: '1', extra: { tabId: TAB } } });
  assert.equal(ok.status, 200);
  assert.deepEqual(calls.at(-1), ['verify', { tabId: TAB, price: '1', voucher: { v: 1 } }]);
  const no = await call('POST', '/verify', { paymentPayload: { payload: {} }, paymentRequirements: { amount: '2', extra: { tabId: TAB } } });
  assert.deepEqual([no.status, no.body.invalidReason], [402, 'tab_exhausted']);
});

test('errors carry a code, a message and details', async () => {
  const r = await call('POST', '/tabs', { agent: 'x' });
  assert.deepEqual([r.status, r.body.error, r.body.reasons], [403, 'owner_not_eligible', ['credential_expired']]);
  assert.equal((await call('POST', '/tabs', '{nope')).body.error, 'bad_json');
  assert.equal((await call('GET', '/tabs/NOTHEX')).status, 400);
  assert.equal((await call('GET', '/nope')).status, 404);
  assert.equal((await call('POST', '/settle', {})).status, 400);
});

test.after(() => server.close());
