// Genchi genbutsu for D-005, D-015, D-016: one real tab traced end to end on TESTNET.
// Product logic comes from ../facilitator/src; this script only wires it to real keys and the chain.
//   node d005_d015_d016_trace.mjs            full trace (sends one testnet transfer agent -> seller)
//   node d005_d015_d016_trace.mjs --dry      everything except the transfer
import { ExactConcordiumScheme as Client } from '@x402/concordium/exact/client';
import { ExactConcordiumScheme as Facilitator } from '@x402/concordium/exact/facilitator';
import { CONCORDIUM_TESTNET_CAIP2, getConcordiumGrpcUrl, parseGrpcUrl, toConcordiumFacilitatorSigner } from '@x402/concordium';
import { buildBasicAccountSigner, AccountAddress, TransactionHash } from '@concordium/web-sdk';
import { ConcordiumGRPCNodeClient, credentials } from '@concordium/web-sdk/nodejs';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { atomic } from '../facilitator/src/amount.ts';
import { testnetClient, fetchAccountKeys, fetchFeeRates } from '../facilitator/src/chain.ts';
import { signVoucher, verifyVoucher, applyVoucher, toWire, voucherMessage } from '../facilitator/src/voucher.ts';
import { quoteFee, decideSettlement, assertLimitCoversMinimum } from '../facilitator/src/settlement.ts';
import * as D from '../facilitator/src/dunning.ts';

const dry = process.argv.includes('--dry');
const j = (x) => JSON.stringify(x, (k, v) => (typeof v === 'bigint' ? v.toString() : v));
const log = (...a) => console.log(new Date().toISOString().slice(11, 23), ...a);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const acc = (n) => JSON.parse(fs.readFileSync(new URL(`.secrets/${n}.account.json`, import.meta.url), 'utf8'));
const sponsor = acc('sponsor'), seller = acc('seller'), agent = acc('agent'), lapsed = acc('lapsed');
const network = CONCORDIUM_TESTNET_CAIP2;
const [host, port] = parseGrpcUrl(getConcordiumGrpcUrl(network));
const node = new ConcordiumGRPCNodeClient(host, port, credentials.createSsl(), { timeout: 30000 });
const fnode = testnetClient(30000); // the facilitator's own client, for product-code reads
const bal = async (a) => { const i = await node.getAccountInfo(AccountAddress.fromBase58(a)); return BigInt(i.accountAmount.microCcdAmount ?? i.accountAmount); };

// ---------- D-015: fee and minimum from live chain parameters ----------
const rates = await fetchFeeRates(fnode);
const quote = quoteFee(rates);
log('D-015 rates', j(rates));
log('D-015 quote', j(quote), `=> fee ${Number(quote.fee) / 1e6} CCD, minimum settlement ${Number(quote.minSettle) / 1e6} CCD`);

// ---------- D-005: nonce floor (why 8 zero bytes can never be a transaction) ----------
const fresh = await node.getNextAccountNonce(AccountAddress.fromBase58(lapsed.address));
log('D-005 next nonce of an account that never sent a transaction:', fresh.nonce.toString(), '(so nonce 0 is never valid)');

// ---------- open a tab ----------
const CALLS = 300;
const price = atomic((quote.minSettle * 102n) / 100n / BigInt(CALLS) + 1n);
const limit = atomic(price * BigInt(CALLS + 5)); // head-room so the fault cases below reach the signature check
assertLimitCoversMinimum(limit, quote);
const terms = { network, tabId: crypto.randomBytes(16).toString('hex'), agent: agent.address, payTo: seller.address, asset: 'CCD', limit };
log('tab', j(terms), 'price per call', price.toString());
try { assertLimitCoversMinimum(atomic(quote.minSettle - 1n), quote); log('FAIL: small limit accepted'); } catch (e) { log('D-015 limit below minimum refused at open:', e.message); }

