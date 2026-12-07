// Shared helpers for the explorer's read-only functions. Testnet only, no keys: nothing here can
// sign or send. Chain reads reuse the facilitator's own code (registry.ts, ledger.ts, chain.ts), so
// running the explorer is also a live run of that code against testnet.
import type { IncomingMessage, ServerResponse } from 'node:http';
import { ContractAddress, ModuleReference } from '@concordium/web-sdk';
import { testnetClient } from '../../facilitator/src/chain.ts';
import { GrpcLedger, LEDGER_MODULES, parseLedgerAddress, type LedgerVersion } from '../../facilitator/src/ledger.ts';
import { TESTNET } from '../../facilitator/src/networks.ts';

export const CCDSCAN = 'https://api-ccdscan.testnet.concordium.com/api/graphql';
export const REGISTRY = TESTNET.cis8004;
/** The ledger the explorer opens on by default: the 0.2.0 instance verified on testnet on 7 Dec (D-032). */
export const DEFAULT_LEDGER = process.env.TAB_LEDGER ?? '13275,0';

let node: ReturnType<typeof testnetClient> | null = null;
export const grpc = () => (node ??= testnetClient(15_000));

/** A GrpcLedger for reads only. The operator account is never used: no write method is called. */
export const ledgerReader = (address: string) => new GrpcLedger(grpc(), address, { address: '4AvqJr4hpzQBnmJtP5xyfiHnTsqtqoqLmHBtpXRk6Qj6NHTGi4', signKey: '00'.repeat(32) });

export const json = (x: unknown) => JSON.stringify(x, (_, v) => (typeof v === 'bigint' ? v.toString() : v));

export type Handler = (q: URLSearchParams) => Promise<{ status?: number; body: unknown; cache?: number }>;

/** Wrap a handler for Vercel's Node runtime (plain node:http request and response). */
export function route(h: Handler) {
  return async (req: IncomingMessage, res: ServerResponse) => {
    const q = new URL(req.url ?? '/', 'http://local').searchParams;
    let status = 200, body: unknown, cache = 15;
    try {
      const r = await h(q);
      status = r.status ?? 200; body = r.body; cache = r.cache ?? 15;
    } catch (e) {
      status = e instanceof BadRequest ? 400 : 502;
      body = { error: e instanceof BadRequest ? 'bad_request' : 'upstream_failed', message: String((e as Error).message ?? e) };
      cache = 0;
    }
    res.writeHead(status, {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': cache ? `public, s-maxage=${cache}, stale-while-revalidate=60` : 'no-store',
      'access-control-allow-origin': '*',
    });
    res.end(json(body));
  };
}

export class BadRequest extends Error {}

export function ledgerParam(q: URLSearchParams): string {
  const a = q.get('ledger') ?? q.get('address') ?? DEFAULT_LEDGER;
  try { parseLedgerAddress(a); } catch { throw new BadRequest('ledger must be "<index>,<subindex>"'); }
  return a;
}

export async function ccdscan(query: string): Promise<any> {
  const r = await fetch(CCDSCAN, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ query }), signal: AbortSignal.timeout(20_000) });
  const d: any = await r.json();
  if (d.errors?.length) throw new Error(`CCDScan: ${d.errors[0].message}`);
  return d.data;
}

/** The ledger's module and version, read from the chain. */
export async function ledgerVersion(address: string): Promise<{ moduleRef: string; version: LedgerVersion | null; name: string }> {
  const a = parseLedgerAddress(address);
  const info: any = await grpc().getInstanceInfo(ContractAddress.create(a.index, a.subindex));
  const hex = ModuleReference.toHexString(info.sourceModule);
  return { moduleRef: hex, version: LEDGER_MODULES[hex] ?? null, name: String(info.name?.value ?? info.name) };
}
