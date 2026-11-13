// Owner-identity gate for opening a tab (ENGINEERING_DEBT D-001).
//
// What the chain gives us, read-only, for any account (getAccountInfo):
//   accountThreshold                         how many credentials must sign
//   accountCredentials[i].value.type         'normal' | 'initial'
//   ...contents.ipIdentity                   which identity provider issued it
//   ...contents.policy.validTo               'YYYYMM', valid through the end of that month
//
// Root-cause note: EVERY Concordium account has an identity credential, so
// "does the owner have an identity?" is always true and gates nothing.
// The checks that carry weight are: is the credential still valid, will it
// stay valid until the tab must be settled, and do we trust the provider.

export type CredentialFacts = {
  index: number;
  type: string;
  ipIdentity: number;
  validTo: string; // YYYYMM
};

export type OwnerFacts = {
  address: string;
  threshold: number;
  credentials: CredentialFacts[];
};

export type EligibilityPolicy = {
  /** Identity providers the seller accepts. */
  allowedIdps: readonly number[];
  /** Current time (injected so tests can move the clock). */
  now: Date;
  /** Latest date the tab may be settled. Credentials must still be valid then. */
  settleBy: Date;
};

export type Reason =
  | 'credential_expired'
  | 'credential_expires_before_settlement'
  | 'idp_not_allowed'
  | 'credential_malformed'
  | 'not_enough_valid_credentials';

export type Verdict = {
  eligible: boolean;
  reasons: Reason[];
  validCredentials: number;
  threshold: number;
  /** Earliest validTo among the credentials counted as valid. */
  earliestValidTo: string | null;
};

const yyyymm = (d: Date): string =>
  `${d.getUTCFullYear()}${String(d.getUTCMonth() + 1).padStart(2, '0')}`;

/** Pull the facts we need out of an SDK AccountInfo. Throws if the shape is not what we verified. */
export function ownerFactsFromAccountInfo(info: any): OwnerFacts {
  const creds = info?.accountCredentials;
  if (!creds || typeof info.accountThreshold !== 'number') throw new Error('unexpected AccountInfo shape');
  const credentials: CredentialFacts[] = Object.entries(creds).map(([i, c]: [string, any]) => ({
    index: Number(i),
    type: String(c?.value?.type),
    ipIdentity: Number(c?.value?.contents?.ipIdentity),
    validTo: String(c?.value?.contents?.policy?.validTo),
  }));
  return { address: String(info.accountAddress?.address ?? info.accountAddress), threshold: info.accountThreshold, credentials };
}

/** Pure decision. No network, no clock, no globals. */
export function checkOwner(owner: OwnerFacts, policy: EligibilityPolicy): Verdict {
  if (policy.settleBy.getTime() < policy.now.getTime()) throw new Error('settleBy is before now');
  const nowM = yyyymm(policy.now);
  const settleM = yyyymm(policy.settleBy);
  const reasons = new Set<Reason>();
  const valid: CredentialFacts[] = [];
  for (const c of owner.credentials) {
    if (!/^\d{6}$/.test(c.validTo) || !Number.isInteger(c.ipIdentity)) { reasons.add('credential_malformed'); continue; }
    if (c.validTo < nowM) { reasons.add('credential_expired'); continue; }
    if (c.validTo < settleM) { reasons.add('credential_expires_before_settlement'); continue; }
    if (!policy.allowedIdps.includes(c.ipIdentity)) { reasons.add('idp_not_allowed'); continue; }
    valid.push(c);
  }
  const eligible = owner.threshold >= 1 && valid.length >= owner.threshold;
  if (!eligible) reasons.add('not_enough_valid_credentials');
  return {
    eligible,
    reasons: eligible ? [] : [...reasons],
    validCredentials: valid.length,
    threshold: owner.threshold,
    earliestValidTo: valid.length ? valid.map((c) => c.validTo).sort()[0] : null,
  };
}
