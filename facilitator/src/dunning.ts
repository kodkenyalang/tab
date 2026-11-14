// Offline-agent handling: grace period and retry schedule before delinquency
// (ENGINEERING_DEBT D-016, docs/a3-settlement-policy.md).
//
// Settlement must be signed by the agent when it is due (pre-signing is impossible, D-004), so an
// offline agent and a defaulting one look the same at the due date. Time and evidence separate them:
//   - at dueAt the tab stops granting new credit (an offline agent is not spending, so this costs
//     an honest agent nothing) and the facilitator starts asking for the settlement;
//   - it asks again on a fixed schedule, and any request from the agent is answered with the
//     amount due, so the agent can settle the moment it is back;
//   - only when the grace period ends with no settlement in flight is delinquency recorded, and the
//     record says whether the agent was ever seen during the grace period.
//
// Everything here is pure: state in, state or action out. Times are unix milliseconds.

export type DunningPolicy = {
  /** How long after dueAt the agent may still settle without being delinquent. */
  graceMs: number;
  /** When to ask for settlement, as offsets from dueAt. First is 0; ascending; all inside the grace period. */
  retryOffsetsMs: readonly number[];
};

/** Asks at 0, 5 min, 30 min, 2 h, 6 h, 24 h, 48 h; delinquent after 72 h. */
export const DEFAULT_DUNNING_POLICY: DunningPolicy = {
  graceMs: 72 * 3600_000,
  retryOffsetsMs: [0, 5 * 60_000, 30 * 60_000, 2 * 3600_000, 6 * 3600_000, 24 * 3600_000, 48 * 3600_000],
};

export function assertDunningPolicy(p: DunningPolicy): void {
  if (!Number.isSafeInteger(p.graceMs) || p.graceMs <= 0) throw new Error('graceMs must be a positive integer');
  if (p.retryOffsetsMs.length === 0 || p.retryOffsetsMs[0] !== 0) throw new Error('retryOffsetsMs must start at 0');
  p.retryOffsetsMs.forEach((o, i) => {
    if (!Number.isSafeInteger(o) || o >= p.graceMs) throw new Error('each retry offset must be an integer inside the grace period');
    if (i > 0 && o <= p.retryOffsetsMs[i - 1]) throw new Error('retryOffsetsMs must be strictly ascending');
  });
}

export type DelinquencyKind =
  /** The agent never contacted the facilitator between dueAt and the end of the grace period. */
  | 'unreachable'
  /** The agent was seen during the grace period and still did not settle. */
  | 'unresponsive';

export type DunningState = {
  /** When the settlement fell due. */
  dueAt: number;
  /** Settlement requests sent so far. */
  attempts: number;
  /** Last time the agent made any authenticated contact at or after dueAt, or null. */
  lastSeenAt: number | null;
  /** A settlement transaction that has been submitted and is not yet final. */
  pending: { txHash: string; submittedAt: number } | null;
  /** Set once; terminal. */
  outcome: { type: 'settled'; txHash: string; at: number } | { type: 'delinquent'; kind: DelinquencyKind; at: number } | null;
};

export const startDunning = (dueAt: number): DunningState => ({ dueAt, attempts: 0, lastSeenAt: null, pending: null, outcome: null });

export type DunningPhase = 'not_due' | 'settlement_due' | 'settlement_pending' | 'grace_expired' | 'settled' | 'delinquent';

export function phaseOf(s: DunningState, now: number, p: DunningPolicy): DunningPhase {
  if (s.outcome) return s.outcome.type;
  if (s.pending) return 'settlement_pending';
  if (now < s.dueAt) return 'not_due';
  return now < s.dueAt + p.graceMs ? 'settlement_due' : 'grace_expired';
}

/** New credit is granted only before the due date. */
export const acceptsNewVouchers = (s: DunningState, now: number, p: DunningPolicy): boolean => phaseOf(s, now, p) === 'not_due';

