import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { HttpNotifier, checkNotifyUrl, isInternalAddress } from '../src/notify.ts';

const ev = { type: 'tab_due' as const, tabId: 'ab'.repeat(16), attempt: 1, outstanding: '5', asset: 'CCD', dueAt: 1, graceEndsAt: 2, settlementPath: '/tabs/x/settlement' };

test('checkNotifyUrl: https to a public host; loopback only when turned on; never private, internal or with credentials (SSRF)', () => {
  assert.equal(checkNotifyUrl('https://agent.example/hook'), 'https://agent.example/hook');
  for (const bad of [
    'http://agent.example/', 'http://127.0.0.1:2019/stop', 'https://127.0.0.1/', 'https://localhost/x', 'https://[::1]/', 'https://10.0.0.5/',
    'https://192.168.1.1/', 'https://169.254.169.254/latest/meta-data', 'https://[fd00::1]/', 'https://[::ffff:127.0.0.1]/', 'https://100.64.0.1/',
    'https://db.internal/', 'https://printer.local/', 'https://a:b@agent.example/', 'file:///etc/passwd', 'nope', 'https://agent.example/' + 'a'.repeat(600),
  ]) assert.throws(() => checkNotifyUrl(bad), undefined, bad);
  assert.equal(checkNotifyUrl('http://127.0.0.1:8080/h', { allowLoopback: true }), 'http://127.0.0.1:8080/h', 'local demos, when the operator allows it');
  assert.throws(() => checkNotifyUrl('http://10.0.0.5/', { allowLoopback: true }), undefined, 'loopback only, not the private network');
});

test('isInternalAddress: loopback, private, link-local, CGNAT, mapped and reserved addresses', () => {
  for (const a of ['127.0.0.1', '10.1.2.3', '172.16.0.1', '192.168.0.1', '169.254.169.254', '100.64.0.1', '0.0.0.0', '::1', '::', 'fe80::1', 'fd12::1', '::ffff:10.0.0.1', '224.0.0.1', 'not-an-ip']) assert.equal(isInternalAddress(a), true, a);
  for (const a of ['93.184.216.34', '1.1.1.1', '2606:4700:4700::1111']) assert.equal(isInternalAddress(a), false, a);
});

test('HttpNotifier: POSTs the event as JSON when loopback is allowed, reports the status, never throws', async () => {
  const got: any[] = [];
  const srv = http.createServer(async (req, res) => {
    let b = ''; for await (const c of req) b += c;
    got.push({ method: req.method, type: req.headers['content-type'], body: JSON.parse(b) });
    res.writeHead(req.url === '/fail' ? 500 : 204).end();
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
  try {
    const n = new HttpNotifier(2000, { allowLoopback: true });
    assert.deepEqual(await n.notify(`${base}/ok`, ev), { delivered: true, status: 204 });
    assert.deepEqual(await n.notify(`${base}/fail`, ev), { delivered: false, status: 500 });
    assert.deepEqual(got[0], { method: 'POST', type: 'application/json', body: ev });
    const closedOff = await new HttpNotifier(2000).notify(`${base}/ok`, ev);
    assert.equal(closedOff.delivered, false);
    assert.match(closedOff.error!, /refused/, 'without the flag, loopback is refused before any connection');
    assert.equal(got.length, 2, 'the refused call never reached the server');
  } finally { srv.close(); }
  const down = await new HttpNotifier(2000, { allowLoopback: true }).notify(`${base}/ok`, ev);
  assert.equal(down.delivered, false);
  assert.ok(down.error);
});

test('HttpNotifier: a public-looking name that resolves to an internal address is refused before connecting', async () => {
  let connected = false;
  const srv = http.createServer((_q, res) => { connected = true; res.end(); });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  const port = (srv.address() as AddressInfo).port;
  try {
    const rebinding = new HttpNotifier(2000, {}, async () => [{ address: '127.0.0.1', family: 4 }]);
    const r = await rebinding.notify(`https://evil.example:${port}/x`, ev);
    assert.equal(r.delivered, false);
    assert.match(r.error!, /internal address \(127\.0\.0\.1\)/);
    const mixed = new HttpNotifier(2000, {}, async () => [{ address: '93.184.216.34', family: 4 }, { address: '10.0.0.7', family: 4 }]);
    assert.match((await mixed.notify('https://evil.example/x', ev)).error!, /internal address \(10\.0\.0\.7\)/, 'any internal answer refuses the name');
    assert.equal(connected, false);
  } finally { srv.close(); }
});
