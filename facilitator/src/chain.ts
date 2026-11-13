// Thin read-only chain access. Fails closed: any error means "not eligible", never "eligible".
import { ConcordiumGRPCNodeClient, credentials } from '@concordium/web-sdk/nodejs';
import { AccountAddress } from '@concordium/web-sdk';
import { TESTNET } from './networks.ts';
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
