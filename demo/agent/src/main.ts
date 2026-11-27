// Demo agent: makes N paid calls to the demo seller on one tab, then settles with one sponsored
// transfer. A second run with an agent the registry does not vouch for shows the refusal: no tab,
// a plain 402, pay per call instead.
//
//   AGENT_KEY       JSON file {address, signKey} of the agent account   (default ../../spikes/.secrets/agent.account.json)
//   AGENT_TOKEN     the agent's CIS-8004 token id                        (required)
//   SELLER_URL      default http://127.0.0.1:4030
//   TAB_FACILITATOR default http://127.0.0.1:4020
//   CALLS           default 300;  LIMIT µCCD, default 400000000 (400 CCD)
import fs from 'node:fs';
import { TabClient, TabClientError, tabFetch } from '../../../packages/client/src/client.ts';

export type RunResult = { calls: number; paid: number; refused: { status: number; reason?: string } | null; total: bigint; settlement: { transaction: string | null; state: string } | null; tabId: string | null };

/** The demo loop, separate from main so the end-to-end test drives the same code. */
export async function runAgent(client: TabClient, seller: string, calls: number, open: { limit: string; dueInSeconds?: number; graceSeconds?: number }, log: (l: string) => void = () => {}): Promise<RunResult> {
  let paid = 0;
  const symbols = ['CCD', 'BTC', 'ETH', 'EUR', 'USD'];
  for (let i = 0; i < calls; i++) {
    let r: Response;
    try {
      r = await tabFetch(client, `${seller}/quote?symbol=${symbols[i % symbols.length]}`, {}, open);
    } catch (e) {
      if (e instanceof TabClientError) {
        log(`no tab: ${e.code}: ${e.body?.message ?? ''}`);
        return { calls: i, paid, refused: { status: e.status, reason: e.code }, total: client.total, settlement: null, tabId: client.tabId };
      }
      throw e;
    }
    if (r.status === 200) { paid++; continue; }
    const b: any = await r.json().catch(() => ({}));
    log(`call ${i + 1}: ${r.status} ${b.reason ?? b.error ?? ''}`);
    if (r.status === 402) return { calls: i + 1, paid, refused: { status: 402, reason: b.reason ?? b.error }, total: client.total, settlement: null, tabId: client.tabId };
    await client.sync(); // a failed call is not settled by the seller, so it is not owed
  }
  log(`${paid} paid calls on tab ${client.tabId}, running total ${client.total} µCCD; settling`);
  const settlement = await client.settle();
  return { calls, paid, refused: null, total: client.total, settlement, tabId: client.tabId };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const keyFile = process.env.AGENT_KEY ?? new URL('../../../spikes/.secrets/agent.account.json', import.meta.url).pathname;
  const agent = JSON.parse(fs.readFileSync(keyFile, 'utf8'));
  const token = process.env.AGENT_TOKEN ?? (console.error('AGENT_TOKEN is required (spikes/register_agent.mjs)'), process.exit(2));
  const client = new TabClient({ facilitator: process.env.TAB_FACILITATOR ?? 'http://127.0.0.1:4020', agent: { address: agent.address, signKey: agent.signKey }, agentTokenId: token });
  const t0 = Date.now();
  const r = await runAgent(client, process.env.SELLER_URL ?? 'http://127.0.0.1:4030', Number(process.env.CALLS ?? 300), { limit: process.env.LIMIT ?? '400000000', dueInSeconds: 3600 }, (l) => console.log(l));
  console.log(JSON.stringify({ ...r, total: r.total.toString(), seconds: (Date.now() - t0) / 1000 }, null, 2));
  if (r.settlement?.transaction) console.log(`https://testnet.ccdscan.io/?dcount=1&dentity=transaction&dhash=${r.settlement.transaction}`);
}