export type DunningAction =
  /** Nothing to do before `until`. */
  | { type: 'wait'; until: number }
  /** Send settlement request number `attempt` (1-based) to the agent now. */
  | { type: 'request_settlement'; attempt: number }
  /** A settlement is on its way; poll the chain for finality. */
  | { type: 'await_finality'; txHash: string }
  /** Grace period over with nothing in flight: freeze the tab and record delinquency on-chain. */
  | { type: 'record_delinquency'; kind: DelinquencyKind }
  | { type: 'done' };

/** What the facilitator's scheduler should do for this tab right now. */
export function nextAction(s: DunningState, now: number, p: DunningPolicy): DunningAction {
  const phase = phaseOf(s, now, p);
  switch (phase) {
    case 'settled':
    case 'delinquent':
      return { type: 'done' };
    case 'settlement_pending':
      // Finality decides, not the clock: a settlement submitted in time is never delinquent for being slow.
      return { type: 'await_finality', txHash: s.pending!.txHash };
    case 'not_due':
      return { type: 'wait', until: s.dueAt };
    case 'grace_expired':
      return { type: 'record_delinquency', kind: s.lastSeenAt === null ? 'unreachable' : 'unresponsive' };
    case 'settlement_due': {
      const graceEnd = s.dueAt + p.graceMs;
      if (s.attempts >= p.retryOffsetsMs.length) return { type: 'wait', until: graceEnd };
      const at = s.dueAt + p.retryOffsetsMs[s.attempts];
      // Missed slots (facilitator was down) collapse into one request, not a burst.
      return at <= now ? { type: 'request_settlement', attempt: s.attempts + 1 } : { type: 'wait', until: Math.min(at, graceEnd) };
    }
  }
}

const open = (s: DunningState): boolean => s.outcome === null;

/** A settlement request was sent. Skips schedule slots that are already in the past. */
export function onRequestSent(s: DunningState, now: number, p: DunningPolicy): DunningState {
  if (!open(s) || now < s.dueAt) return s;
  let attempts = s.attempts + 1;
  while (attempts < p.retryOffsetsMs.length && s.dueAt + p.retryOffsetsMs[attempts] <= now) attempts++;
  return { ...s, attempts };
}

/** The agent made authenticated contact (a signed voucher or a settlement payload). */
export function onAgentSeen(s: DunningState, now: number): DunningState {
  if (!open(s) || now < s.dueAt) return s;
  return { ...s, lastSeenAt: Math.max(now, s.lastSeenAt ?? 0) };
}

/** The agent signed and the facilitator submitted the settlement. Idempotent for the same txHash. */
export function onSubmitted(s: DunningState, txHash: string, now: number): DunningState {
  if (!open(s)) return s;
  if (s.pending) {
    if (s.pending.txHash === txHash) return s;
    throw new Error(`settlement ${s.pending.txHash} is still pending; resolve it before submitting another`);
  }
  return { ...onAgentSeen(s, now), pending: { txHash, submittedAt: now } };
}

/** The pending settlement reached finality. This, not submission, is "settled". */
export function onFinalized(s: DunningState, txHash: string, now: number): DunningState {
  if (s.outcome?.type === 'settled' && s.outcome.txHash === txHash) return s;
  if (!open(s) || s.pending?.txHash !== txHash) throw new Error(`no pending settlement ${txHash}`);
  return { ...s, pending: null, outcome: { type: 'settled', txHash, at: now } };
}

/** The pending settlement failed or expired on chain. Back to asking; the grace clock never stopped. */
export function onFailed(s: DunningState, txHash: string): DunningState {
  if (!open(s) || s.pending?.txHash !== txHash) return s;
  return { ...s, pending: null };
}

/** Delinquency was recorded. Refuses unless the grace period really is over with nothing in flight. */
export function onDelinquencyRecorded(s: DunningState, now: number, p: DunningPolicy): DunningState {
  if (s.outcome?.type === 'delinquent') return s;
  const a = nextAction(s, now, p);
  if (a.type !== 'record_delinquency') throw new Error(`cannot record delinquency while tab is ${phaseOf(s, now, p)}`);
  return { ...s, outcome: { type: 'delinquent', kind: a.kind, at: now } };
}
