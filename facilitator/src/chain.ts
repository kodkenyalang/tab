// Thin read-only chain access. Fails closed: any error means "not eligible", never "eligible".
import { ConcordiumGRPCNodeClient, credentials } from '@concordium/web-sdk/nodejs';
import { AccountAddress } from '@concordium/web-sdk';
import { TESTNET } from './networks.ts';
import type { FeeRates } from './settlement.ts';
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
