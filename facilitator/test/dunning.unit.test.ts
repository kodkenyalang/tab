import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  acceptsNewVouchers, assertDunningPolicy, nextAction, onAgentSeen, onDelinquencyRecorded, onFailed,
  onFinalized, onRequestSent, onSubmitted, phaseOf, startDunning, DEFAULT_DUNNING_POLICY, type DunningPolicy,
} from '../src/dunning.ts';

const policy: DunningPolicy = { graceMs: 1000, retryOffsetsMs: [0, 100, 400] };
const due = 10_000;
const s0 = startDunning(due);

test('the default policy is valid: 7 requests over 72 hours', () => {
  assertDunningPolicy(DEFAULT_DUNNING_POLICY);
  assert.equal(DEFAULT_DUNNING_POLICY.retryOffsetsMs.length, 7);
});

test('invalid policies are rejected at startup', () => {
  assert.throws(() => assertDunningPolicy({ graceMs: 0, retryOffsetsMs: [0] }));
  assert.throws(() => assertDunningPolicy({ graceMs: 1000, retryOffsetsMs: [] }));
  assert.throws(() => assertDunningPolicy({ graceMs: 1000, retryOffsetsMs: [50] }));
  assert.throws(() => assertDunningPolicy({ graceMs: 1000, retryOffsetsMs: [0, 400, 100] }));
  assert.throws(() => assertDunningPolicy({ graceMs: 1000, retryOffsetsMs: [0, 1000] }));
});

test('before the due date: credit is open and the scheduler waits', () => {
  assert.equal(phaseOf(s0, due - 1, policy), 'not_due');
  assert.equal(acceptsNewVouchers(s0, due - 1, policy), true);
  assert.deepEqual(nextAction(s0, due - 1, policy), { type: 'wait', until: due });
});

test('at the due date: no new credit, first settlement request goes out', () => {
  assert.equal(acceptsNewVouchers(s0, due, policy), false);
  assert.deepEqual(nextAction(s0, due, policy), { type: 'request_settlement', attempt: 1 });
});

test('requests follow the schedule, then wait for the end of the grace period', () => {
  let s = onRequestSent(s0, due, policy);
  assert.deepEqual(nextAction(s, due + 50, policy), { type: 'wait', until: due + 100 });
  assert.deepEqual(nextAction(s, due + 100, policy), { type: 'request_settlement', attempt: 2 });
  s = onRequestSent(s, due + 100, policy);
  s = onRequestSent(s, due + 400, policy);
  assert.equal(s.attempts, 3);
  assert.deepEqual(nextAction(s, due + 500, policy), { type: 'wait', until: due + 1000 });
});

test('slots missed while the facilitator was down collapse into one request', () => {
  assert.deepEqual(nextAction(s0, due + 450, policy), { type: 'request_settlement', attempt: 1 });
  const s = onRequestSent(s0, due + 450, policy);
  assert.equal(s.attempts, 3);
  assert.deepEqual(nextAction(s, due + 451, policy), { type: 'wait', until: due + 1000 });
});

test('an agent never seen during the grace period is recorded as unreachable', () => {
  assert.equal(phaseOf(s0, due + 999, policy), 'settlement_due');
  assert.deepEqual(nextAction(s0, due + 1000, policy), { type: 'record_delinquency', kind: 'unreachable' });
  const s = onDelinquencyRecorded(s0, due + 1000, policy);
  assert.deepEqual(s.outcome, { type: 'delinquent', kind: 'unreachable', at: due + 1000 });
  assert.deepEqual(nextAction(s, due + 2000, policy), { type: 'done' });
});

test('an agent seen during the grace period that did not settle is recorded as unresponsive', () => {
  const s = onAgentSeen(s0, due + 200);
  assert.deepEqual(nextAction(s, due + 1000, policy), { type: 'record_delinquency', kind: 'unresponsive' });
});

test('contact before the due date does not count as seen during the grace period', () => {
  assert.equal(onAgentSeen(s0, due - 1).lastSeenAt, null);
});

test('delinquency cannot be recorded early or while a settlement is in flight', () => {
  assert.throws(() => onDelinquencyRecorded(s0, due + 999, policy), /settlement_due/);
  const s = onSubmitted(s0, 'aa', due + 900);
  assert.throws(() => onDelinquencyRecorded(s, due + 5000, policy), /settlement_pending/);
});

test('a late-returning agent settles inside the grace period: settled, never delinquent', () => {
  let s = onRequestSent(s0, due, policy);
  s = onRequestSent(s, due + 100, policy);
  s = onSubmitted(s, 'aa', due + 420);
  assert.equal(s.lastSeenAt, due + 420);
  assert.deepEqual(nextAction(s, due + 430, policy), { type: 'await_finality', txHash: 'aa' });
  s = onFinalized(s, 'aa', due + 426);
  assert.deepEqual(s.outcome, { type: 'settled', txHash: 'aa', at: due + 426 });
  assert.deepEqual(nextAction(s, due + 9999, policy), { type: 'done' });
});

test('submitted before the deadline, final after it: finality decides, not the clock', () => {
  let s = onSubmitted(s0, 'aa', due + 999);
  assert.deepEqual(nextAction(s, due + 1500, policy), { type: 'await_finality', txHash: 'aa' });
  s = onFinalized(s, 'aa', due + 1500);
  assert.equal(s.outcome?.type, 'settled');
});

test('a settlement that fails after the deadline leaves the tab delinquent, as unresponsive', () => {
  let s = onSubmitted(s0, 'aa', due + 999);
  s = onFailed(s, 'aa');
  assert.deepEqual(nextAction(s, due + 1500, policy), { type: 'record_delinquency', kind: 'unresponsive' });
});

test('a failed settlement inside the grace period goes back to asking', () => {
  let s = onRequestSent(s0, due, policy);
  s = onFailed(onSubmitted(s, 'aa', due + 20), 'aa');
  assert.equal(phaseOf(s, due + 50, policy), 'settlement_due');
  assert.deepEqual(nextAction(s, due + 100, policy), { type: 'request_settlement', attempt: 2 });
});

test('events are idempotent and a second settlement cannot overlap the first', () => {
  const s = onSubmitted(s0, 'aa', due + 10);
  assert.equal(onSubmitted(s, 'aa', due + 11), s);
  assert.throws(() => onSubmitted(s, 'bb', due + 12), /still pending/);
  const done = onFinalized(s, 'aa', due + 20);
  assert.equal(onFinalized(done, 'aa', due + 30), done);
  assert.throws(() => onFinalized(done, 'bb', due + 30));
  assert.equal(onFailed(done, 'aa'), done);
  assert.equal(onRequestSent(done, due + 40, policy), done);
});

test('an early settlement before the due date is allowed', () => {
  const s = onFinalized(onSubmitted(s0, 'aa', due - 500), 'aa', due - 494);
  assert.equal(s.outcome?.type, 'settled');
  assert.equal(s.lastSeenAt, null);
});
