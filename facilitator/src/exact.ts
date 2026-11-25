// Settlement rail: the upstream x402 `exact` scheme for Concordium (@x402/concordium 2.31.0), used as
// is (AGENT.md §14). The agent signs one sponsored transfer for the amount due; the facilitator adds
// the sponsor signature, submits it and waits for finality.
//
// One addition, made from outside the package: the transaction hash is computed and handed to
// `beforeSubmit` before the transaction is sent. The service persists it there (write-ahead), so a
// facilitator that dies between sending and finality can find the transfer again on restart instead
// of losing track of money that moved (AGENT.md §4, chaos case "facilitator killed mid-settlement").
import { ExactConcordiumScheme } from '@x402/concordium/exact/facilitator';
import { toConcordiumFacilitatorSigner } from '@x402/concordium';
import { createHash } from 'node:crypto';
import { Transaction } from '@concordium/web-sdk/transactions';
import { TESTNET } from './networks.ts';

/** x402 PaymentRequirements, the fields this rail uses. */
export type ExactRequirements = {
  scheme: 'exact';
  network: string;
  amount: string;
  asset: string;
  payTo: string;
  maxTimeoutSeconds: number;
  extra: { feePayer: string; [k: string]: unknown };
};
export type ExactVerify = { isValid: boolean; invalidReason?: string; invalidMessage?: string; payer?: string };
export type ExactSettle = { success: boolean; transaction: string; errorReason?: string; payer?: string };

/** Write-ahead hook: hash, expiry (unix seconds) and account nonce of the transaction about to be sent. */
export type BeforeSubmit = (txHash: string, txExpiry: number, txNonce: number | null) => void;

/** What the service needs from the settlement rail. */
export interface Settler {
  readonly sponsor: string;
  requirements(amount: bigint, payTo: string, asset: string): ExactRequirements;
  verify(payload: any, req: ExactRequirements): Promise<ExactVerify>;
  /** `beforeSubmit` runs synchronously with the hash, the transaction's expiry and its nonce, before anything is sent. */
  settle(payload: any, req: ExactRequirements, beforeSubmit: BeforeSubmit): Promise<ExactSettle>;
}

/**
 * Hash of the transaction as the chain will report it. Ed25519 is deterministic, so it is known before sending.
 *
 * For a V1 (sponsored) transaction the chain hashes the whole block item, block-item-kind byte
 * included. `Transaction.getAccountTransactionHash` in @concordium/web-sdk 12.x leaves that byte
 * out for V1, so it returns a hash the chain never reports (genchi D-024, 21 Nov 2026: SDK gave
 * baaa0952…, chain finalized 743d8833…). V0 hashes match the SDK.
 */
export function sponsoredTxHash(signedTxJSON: any): string {
  const tx = Transaction.finalize(Transaction.signableFromJSON(signedTxJSON));
  if (tx.version === 1) return createHash('sha256').update(Transaction.serializeBlockItem(tx)).digest('hex');
  return Buffer.from(Transaction.getAccountTransactionHash(tx)).toString('hex');
}

/**
 * Wraps the package's `submitTransaction` so the hash is stored before anything is sent.
 * `hook` throws to stop the send. If the node reports a different hash, the transaction has
 * already been sent under the node's hash: it is stored again with that hash, so reconciliation
 * watches the transaction that exists. Throwing at that point would lose track of money that moved.
 */
export function writeAheadSubmit(
  submit: (signedTxJSON: any) => Promise<string>,
  hook: () => BeforeSubmit | null,
  opts: { chaos?: 'exit_after_submit'; warn?: (msg: string) => void } = {},
): (signedTxJSON: any) => Promise<string> {
  return async (signedTxJSON: any) => {
    const hash = sponsoredTxHash(signedTxJSON);
    const expiry = Number(signedTxJSON?.header?.expiry);
    const n = Number(signedTxJSON?.header?.nonce);
    const nonce = Number.isSafeInteger(n) && n > 0 ? n : null;
    hook()?.(hash, expiry, nonce);
    const sent = String(await submit(signedTxJSON));
    if (sent !== hash) {
      (opts.warn ?? console.error)(`submitted hash ${sent} differs from precomputed ${hash}; recording the submitted hash`);
      hook()?.(sent, expiry, nonce);
    }
    if (opts.chaos === 'exit_after_submit') {
      console.error(`CHAOS exit_after_submit: tx ${sent} sent, exiting before finality`);
      process.exit(137);
    }
    return sent;
  };
}

export type ExactSettlerOptions = {
  sponsor: { address: string; signKey: string };
  /** Settlement requests the agent must sign within this many seconds (the package caps it at 600). */
  maxTimeoutSeconds?: number;
  /**
   * Chaos hook, testnet only (AGENT.md §7): 'exit_after_submit' kills the process right after the
   * transaction is sent, before finality is observed. Never set in normal runs.
   */
  chaos?: 'exit_after_submit';
};

export class ExactSettler implements Settler {
  readonly sponsor: string;
  private readonly scheme: ExactConcordiumScheme;
  private hook: BeforeSubmit | null = null;
  private readonly maxTimeoutSeconds: number;

  constructor(opts: ExactSettlerOptions) {
    this.sponsor = opts.sponsor.address;
    this.maxTimeoutSeconds = opts.maxTimeoutSeconds ?? 300;
    const signer = toConcordiumFacilitatorSigner(opts.sponsor.address, opts.sponsor.signKey, {
      host: TESTNET.grpcHost, port: TESTNET.grpcPort, useTls: true, network: TESTNET.caip2,
    } as any);
    // Nothing is sent unless the hash is safely stored: the hook throws otherwise.
    signer.submitTransaction = writeAheadSubmit(signer.submitTransaction.bind(signer), () => this.hook, { chaos: opts.chaos });
    this.scheme = new ExactConcordiumScheme({ signer } as any);
  }

  requirements(amount: bigint, payTo: string, asset: string): ExactRequirements {
    return {
      scheme: 'exact', network: TESTNET.caip2, amount: amount.toString(), asset, payTo,
      maxTimeoutSeconds: this.maxTimeoutSeconds, extra: { feePayer: this.sponsor },
    };
  }

  verify(payload: any, req: ExactRequirements): Promise<ExactVerify> {
    return this.scheme.verify(payload, req as any) as Promise<ExactVerify>;
  }

  async settle(payload: any, req: ExactRequirements, beforeSubmit: BeforeSubmit): Promise<ExactSettle> {
    // One settlement at a time per settler, so the hook always belongs to this call.
    const prev = this.queue;
    let release!: () => void;
    this.queue = new Promise<void>((r) => (release = r));
    await prev;
    this.hook = beforeSubmit;
    try {
      return (await this.scheme.settle(payload, req as any)) as ExactSettle;
    } finally {
      this.hook = null;
      release();
    }
  }
  private queue: Promise<void> = Promise.resolve();
}
