// Client for the tab-ledger contract (contracts/tab-ledger). D-022, D-024.
//
// Encoding is concordium-std `Serial`, little-endian, matching the parameter structs in
// contracts/tab-ledger/src/lib.rs. Ported from spikes/d020_ledger_testnet.mjs, where it was checked
// against the live contract on 17 Nov 2026; the encoders are pure and unit-tested here.
//
// When the facilitator writes to the ledger (D-024, docs/a3-settlement-policy.md Part 3):
//   openTab          once, when a tab opens: the terms, due date and grace period become public and
//                    the contract's own clock governs delinquency from then on;
//   recordVoucher    only when the tab goes delinquent, or a seller asks for an on-chain record;
//   recordSettlement only when a settled amount must be on chain before markDelinquent;
//   markDelinquent   when the grace period is over with debt outstanding.
// Ledger 0.2.0 (25 Nov 2026, D-026): each tab also names the agent's CIS-8004 token id and its
// registry owner, and the ledger keeps a per-agent record (viewAgent). Not deployed from this
// session; the encoders below match contracts/tab-ledger 0.2.0 and its contract tests.
// The normal path, a tab settled in time, writes nothing after openTab.
import {
  AccountAddress, AccountTransactionType, CcdAmount, ContractAddress, Energy, Parameter, ReceiveName, ReturnValue,
  TransactionExpiry, TransactionHash, buildBasicAccountSigner, signTransaction,
} from '@concordium/web-sdk';
import type { ConcordiumGRPCNodeClient } from '@concordium/web-sdk/nodejs';
import type { DelinquencyKind } from './dunning.ts';
import type { SignedVoucher, VoucherSignature } from './voucher.ts';

/** Order of `enum Error` in contracts/tab-ledger/src/lib.rs. A rejected call returns its tag byte. */
export const LEDGER_ERRORS = [
  'ParseParams', 'Unauthorized', 'MalformedText', 'TabExists', 'UnknownTab', 'VoucherExpired', 'VoucherStale',
  'AmountDecreased', 'TabExhausted', 'WrongSigner', 'InvalidSignature', 'Log', 'TabFrozen', 'BadTerms',
  'SettlementTooLarge', 'GraceNotOver', 'NothingOutstanding', 'AlreadyDelinquent',
  // 0.2.0, D-031: openTab asks the registry itself.
  'AgentNotRegistered', 'AgentRevoked', 'OwnerMismatch', 'AgentNotBound', 'RegistryUnreadable',
] as const;
export type LedgerError = (typeof LEDGER_ERRORS)[number];

const KIND: Record<DelinquencyKind, number> = { unreachable: 0, unresponsive: 1 };
const KIND_NAMES: DelinquencyKind[] = ['unreachable', 'unresponsive'];
const U64_MAX = 2n ** 64n - 1n;

// ---------- encoders (pure) ----------
export function u64(n: bigint | number): Buffer {
  const v = BigInt(n);
  if (v < 0n || v > U64_MAX) throw new Error(`${v} does not fit in u64`);
  const b = Buffer.alloc(8);
  b.writeBigUInt64LE(v);
  return b;
}
function str(s: string): Buffer {
  const b = Buffer.from(s, 'utf8');
  const l = Buffer.alloc(4);
  l.writeUInt32LE(b.length);
  return Buffer.concat([l, b]);
}
const addr = (a: string): Buffer => Buffer.from(AccountAddress.fromBase58(a).decodedAddress);
function tabIdBytes(tabId: string): Buffer {
  if (!/^[0-9a-f]{32}$/.test(tabId)) throw new Error('tabId must be 32 lowercase hex chars');
  return Buffer.from(tabId, 'hex');
}
function hash32(h: string): Buffer {
  if (!/^[0-9a-f]{64}$/.test(h)) throw new Error('transaction hash must be 64 lowercase hex chars');
  return Buffer.from(h, 'hex');
}