// ---------- D-005: 300 vouchers signed with the real agent key, verified against keys read from chain ----------
const agentKeys = await fetchAccountKeys(fnode, agent.address);
log('D-005 agent keys from chain', j(agentKeys.accountCredentials[0].value.contents.credentialPublicKeys), 'threshold', agentKeys.accountThreshold);
const agentSigner = buildBasicAccountSigner(agent.signKey);
const now = () => Math.floor(Date.now() / 1000);
const mk = (seq, total, over = {}) => ({ network, tabId: terms.tabId, agent: agent.address, payTo: seller.address, asset: 'CCD', seq, cumulativeAmount: atomic(total), expiry: now() + 3600, ...over });
let progress = { latest: null };
const offer = async (sv, keys = agentKeys) => { const v = await verifyVoucher(sv, terms, progress, keys, { now: now(), price }); progress = applyVoucher(progress, sv, v); return v; };
const t0 = Date.now();
let kept = null;
for (let seq = 1; seq <= CALLS; seq++) {
  const sv = await signVoucher(mk(seq, price * BigInt(seq)), agentSigner);
  const v = await offer(sv);
  if (!v.ok) { log('FAIL voucher', seq, j(v)); process.exit(1); }
  if (seq === 150) kept = sv;
}
log(`D-005 ${CALLS} vouchers signed and verified in ${Date.now() - t0} ms; running total`, progress.latest.voucher.cumulativeAmount.toString(), 'limit', limit.toString());
log('D-005 signed text of the last voucher:\n' + voucherMessage(progress.latest.voucher));
log('D-005 wire form', j(toWire(progress.latest)));

// faults, one at a time (chaos set from AGENT.md §7)
const total = () => progress.latest.voucher.cumulativeAmount;
const before = total();
const fault = async (name, sv, keys) => { const v = await offer(sv, keys); log(`D-005 fault: ${name} ->`, v.ok ? `ok applied=${v.applied}` : v.reason, '| total unchanged:', total() === before); };
await fault('exact duplicate of latest', progress.latest);
await fault('out-of-order (seq 150 replayed)', kept);
await fault('same seq, different amount', await signVoucher(mk(CALLS, before - 1n), agentSigner));
await fault('above the limit', await signVoucher(mk(CALLS + 1, limit + price), agentSigner));
await fault('signed by another account key (seller)', await signVoucher(mk(CALLS + 1, before + price), buildBasicAccountSigner(seller.signKey)));
{ const sv = await signVoucher(mk(CALLS + 1, before + price), agentSigner); await fault('amount edited after signing', { ...sv, voucher: { ...sv.voucher, cumulativeAmount: atomic(before + 2n * price) } }); }
await fault('verified against the wrong account (seller keys)', progress.latest, await fetchAccountKeys(fnode, seller.address));
await fault('expired', await signVoucher(mk(CALLS + 1, before + price, { expiry: now() - 1 }), agentSigner));
{ // a voucher signature offered as a transaction signature is a different digest; shown by construction in the unit test.
  const other = { ...terms, tabId: crypto.randomBytes(16).toString('hex') };
  const moved = { ...progress.latest, voucher: { ...progress.latest.voucher, tabId: other.tabId } };
  const v = await verifyVoucher(moved, other, { latest: null }, agentKeys, { now: now(), price });
  log('D-005 fault: signature reused on another tab ->', v.ok ? 'ok' : v.reason);
}

// a long-lived signed voucher for the keyless live test (signatures are public material)
const fixture = await signVoucher({ network, tabId: '7ab00000000000000000000000000001', agent: agent.address, payTo: seller.address, asset: 'CCD', seq: 1, cumulativeAmount: atomic(1000n), expiry: 4102444800 }, agentSigner);
fs.writeFileSync(new URL('../facilitator/test/fixtures.voucher.testnet.json', import.meta.url), JSON.stringify({ _note: 'Voucher signed 2026-11-14 with the real testnet agent account key by spikes/d005_d015_d016_trace.mjs. Public material: a signature, no key.', ...toWire(fixture) }, null, 2) + '\n');

// ---------- D-015: what to do with small tabs ----------
log('D-015 decide: 300-call tab, period end ->', j(decideSettlement(total(), quote, false)));
log('D-015 decide: 30 calls, period end   ->', j(decideSettlement(atomic(price * 30n), quote, false)));
log('D-015 decide: 30 calls, tab closing  ->', j(decideSettlement(atomic(price * 30n), quote, true)));
log('D-015 decide: 1 call, tab closing    ->', j(decideSettlement(price, quote, true)));

// ---------- D-016: dunning on a real clock, compressed policy ----------
const policy = { graceMs: 90_000, retryOffsetsMs: [0, 15_000, 40_000] };
D.assertDunningPolicy(policy);
log('D-016 policy', j(policy));

