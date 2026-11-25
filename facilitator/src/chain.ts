// Thin read-only chain access. Fails closed: any error means "not eligible", never "eligible".
import { ConcordiumGRPCNodeClient, credentials } from '@concordium/web-sdk/nodejs';
import { AccountAddress, TransactionHash } from '@concordium/web-sdk';
import { TESTNET } from './networks.ts';
import { quoteFee, type FeeQuote, type FeeRates } from './settlement.ts';
import type { AccountKeys } from './voucher.ts';
import { checkOwner, ownerFactsFromAccountInfo, type EligibilityPolicy, type Verdict } from './eligibility.ts';

export function testnetClient(timeoutMs = 20000): ConcordiumGRPCNodeClient {
  return new ConcordiumGRPCNodeClient(TESTNET.grpcHost, TESTNET.grpcPort, credentials.createSsl(), { timeout: timeoutMs });
}

export type LiveVerdict = Verdict & { error?: string };

export async function checkOwnerOnChain(
  client: ConcordiumGRPCNodeClient,
  address: string,
  policy: EligibilityPolicy,
): Promise<LiveVerdict> {
  try {
    const info = await client.getAccountInfo(AccountAddress.fromBase58(address));
    return checkOwner(ownerFactsFromAccountInfo(info), policy);
  } catch (e) {
    return { eligible: false, reasons: [], validCredentials: 0, threshold: 0, earliestValidTo: null, error: String((e as Error).message ?? e) };
  }
}

/** The agent account's signing keys and thresholds, for verifying vouchers. Throws if the account cannot be read. */
export async function fetchAccountKeys(client: ConcordiumGRPCNodeClient, address: string): Promise<AccountKeys> {
  const info = await client.getAccountInfo(AccountAddress.fromBase58(address));
  return { accountAddress: info.accountAddress, accountThreshold: info.accountThreshold, accountCredentials: info.accountCredentials };
}

/** Current exchange rates from the chain parameters, as exact ratios. Throws if the shape is not what we verified. */
export async function fetchFeeRates(client: ConcordiumGRPCNodeClient): Promise<FeeRates> {
  const p: any = await client.getBlockChainParameters();
  const ok = (r: any) => typeof r?.numerator === 'bigint' && typeof r?.denominator === 'bigint';
  if (!ok(p?.euroPerEnergy) || !ok(p?.microGTUPerEuro)) throw new Error('unexpected chain parameters shape');
  return {
    euroPerEnergy: { numerator: p.euroPerEnergy.numerator, denominator: p.euroPerEnergy.denominator },
    microCcdPerEuro: { numerator: p.microGTUPerEuro.numerator, denominator: p.microGTUPerEuro.denominator },
  };
}

/**
 * The service's read-only view of the chain (ChainReader in service.ts). Agent keys are cached
 * briefly: a voucher burst should not cost one node read per call, and a key rotation takes effect
 * within `keyTtlMs`.
 */
export class GrpcChainReader {
  private readonly keys = new Map<string, { at: number; keys: AccountKeys }>();
  private readonly client: ConcordiumGRPCNodeClient;
  private readonly allowedIdps: readonly number[];
  private readonly keyTtlMs: number;
  constructor(client: ConcordiumGRPCNodeClient, allowedIdps: readonly number[], keyTtlMs = 60_000) {
    this.client = client;
    this.allowedIdps = allowedIdps;
    this.keyTtlMs = keyTtlMs;
  }

  ownerVerdict(owner: string, settleBy: Date, now: Date): Promise<LiveVerdict> {
    return checkOwnerOnChain(this.client, owner, { allowedIdps: this.allowedIdps, now, settleBy });
  }

  async accountKeys(address: string): Promise<AccountKeys> {
    const hit = this.keys.get(address);
    if (hit && Date.now() - hit.at < this.keyTtlMs) return hit.keys;
    const keys = await fetchAccountKeys(this.client, address);
    this.keys.set(address, { at: Date.now(), keys });
    return keys;
  }

  async feeQuote(): Promise<FeeQuote> {
    return quoteFee(await fetchFeeRates(this.client));
  }

  /**
   * The account's next nonce as the node sees it, counting transactions not yet finalized. A nonce
   * below it has been used (D-030), so using the node's view, not the finalized one, can only hold
   * a tab for review more often, never reopen a paid one.
   */
  async nextNonce(address: string): Promise<number> {
    const r: any = await this.client.getNextAccountNonce(AccountAddress.fromBase58(address));
    const n = Number(r?.nonce?.value ?? r?.nonce);
    if (!Number.isSafeInteger(n) || n < 1) throw new Error('unexpected nonce shape');
    return n;
  }

  /** 'absent' means the node does not know the hash (never sent, or not yet seen). */
  async transactionStatus(txHash: string): Promise<'pending' | 'finalized' | 'failed' | 'absent'> {
    let st: any;
    try {
      st = await this.client.getBlockItemStatus(TransactionHash.fromHexString(txHash));
    } catch (e) {
      if (/not.?found/i.test(String((e as any)?.code ?? '') + String((e as Error).message))) return 'absent';
      throw e;
    }
    if (st.status !== 'finalized') return 'pending';
    return st.outcome?.summary?.transactionType === 'failed' ? 'failed' : 'finalized';
  }
}