/** AccountSignatures: u8 count, then per credential (u8 index, u8 count, then per key (u8 index, u8 scheme 0 = ed25519, 64 bytes)). */
export function encodeSignatures(sig: VoucherSignature): Buffer {
  const parts: Buffer[] = [];
  const creds = Object.keys(sig).map(Number).sort((a, b) => a - b);
  parts.push(Buffer.from([creds.length]));
  for (const c of creds) {
    const keys = Object.keys(sig[c]).map(Number).sort((a, b) => a - b);
    parts.push(Buffer.from([c, keys.length]));
    for (const k of keys) parts.push(Buffer.from([k, 0]), Buffer.from(sig[c][k], 'hex'));
  }
  return Buffer.concat(parts);
}

export type OnChainTerms = {
  tabId: string;
  /** The agent's token id in the ledger's CIS-8004 registry (D-026). */
  agentToken: bigint;
  agent: string;
  /** The registry owner of the agent: the account whose identity backs the tab. */
  owner: string;
  payTo: string; asset: string;
  limit: bigint; /** unix seconds */ dueAt: number; graceSeconds: number;
};

export const encodeOpenTab = (t: OnChainTerms): Buffer =>
  Buffer.concat([tabIdBytes(t.tabId), u64(t.agentToken), addr(t.agent), addr(t.owner), addr(t.payTo), str(t.asset), u64(t.limit), u64(t.dueAt), u64(t.graceSeconds)]);
/** Init parameter: the CAIP-2 network id and the CIS-8004 registry address (index, subindex as u64). */
export const encodeInit = (network: string, registry: { index: bigint; subindex: bigint }): Buffer =>
  Buffer.concat([str(network), u64(registry.index), u64(registry.subindex)]);
export const encodeRecordVoucher = (sv: SignedVoucher): Buffer =>
  Buffer.concat([tabIdBytes(sv.voucher.tabId), u64(sv.voucher.seq), u64(sv.voucher.cumulativeAmount), u64(sv.voucher.expiry), encodeSignatures(sv.signature)]);
export const encodeRecordSettlement = (tabId: string, amount: bigint, txHash: string): Buffer =>
  Buffer.concat([tabIdBytes(tabId), u64(amount), hash32(txHash)]);
export const encodeMarkDelinquent = (tabId: string, kind: DelinquencyKind): Buffer =>
  Buffer.concat([tabIdBytes(tabId), Buffer.from([KIND[kind]])]);

export type LedgerTab = {
  agentToken: bigint; agent: string; owner: string; payTo: string; asset: string;
  limit: bigint; seq: bigint; cumulativeAmount: bigint; dueAt: bigint; graceSeconds: bigint; settledAmount: bigint;
  delinquent: { kind: DelinquencyKind; at: bigint; outstanding: bigint } | null;
};

/** Decode viewTab's return value: Option<Tab>. Throws on anything that is not exactly one. */
export function decodeViewTab(b: Buffer): LedgerTab | null {
  if (b[0] === 0 && b.length === 1) return null;
  if (b[0] !== 1) throw new Error('viewTab: bad option tag');
  let o = 1;
  const account = () => { const a = AccountAddress.fromBuffer(b.subarray(o, o + 32)).address; o += 32; return a; };
  const n = () => { const v = b.readBigUInt64LE(o); o += 8; return v; };
  const agentToken = n();
  const agent = account(), owner = account(), payTo = account();
  const len = b.readUInt32LE(o); o += 4;
  const asset = b.subarray(o, o + len).toString('utf8'); o += len;
  const t: LedgerTab = { agentToken, agent, owner, payTo, asset, limit: n(), seq: n(), cumulativeAmount: n(), dueAt: n(), graceSeconds: n(), settledAmount: n(), delinquent: null };
  const tag = b[o++];
  if (tag === 1) {
    const kind = KIND_NAMES[b[o++]];
    if (!kind) throw new Error('viewTab: bad delinquency kind');
    t.delinquent = { kind, at: n(), outstanding: n() };
  } else if (tag !== 0) throw new Error('viewTab: bad delinquency tag');
  if (o !== b.length) throw new Error('viewTab: trailing bytes');
  return t;
}

