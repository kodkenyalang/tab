// Agent check against the CIS-8004 Agent Registry, read straight from the contract (D-026, D-009).
//
// What the registry holds per agent (docs.concordium.com, technical-reference/agent-registry/cis-8004):
//   token_id       u64, the agent's NFT id
//   owner          the account that owns the agent NFT: whose identity backs the agent
//   agentWallet    reserved metadata key: the agent's payment wallet, set with proof of control
//   status         Active | Revoked
// The badge an agent shows is the Base58Check CIS-2 token address of (registry, token_id).
//
// Read path: `agentOf(token_id)` on the registry instance, decoded with the schema embedded in the
// registry's own module, so no byte layout is hard-coded here. Nothing goes through the hosted MCP
// service or the indexer: if those are down, tabs still open (D-009). Any read error refuses
// credit (fails closed).
//
// Rule for a tab (pure, `checkAgent`):
//   - the token exists and is Active;
//   - the account that will sign vouchers and the settlement is bound to the token, either as its
//     agentWallet (the agent has its own account) or as its owner (the agent signs with the owner's
//     key, D-017);
//   - the owner whose identity is checked is the registry owner, never a value the caller supplies.
//
// UNVERIFIED (25 Nov 2026): the field names (`owner_account`, `agent_wallet`, `status`) and the
// Option wrapper come from another hackathon team's working decoder of the live testnet registry
// (github.com/Prashant-Mishra-12569/cachet, packages/concordium/src/registry-chain.ts), not from
// our own read; this session could not reach testnet. `agentFromSchemaJson` accepts the shapes
// seen there and refuses anything else. Run `node spikes/d026_registry_probe.mjs` to confirm.
import {
  AccountAddress, ContractAddress, ContractName, EntrypointName, Energy, Parameter, ReceiveName, ReturnValue,
  deserializeReceiveReturnValue, getEmbeddedModuleSchema, tokenAddressFromBase58,
} from '@concordium/web-sdk';
import type { ConcordiumGRPCNodeClient } from '@concordium/web-sdk/nodejs';

export type AgentStatus = 'Active' | 'Revoked';

export type RegistryAgent = {
  tokenId: bigint;
  /** Base58 account that owns the agent NFT. */
  owner: string;
  /** Base58 account in the agentWallet key, or null if unset or not a Concordium account. */
  agentWallet: string | null;
  status: AgentStatus;
};

/** What the service needs from the registry. */
export interface Registry {
  /** "<index>,<subindex>" of the CIS-8004 instance. */
  readonly address: string;
  /** null if no agent has this token id. Throws if the registry cannot be read. */
  agent(tokenId: bigint): Promise<RegistryAgent | null>;
}

export type AgentRefusal = 'agent_not_registered' | 'agent_revoked' | 'agent_not_bound';
export type AgentVerdict =
  | { ok: true; owner: string; binding: 'agent_wallet' | 'owner' }
  | { ok: false; reason: AgentRefusal; detail: string };

/** Pure decision: may `account` run a tab as agent `rec`? */
export function checkAgent(rec: RegistryAgent | null, account: string, tokenId: bigint): AgentVerdict {
  if (!rec) return { ok: false, reason: 'agent_not_registered', detail: `no agent with token id ${tokenId} in the registry` };
  if (rec.status !== 'Active') return { ok: false, reason: 'agent_revoked', detail: `agent ${tokenId} is ${rec.status}` };
  if (rec.agentWallet === account) return { ok: true, owner: rec.owner, binding: 'agent_wallet' };
  if (rec.owner === account) return { ok: true, owner: rec.owner, binding: 'owner' };
  return {
    ok: false, reason: 'agent_not_bound',
    detail: `account ${account} is neither the agentWallet nor the owner of agent ${tokenId}; set it with setAgentWallet or sign with the owner account`,
  };
}

/** A token id from a decimal string, or from a badge (Base58Check CIS-2 token address) on `registry`. */
export function parseAgentRef(ref: { agentTokenId?: unknown; agentBadge?: unknown }, registry: string): bigint {
  if (ref.agentBadge !== undefined) {
    if (typeof ref.agentBadge !== 'string') throw new Error('agentBadge must be a string');
    let t;
    try { t = tokenAddressFromBase58(ref.agentBadge); } catch { throw new Error('agentBadge is not a CIS-2 token address'); }
    const at = `${t.contract.index},${t.contract.subindex}`;
    if (at !== registry) throw new Error(`agentBadge is for registry ${at}; this facilitator uses ${registry}`);
    return tokenIdFromHex(t.id);
  }
  if (typeof ref.agentTokenId === 'string' && /^(0|[1-9]\d{0,19})$/.test(ref.agentTokenId) && BigInt(ref.agentTokenId) < 2n ** 64n) return BigInt(ref.agentTokenId);
  throw new Error('agentTokenId (decimal string) or agentBadge is required');
}

/** CIS-8004 token ids are TokenIdU64: 8 bytes, little-endian. */
export function tokenIdFromHex(hex: string): bigint {
  if (!/^[0-9a-f]{16}$/.test(hex)) throw new Error('token id must be 8 bytes (TokenIdU64)');
  return Buffer.from(hex, 'hex').readBigUInt64LE(0);
}

/** CIS-2 TokenId parameter: u8 length 8, then the u64 little-endian. */
export function encodeTokenIdU64(tokenId: bigint): Buffer {
  const b = Buffer.alloc(9);
  b[0] = 8;
  b.writeBigUInt64LE(tokenId, 1);
  return b;
}