async function run(name, { agentBackAtAttempt }) {
  let s = D.startDunning(Date.now() + 3000);
  log(`D-016 [${name}] due in 3 s; accepts new vouchers now:`, D.acceptsNewVouchers(s, Date.now(), policy));
  for (;;) {
    const a = D.nextAction(s, Date.now(), policy);
    if (a.type === 'wait') { await sleep(Math.max(0, a.until - Date.now())); continue; }
    if (a.type === 'done') break;
    if (a.type === 'record_delinquency') {
      s = D.onDelinquencyRecorded(s, Date.now(), policy);
      log(`D-016 [${name}] grace over -> delinquent (${a.kind}) after ${s.attempts} requests. On-chain record waits for the tab-ledger contract.`);
      continue;
    }
    if (a.type === 'request_settlement') {
      const online = agentBackAtAttempt !== null && a.attempt >= agentBackAtAttempt;
      log(`D-016 [${name}] request ${a.attempt}: phase ${D.phaseOf(s, Date.now(), policy)}, new vouchers accepted: ${D.acceptsNewVouchers(s, Date.now(), policy)}, agent ${online ? 'ONLINE' : 'offline (no answer)'}`);
      s = D.onRequestSent(s, Date.now(), policy);
      if (!online) continue;
      s = D.onAgentSeen(s, Date.now());
      const d = decideSettlement(total(), quote, false);
      if (d.action !== 'settle') { log('unexpected decision', j(d)); process.exit(1); }
      if (dry) { log(`D-016 [${name}] --dry: would settle`, d.amount.toString()); break; }
      // The agent signs now, at settlement time (D-004), through the upstream exact scheme.
      const fac = new Facilitator({ signer: toConcordiumFacilitatorSigner(sponsor.address, sponsor.signKey, { host, port, useTls: true, network }) });
      const requirements = { scheme: 'exact', network, amount: d.amount.toString(), asset: 'CCD', payTo: seller.address, maxTimeoutSeconds: 300, extra: { ...(fac.getExtra(network) ?? {}), feePayer: sponsor.address } };
      const client = new Client({ accountAddress: AccountAddress.fromBase58(agent.address), signer: agentSigner });
      const b0 = { agent: await bal(agent.address), seller: await bal(seller.address), sponsor: await bal(sponsor.address) };
      const payload = { ...(await client.createPaymentPayload(2, requirements)), accepted: requirements };
      const ver = await fac.verify(payload, requirements);
      log(`D-016 [${name}] agent signed settlement of ${d.amount} µCCD; verify`, j(ver));
      const ts = Date.now();
      const res = await fac.settle(payload, requirements);
      log(`D-016 [${name}] settle`, j(res), 'ms', Date.now() - ts);
      if (!res.success) { log('settle failed'); process.exit(1); }
      s = D.onSubmitted(s, res.transaction, ts);
      const st = await node.getBlockItemStatus(TransactionHash.fromHexString(res.transaction));
      log(`D-016 [${name}] chain status`, st.status, 'energy', j(st.outcome?.summary?.energyCost), 'sponsor', j(st.outcome?.summary?.sponsor), 'transfer', j(st.outcome?.summary?.transfer));
      if (st.status !== 'finalized') { log('not final'); process.exit(1); }
      s = D.onFinalized(s, res.transaction, Date.now());
      const b1 = { agent: await bal(agent.address), seller: await bal(seller.address), sponsor: await bal(sponsor.address) };
      for (const k of Object.keys(b0)) log(`D-016 [${name}] delta`, k, (b1[k] - b0[k]).toString(), 'µCCD');
      const paid = b0.sponsor - b1.sponsor;
      log(`D-015 actual fee ${paid} µCCD vs quoted ${quote.fee} µCCD; fee share of this settlement ${(Number(paid) * 100 / Number(d.amount)).toFixed(2)}% (quoted ${Number(d.feeShareBps) / 100}%)`);
      log(`D-016 [${name}] settled ${(s.outcome.at - s.dueAt) / 1000} s after due, inside the ${policy.graceMs / 1000} s grace; outcome`, j(s.outcome), 'lastSeenAt set:', s.lastSeenAt !== null);
    }
  }
  return s;
}
// Run both tabs side by side: one agent comes back for the third request, one never does.
const [late, gone] = await Promise.all([run('late agent', { agentBackAtAttempt: 3 }), run('absent agent', { agentBackAtAttempt: null })]);
log('RESULT late agent  ->', j(late.outcome ?? 'dry'));
log('RESULT absent agent ->', j(gone.outcome));
process.exit(0);