/** What the ledger knows about one registry agent across its tabs (`viewAgent`). */
export type AgentRecord = { tabsOpened: bigint; delinquencies: bigint; delinquentOutstanding: bigint; lastDelinquentTab: string | null };

/** Decode viewAgent's return value: Option<AgentRecord>. */
export function decodeViewAgent(b: Buffer): AgentRecord | null {
  if (b[0] === 0 && b.length === 1) return null;
  if (b[0] !== 1) throw new Error('viewAgent: bad option tag');
  const r: AgentRecord = { tabsOpened: b.readBigUInt64LE(1), delinquencies: b.readBigUInt64LE(9), delinquentOutstanding: b.readBigUInt64LE(17), lastDelinquentTab: null };
  const tag = b[25];
  if (tag === 1) { r.lastDelinquentTab = b.subarray(26, 42).toString('hex'); if (b.length !== 42) throw new Error('viewAgent: bad length'); }
  else if (tag !== 0 || b.length !== 26) throw new Error('viewAgent: bad last-tab option');
  return r;
}

export type LedgerInfo = { owner: string; network: string; registry: string };

/** Decode viewLedger's return value. */
export function decodeViewLedger(b: Buffer): LedgerInfo {
  const owner = AccountAddress.fromBuffer(b.subarray(0, 32)).address;
  const len = b.readUInt32LE(32);
  const network = b.subarray(36, 36 + len).toString('utf8');
  let o = 36 + len;
  const index = b.readBigUInt64LE(o), subindex = b.readBigUInt64LE(o + 8);
  o += 16;
  if (o !== b.length) throw new Error('viewLedger: trailing bytes');
  return { owner, network, registry: `${index},${subindex}` };
}

/** Ledger module versions this codec knows. 0.1.0 is testnet 13057,0; 0.2.0 adds the agent token and owner. */
export type LedgerVersion = '0.1.0' | '0.2.0';
export const LEDGER_MODULES: Record<string, LedgerVersion> = {
  ee1907a4342ff226dad4432a528f98a317fbca3307f91714709d31c0e1ab84ad: '0.1.0',
  'd70ddca7c39474baabd3d6467afe2376dc152281cc85f6d83d17249fb8cafeb7': '0.2.0',
};

export type LedgerEvent =
  | { type: 'TabOpened'; tabId: string; agentToken: bigint | null; agent: string; owner: string | null; payTo: string; limit: bigint }
  | { type: 'VoucherRecorded'; tabId: string; seq: bigint; cumulativeAmount: bigint }
  | { type: 'SettlementRecorded'; tabId: string; amount: bigint; settledAmount: bigint; txHash: string }
  | { type: 'AgentDelinquent'; tabId: string; agentToken: bigint | null; agent: string; owner: string | null; kind: DelinquencyKind; outstanding: bigint };

/**
 * Decode one logged event (the `Event` enum in contracts/tab-ledger/src/lib.rs). 0.1.0 events carry
 * no token or owner (null here). Pinned to real 0.1.0 events from testnet and to the 0.2.0 bytes
 * the contract produces (fixtures.ledger-events.testnet.json, fixtures.ledger-encoding.json).
 */
