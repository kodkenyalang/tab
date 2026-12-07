// D-013 on TESTNET, read-only: does the chain let an account transact after every one of its identity
// credentials has passed validTo? The original probe (d013_lapsed_probe.mjs) needs the `lapsed`
// account's key, which is not available to the session of 7 Dec. This asks the chain instead: page
// back through recent transactions (CCDScan GraphQL, newest first), and for each distinct sender read
// its credentials *in the block of its transaction* over gRPC. A finalized, successful transaction
// whose sender had no unexpired credential answers the question. Sends nothing; every loop has a
// limit, and gRPC calls are spaced and retried on 429 (the public node rate-limits a block walk).
//
//   node d013_chain_scan.mjs [--pages 60] [--want 3]
//
// Ends with a RESULT line:
//   "expired senders transact": found finalized transactions from accounts whose credentials had all
//                               expired (our gate is stricter than the chain; settle-by check is policy)
//   "none found":               no such sender in the scanned range (inconclusive, says how far it looked)
import { AccountAddress, BlockHash } from '@concordium/web-sdk';
import { ConcordiumGRPCNodeClient, credentials } from '@concordium/web-sdk/nodejs';

const arg = (k, d) => { const i = process.argv.indexOf(k); return i > 0 ? Number(process.argv[i + 1]) : d; };
const PAGES = arg('--pages', 60);
const WANT = arg('--want', 3);
const CCDSCAN = 'https://api-ccdscan.testnet.concordium.com/api/graphql';
const node = new ConcordiumGRPCNodeClient('grpc.testnet.concordium.com', 20000, credentials.createSsl(), { timeout: 30000 });
const j = (x) => JSON.stringify(x, (k, v) => (typeof v === 'bigint' ? v.toString() : v));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const t0 = Date.now();
const DEADLINE = t0 + 8 * 60_000;
async function polite(fn) {
  for (let i = 0; ; i++) {
    try { await sleep(150); return await fn(); } catch (e) {
      if (!/429/.test(e.message) || i >= 5) throw e;
      await sleep(2000 * 2 ** i);
    }
  }
}
async function page(after) {
  const q = `query($after: String) { transactions(first: 50, after: $after) { pageInfo { hasNextPage endCursor }
    nodes { transactionHash senderAccountAddress { asString } block { blockHash blockHeight blockSlotTime } result { __typename } } } }`;
  const r = await fetch(CCDSCAN, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ query: q, variables: { after } }), signal: AbortSignal.timeout(30_000) });
  const b = await r.json();
  if (b.errors) throw new Error(j(b.errors));
  return b.data.transactions;
}
const month = (iso) => iso.slice(0, 7).replace('-', '');
const found = [];
const seen = new Set();
let pages = 0, txs = 0, cursor = null, oldest = null;
while (pages < PAGES && found.length < WANT && Date.now() < DEADLINE) {
  const p = await page(cursor);
  pages++;
  for (const t of p.nodes) {
    txs++;
    oldest = t.block.blockSlotTime;
    const sender = t.senderAccountAddress?.asString;
    if (!sender || seen.has(sender) || t.result.__typename !== 'Success') continue;
    seen.add(sender);
    const acc = await polite(() => node.getAccountInfo(AccountAddress.fromBase58(sender), BlockHash.fromHexString(t.block.blockHash)));
    const validTos = Object.values(acc.accountCredentials).map((c) => String(c.value.contents.policy?.validTo ?? ''));
    const blockMonth = month(t.block.blockSlotTime);
    if (validTos.length && validTos.every((v) => v && v < blockMonth)) {
      const rec = { tx: t.transactionHash, sender, validTos, height: t.block.blockHeight, slotTime: t.block.blockSlotTime };
      found.push(rec);
      console.log('FOUND', j(rec));
    }
    if (found.length >= WANT || Date.now() > DEADLINE) break;
  }
  console.log(`page ${pages}: ${txs} transactions, ${seen.size} senders checked, back to ${oldest}, ${found.length} found`);
  if (!p.pageInfo.hasNextPage) break;
  cursor = p.pageInfo.endCursor;
}
if (found.length) console.log(`RESULT expired senders transact: ${found.length} finalized successful transaction(s) from accounts whose credentials had all expired; first ${found[0].tx} (validTo ${found[0].validTos.join(',')}, block ${found[0].slotTime})`);
else console.log(`RESULT none found: ${txs} transactions back to ${oldest}, ${seen.size} senders: inconclusive`);
process.exit(0);
