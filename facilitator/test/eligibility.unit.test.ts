import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkOwner, ownerFactsFromAccountInfo, type OwnerFacts } from '../src/eligibility.ts';

const now = new Date('2026-11-13T00:00:00Z');
const policy = { allowedIdps: [0], now, settleBy: new Date('2026-11-27T00:00:00Z') };
const cred = (validTo: string, ipIdentity = 0, index = 0) => ({ index, type: 'normal', ipIdentity, validTo });
const owner = (threshold: number, ...credentials: ReturnType<typeof cred>[]): OwnerFacts => ({ address: 'x', threshold, credentials });

test('valid credential from an allowed provider is eligible', () => {
  const v = checkOwner(owner(1, cred('202711')), policy);
  assert.equal(v.eligible, true);
  assert.deepEqual(v.reasons, []);
  assert.equal(v.earliestValidTo, '202711');
});

test('credential is valid through the end of its validTo month', () => {
  assert.equal(checkOwner(owner(1, cred('202611')), policy).eligible, true);
});

test('expired credential is refused', () => {
  const v = checkOwner(owner(1, cred('202610')), policy);
  assert.equal(v.eligible, false);
  assert.ok(v.reasons.includes('credential_expired'));
});

test('credential that expires before the settlement deadline is refused', () => {
  const v = checkOwner(owner(1, cred('202611')), { ...policy, settleBy: new Date('2026-12-05T00:00:00Z') });
  assert.equal(v.eligible, false);
  assert.ok(v.reasons.includes('credential_expires_before_settlement'));
});

test('provider outside the allowlist is refused', () => {
  const v = checkOwner(owner(1, cred('202711', 3)), policy);
  assert.equal(v.eligible, false);
  assert.ok(v.reasons.includes('idp_not_allowed'));
});

test('multi-credential account needs threshold-many valid credentials', () => {
  assert.equal(checkOwner(owner(2, cred('202711', 0, 0), cred('202610', 0, 1)), policy).eligible, false);
  assert.equal(checkOwner(owner(2, cred('202711', 0, 0), cred('202712', 0, 1)), policy).eligible, true);
  assert.equal(checkOwner(owner(1, cred('202711', 0, 0), cred('202610', 0, 1)), policy).eligible, true);
});

test('malformed data fails closed', () => {
  assert.equal(checkOwner(owner(1, cred('garbage')), policy).eligible, false);
  assert.equal(checkOwner(owner(1), policy).eligible, false);
  assert.equal(checkOwner(owner(0, cred('202711')), policy).eligible, false);
  assert.throws(() => ownerFactsFromAccountInfo({}));
  assert.throws(() => checkOwner(owner(1, cred('202711')), { ...policy, settleBy: new Date('2026-01-01T00:00:00Z') }));
});

test('year boundary compares correctly', () => {
  const p = { allowedIdps: [0], now: new Date('2026-12-31T23:59:59Z'), settleBy: new Date('2027-01-01T00:00:00Z') };
  assert.equal(checkOwner(owner(1, cred('202612')), p).eligible, false);
  assert.equal(checkOwner(owner(1, cred('202701')), p).eligible, true);
});