export function decodeLedgerEvent(b: Buffer, version: LedgerVersion): LedgerEvent {
  let o = 1;
  const v2 = version === '0.2.0';
  const need = (k: number) => { if (o + k > b.length) throw new Error(`event: too short for ledger ${version} (wrong ledger version?)`); };
  const tab = () => { need(16); const t = b.subarray(o, o + 16).toString('hex'); o += 16; return t; };
  const n = () => { need(8); const v = b.readBigUInt64LE(o); o += 8; return v; };
  const account = () => { need(32); const a = AccountAddress.fromBuffer(b.subarray(o, o + 32)).address; o += 32; return a; };
  let e: LedgerEvent;
  switch (b[0]) {
    case 0: { const tabId = tab(); const agentToken = v2 ? n() : null; const agent = account(); const owner = v2 ? account() : null; e = { type: 'TabOpened', tabId, agentToken, agent, owner, payTo: account(), limit: n() }; break; }
    case 1: e = { type: 'VoucherRecorded', tabId: tab(), seq: n(), cumulativeAmount: n() }; break;
    case 2: { const tabId = tab(); const amount = n(), settledAmount = n(); const txHash = b.subarray(o, o + 32).toString('hex'); o += 32; e = { type: 'SettlementRecorded', tabId, amount, settledAmount, txHash }; break; }
    case 3: {
      const tabId = tab(); const agentToken = v2 ? n() : null; const agent = account(); const owner = v2 ? account() : null;
      const kind = KIND_NAMES[b[o++]];
      if (!kind) throw new Error('event: bad delinquency kind');
      e = { type: 'AgentDelinquent', tabId, agentToken, agent, owner, kind, outstanding: n() }; break;
    }
    default: throw new Error(`event: unknown tag ${b[0]}`);
  }
  if (o !== b.length) throw new Error(`event: ${b.length - o} trailing bytes (wrong ledger version?)`);
  return e;
}

/** Decode viewTab of a 0.1.0 ledger (no token, no owner), for reading 13057,0. */
export function decodeViewTabV1(b: Buffer): Omit<LedgerTab, 'agentToken' | 'owner'> | null {
  if (b[0] === 0 && b.length === 1) return null;
  if (b[0] !== 1) throw new Error('viewTab: bad option tag');
  const synth = Buffer.concat([Buffer.from([1]), Buffer.alloc(8), b.subarray(1, 33), b.subarray(1, 33), b.subarray(33)]);
  const { agentToken: _t, owner: _o, ...rest } = decodeViewTab(synth)!;
  return rest;
}

export function parseLedgerAddress(s: string): ContractAddress.Type {
  const m = /^(0|[1-9]\d{0,19}),(0|[1-9]\d{0,19})$/.exec(s);
  if (!m) throw new Error(`ledger must be "<index>,<subindex>", got ${JSON.stringify(s)}`);
  return ContractAddress.create(BigInt(m[1]), BigInt(m[2]));
}

// ---------- client ----------
export type Account = { address: string; signKey: string };
export type LedgerWrite = { txHash: string; energy: bigint; fee: bigint };

export class LedgerRejected extends Error {
  readonly entrypoint: string;
  readonly reason: LedgerError | string;
  readonly txHash?: string;
  constructor(entrypoint: string, reason: LedgerError | string, txHash?: string) {
    super(`tab-ledger ${entrypoint} rejected: ${reason}${txHash ? ` (tx ${txHash})` : ''}`);
    this.entrypoint = entrypoint;
    this.reason = reason;
    this.txHash = txHash;
  }
}

/** The ledger operations the service needs. The service depends on this, not on the gRPC client. */
export interface Ledger {
  readonly address: string;
  openTab(t: OnChainTerms): Promise<LedgerWrite>;
  recordVoucher(sv: SignedVoucher): Promise<LedgerWrite>;
  recordSettlement(tabId: string, amount: bigint, txHash: string): Promise<LedgerWrite>;
  markDelinquent(tabId: string, kind: DelinquencyKind): Promise<LedgerWrite>;
  viewTab(tabId: string): Promise<LedgerTab | null>;
  viewAgent(agentToken: bigint): Promise<AgentRecord | null>;
}

// openTab calls the registry (agentOf) on 0.2.0; the sender pays only the energy used.
const ENERGY = Energy.create(60000n);

/**
 * Talks to one tab-ledger instance. `operator` is the account that owns the instance (only it may
 * open tabs, record settlements and mark delinquency). Every write dry-runs first, so a call the
 * contract would refuse costs no fee and comes back as LedgerRejected with the contract's reason.
 */
