import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { HttpNotifier, checkNotifyUrl } from '../src/notify.ts';

test('checkNotifyUrl: https anywhere, http only on loopback, no credentials', () => {
  assert.equal(checkNotifyUrl('https://agent.example/hook'), 'https://agent.example/hook');
  assert.equal(checkNotifyUrl('http://127.0.0.1:8080/h'), 'http://127.0.0.1:8080/h');
  for (const bad of ['http://agent.example/', 'https://a:b@x.example/', 'file:///etc/passwd', 'nope', 'https://x.example/' + 'a'.repeat(600)]) assert.throws(() => checkNotifyUrl(bad), bad);
});

test('HttpNotifier: POSTs the event as JSON, reports the status, never throws', async () => {
  const got: any[] = [];
  const srv = http.createServer(async (req, res) => {
    let b = ''; for await (const c of req) b += c;
    got.push({ method: req.method, type: req.headers['content-type'], body: JSON.parse(b) });
    res.writeHead(req.url === '/fail' ? 500 : 204).end();
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
  const ev = { type: 'tab_due' as const, tabId: 'ab'.repeat(16), attempt: 1, outstanding: '5', asset: 'CCD', dueAt: 1, graceEndsAt: 2, settlementPath: '/tabs/x/settlement' };
  const n = new HttpNotifier(2000);
  assert.deepEqual(await n.notify(`${base}/ok`, ev), { delivered: true, status: 204 });
  assert.deepEqual(await n.notify(`${base}/fail`, ev), { delivered: false, status: 500 });
  srv.close();
  const down = await n.notify(`${base}/ok`, ev);
  assert.equal(down.delivered, false);
  assert.ok(down.error);
  assert.deepEqual(got[0], { method: 'POST', type: 'application/json', body: ev });
});