const someOf = (o: any): any => (o && typeof o === 'object' && Array.isArray(o.Some) ? o.Some[0] : null);
const isNone = (o: any): boolean => o && typeof o === 'object' && 'None' in o && Object.keys(o).length === 1;

function base58Account(x: unknown): string | null {
  // A plain base58 string, a CAIP-10 "ccd:<chain>:<account>", or a schema enum { Account: [addr] }.
  let s: unknown = x;
  if (s && typeof s === 'object' && Array.isArray((s as any).Account)) s = (s as any).Account[0];
  if (typeof s !== 'string') return null;
  const tail = s.startsWith('ccd:') ? s.split(':').pop()! : s;
  try { return AccountAddress.fromBase58(tail).address === tail ? tail : null; } catch { return null; }
}

/**
 * Map agentOf's schema-decoded return value to a RegistryAgent. Accepts Option<AgentView> (what
 * the live testnet contract was seen to return) and a bare AgentView (what the standard text
 * says). Throws on any other shape: an unrecognised answer must not open a tab.
 */
export function agentFromSchemaJson(decoded: unknown, tokenId: bigint): RegistryAgent | null {
  if (decoded === null || isNone(decoded)) return null;
  const a = someOf(decoded) ?? decoded;
  if (!a || typeof a !== 'object') throw new Error('agentOf: unexpected return shape');
  const owner = base58Account((a as any).owner_account ?? (a as any).owner);
  if (!owner) throw new Error('agentOf: no owner account in the return value');
  const st = (a as any).status;
  const status: AgentStatus | null = st && typeof st === 'object' ? ('Active' in st ? 'Active' : 'Revoked' in st ? 'Revoked' : null) : st === 'Active' || st === 'Revoked' ? st : null;
  if (!status) throw new Error('agentOf: unknown status');
  const w = (a as any).agent_wallet;
  const agentWallet = w === undefined || isNone(w) ? null : base58Account(someOf(w) ?? w);
  return { tokenId, owner, agentWallet, status };
}

/** Reads one CIS-8004 instance over gRPC. The schema is loaded once from the instance's module. */
export class GrpcRegistry implements Registry {
  readonly address: string;
  private readonly node: ConcordiumGRPCNodeClient;
  private readonly contract: ContractAddress.Type;
  private meta: Promise<{ schema: ArrayBuffer; name: string }> | null = null;
  constructor(node: ConcordiumGRPCNodeClient, address: { index: bigint; subindex: bigint }) {
    this.node = node;
    this.contract = ContractAddress.create(address.index, address.subindex);
    this.address = `${address.index},${address.subindex}`;
  }

  private load(): Promise<{ schema: ArrayBuffer; name: string }> {
    this.meta ??= (async () => {
      const info: any = await this.node.getInstanceInfo(this.contract);
      const name = String(info.name?.value ?? info.name).replace(/^init_/, '');
      const source = await this.node.getModuleSource(info.sourceModule);
      const schema = await getEmbeddedModuleSchema(source);
      if (!schema) throw new Error(`registry ${this.address} module has no embedded schema`);
      return { schema: schema.buffer as ArrayBuffer, name };
    })().catch((e) => { this.meta = null; throw e; });
    return this.meta;
  }

  async agent(tokenId: bigint): Promise<RegistryAgent | null> {
    const { schema, name } = await this.load();
    const r = await this.node.invokeContract({
      contract: this.contract, method: ReceiveName.fromString(`${name}.agentOf`),
      parameter: Parameter.fromBuffer(encodeTokenIdU64(tokenId)), energy: Energy.create(100_000n),
    });
    // The standard says agentOf rejects an unknown token; the live contract returns None. Treat a
    // contract-logic reject as "no such agent", and any other failure as an error (fail closed).
    if (r.tag !== 'success') {
      if ((r as any).reason?.tag === 'RejectedReceive') return null;
      throw new Error(`agentOf failed: ${JSON.stringify((r as any).reason, (_, v) => (typeof v === 'bigint' ? v.toString() : v))}`);
    }
    if (!r.returnValue) throw new Error('agentOf returned no value');
    const decoded = deserializeReceiveReturnValue(
      ReturnValue.toBuffer(r.returnValue).slice().buffer as ArrayBuffer, schema, ContractName.fromString(name), EntrypointName.fromString('agentOf'),
    );
    return agentFromSchemaJson(decoded, tokenId);
  }
}

/**
 * Caches answers briefly, so a burst of vouchers costs one registry read, and a revocation takes
 * effect within `ttlMs`. Errors are never cached.
 */
export class CachedRegistry implements Registry {
  readonly address: string;
  private readonly inner: Registry;
  private readonly ttlMs: number;
  private readonly now: () => number;
  private readonly hits = new Map<string, { at: number; rec: RegistryAgent | null }>();
  constructor(inner: Registry, ttlMs = 60_000, now: () => number = Date.now) {
    this.inner = inner; this.ttlMs = ttlMs; this.now = now; this.address = inner.address;
  }
  async agent(tokenId: bigint): Promise<RegistryAgent | null> {
    const k = tokenId.toString();
    const hit = this.hits.get(k);
    if (hit && this.now() - hit.at < this.ttlMs) return hit.rec;
    const rec = await this.inner.agent(tokenId);
    this.hits.set(k, { at: this.now(), rec });
    return rec;
  }
}