export class GrpcLedger implements Ledger {
  readonly address: string;
  private readonly contract: ContractAddress.Type;
  private readonly node: ConcordiumGRPCNodeClient;
  private readonly operator: Account;
  private readonly finalityMs: number;
  constructor(node: ConcordiumGRPCNodeClient, ledger: string, operator: Account, finalityMs = 120_000) {
    this.contract = parseLedgerAddress(ledger);
    this.address = ledger;
    this.node = node;
    this.operator = operator;
    this.finalityMs = finalityMs;
  }

  private method = (name: string) => ReceiveName.fromString(`tab_ledger.${name}`);

  /** Dry run on the node. Returns null if it would succeed, or the contract's error name. */
  async dryRun(name: string, param: Buffer): Promise<LedgerError | string | null> {
    const r = await this.node.invokeContract({
      contract: this.contract, invoker: AccountAddress.fromBase58(this.operator.address), method: this.method(name),
      parameter: Parameter.fromBuffer(param), energy: ENERGY,
    });
    if (r.tag === 'success') return null;
    const tag = r.returnValue ? ReturnValue.toBuffer(r.returnValue)[0] : undefined;
    return tag === undefined ? `failed ${JSON.stringify(r.reason, (_, v) => (typeof v === 'bigint' ? v.toString() : v))}` : (LEDGER_ERRORS[tag] ?? `tag ${tag}`);
  }

  private async update(name: string, param: Buffer): Promise<LedgerWrite> {
    const refused = await this.dryRun(name, param);
    if (refused) throw new LedgerRejected(name, refused);
    const sender = AccountAddress.fromBase58(this.operator.address);
    const { nonce } = await this.node.getNextAccountNonce(sender);
    const tx = {
      type: AccountTransactionType.Update,
      header: { sender, nonce, expiry: TransactionExpiry.futureMinutes(5) },
      payload: { amount: CcdAmount.zero(), address: this.contract, receiveName: this.method(name), message: Parameter.fromBuffer(param), maxContractExecutionEnergy: ENERGY },
    };
    const hash = await this.node.sendAccountTransaction(tx as any, await signTransaction(tx as any, buildBasicAccountSigner(this.operator.signKey)));
    const txHash = TransactionHash.toHexString(hash);
    const { summary } = await this.node.waitForTransactionFinalization(hash, this.finalityMs);
    const s: any = summary;
    if (s.transactionType === 'failed') throw new LedgerRejected(name, String(s.rejectReason?.tag ?? 'failed'), txHash);
    return { txHash, energy: BigInt(s.energyCost?.value ?? s.energyCost), fee: BigInt(s.cost?.microCcdAmount ?? s.cost) };
  }

  openTab(t: OnChainTerms) { return this.update('openTab', encodeOpenTab(t)); }
  recordVoucher(sv: SignedVoucher) { return this.update('recordVoucher', encodeRecordVoucher(sv)); }
  recordSettlement(tabId: string, amount: bigint, txHash: string) { return this.update('recordSettlement', encodeRecordSettlement(tabId, amount, txHash)); }
  markDelinquent(tabId: string, kind: DelinquencyKind) { return this.update('markDelinquent', encodeMarkDelinquent(tabId, kind)); }

  private async view(name: string, param: Buffer): Promise<Buffer> {
    const r = await this.node.invokeContract({ contract: this.contract, method: this.method(name), parameter: Parameter.fromBuffer(param), energy: ENERGY });
    if (r.tag !== 'success' || !r.returnValue) throw new Error(`${name} failed`);
    return Buffer.from(ReturnValue.toBuffer(r.returnValue));
  }

  async viewTab(tabId: string): Promise<LedgerTab | null> { return decodeViewTab(await this.view('viewTab', tabIdBytes(tabId))); }
  async viewAgent(agentToken: bigint): Promise<AgentRecord | null> { return decodeViewAgent(await this.view('viewAgent', u64(agentToken))); }
  async viewLedger(): Promise<LedgerInfo> { return decodeViewLedger(await this.view('viewLedger', Buffer.alloc(0))); }
}
