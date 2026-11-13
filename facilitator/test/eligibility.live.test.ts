// Live read-only checks against Concordium TESTNET. Skips if the node is unreachable.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { checkOwnerOnChain, testnetClient } from '../src/chain.ts';

const fx = JSON.parse(fs.readFileSync(new URL('./fixtures.testnet.json', import.meta.url), 'utf8'));
const client = testnetClient();
const nov = new Date('2026-11-13T00:00:00Z');
const reachable = await client.getConsensusStatus().then(() => true, () => false);
const opts = { skip: reachable ? false : 'testnet node unreachable' };

test('agent owner with a credential valid to 2027-11 is eligible', opts, async () => {
  const v = await checkOwnerOnChain(client, fx.agent, { allowedIdps: [0], now: nov, settleBy: new Date('2026-11-27T00:00:00Z') });
  assert.equal(v.eligible, true, JSON.stringify(v));
  assert.equal(v.earliestValidTo, fx.agentValidTo);
});

test('owner whose credential ends 2026-11 is refused a tab that settles in December', opts, async () => {
  const v = await checkOwnerOnChain(client, fx.lapsed, { allowedIdps: [0], now: nov, settleBy: new Date('2026-12-05T00:00:00Z') });
  assert.equal(v.eligible, false);
  assert.ok(v.reasons.includes('credential_expires_before_settlement'), JSON.stringify(v));
});

test('same owner is refused outright once the clock passes the credential', opts, async () => {
  const dec = new Date('2026-12-02T00:00:00Z');
  const v = await checkOwnerOnChain(client, fx.lapsed, { allowedIdps: [0], now: dec, settleBy: dec });
  assert.ok(v.reasons.includes('credential_expired'), JSON.stringify(v));
});

test('provider allowlist is enforced on real data', opts, async () => {
  const v = await checkOwnerOnChain(client, fx.agent, { allowedIdps: [3, 5], now: nov, settleBy: nov });
  assert.ok(v.reasons.includes('idp_not_allowed'), JSON.stringify(v));
});

test('unknown or invalid address fails closed', opts, async () => {
  const v = await checkOwnerOnChain(client, 'not-an-address', { allowedIdps: [0], now: nov, settleBy: nov });
  assert.equal(v.eligible, false);
  assert.ok(v.error);
});

test.after(() => setTimeout(() => process.exit(0), 100));
