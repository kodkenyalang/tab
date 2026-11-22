// Genchi genbutsu for the walking skeleton (D-024, D-022) on TESTNET: the facilitator runs as a real
// process (facilitator/src/main.ts) and this script talks to it over HTTP only, as the agent and the
// seller would. It kills and restarts the facilitator at chosen points.
//
//   Tab A (normal path): open, 300 vouchers through POST /verify, faults, kill -9 mid-stream and
//         restart, settle with one sponsored transfer while the facilitator is made to die right
//         after submitting, restart, and check the startup recovery finalized it. Ledger writes: openTab only.
//   Tab B (default path): open with a 60 s period and 60 s grace, three vouchers, the agent never
//         settles. The scheduler asks, then records the latest voucher and markDelinquent on chain.
//   An owner whose identity ends before the tab would be settled is refused credit.
//
//   node d024_service_testnet.mjs          about 2½ minutes; sends 2 openTab, 1 transfer, 1 recordVoucher, 1 markDelinquent
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { ExactConcordiumScheme as ExactClient } from '@x402/concordium/exact/client';
import { AccountAddress, TransactionHash, buildBasicAccountSigner } from '@concordium/web-sdk';
import { ConcordiumGRPCNodeClient, credentials } from '@concordium/web-sdk/nodejs';
import { atomic } from '../facilitator/src/amount.ts';
import { testnetClient } from '../facilitator/src/chain.ts';
import { GrpcLedger } from '../facilitator/src/ledger.ts';
import { TESTNET } from '../facilitator/src/networks.ts';
import { signVoucher, toWire } from '../facilitator/src/voucher.ts';

const LEDGER = '13057,0';
const PORT = 4022;
const BASE = `http://127.0.0.1:${PORT}`;
const RUN = new URL('.run/', import.meta.url);
fs.mkdirSync(RUN, { recursive: true });
const DB = new URL(`d024-${Date.now()}.db`, RUN).pathname;
const FLOG = new URL('d024-facilitator.log', RUN).pathname;
fs.writeFileSync(FLOG, '');

const j = (x) => JSON.stringify(x, (k, v) => (typeof v === 'bigint' ? v.toString() : v));
const t0 = Date.now();
const log = (...a) => console.log(`${new Date().toISOString().slice(11, 23)} +${((Date.now() - t0) / 1000).toFixed(1)}s`, ...a);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const acc = (n) => JSON.parse(fs.readFileSync(new URL(`.secrets/${n}.account.json`, import.meta.url), 'utf8'));
const agent = acc('agent'), seller = acc('seller'), sponsor = acc('sponsor'), deployer = acc('deployer'), lapsed = acc('lapsed');
const node = new ConcordiumGRPCNodeClient(TESTNET.grpcHost, TESTNET.grpcPort, credentials.createSsl(), { timeout: 30000 });
const ledgerView = new GrpcLedger(testnetClient(30000), LEDGER, deployer); // reads only
const bal = async (a) => (await node.getAccountInfo(AccountAddress.fromBase58(a))).accountAmount.microCcdAmount;
const agentSigner = buildBasicAccountSigner(agent.signKey);
const checks = [];
const expect = (label, got, want) => {
  const ok = j(got) === j(want);
  checks.push({ label, ok, got });
  log(`${ok ? 'PASS' : 'FAIL'} ${label}: ${j(got)}${ok ? '' : `  (expected ${j(want)})`}`);
};

// ---------- the facilitator as a child process ----------
let proc = null;
function start(extraEnv = {}) {
  const env = {
    ...process.env, TAB_LEDGER: LEDGER, TAB_PORT: String(PORT), TAB_DB: DB, TAB_TICK_MS: '2000',
    TAB_OPERATOR_KEY: new URL('.secrets/deployer.account.json', import.meta.url).pathname,
    TAB_SPONSOR_KEY: new URL('.secrets/sponsor.account.json', import.meta.url).pathname,
    ...extraEnv,
  };
  proc = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', 'src/main.ts'], { cwd: new URL('../facilitator/', import.meta.url).pathname, env });
  const p = proc;
  p.exited = new Promise((r) => p.on('exit', (code, sig) => r({ code, sig })));
  const out = (s) => { fs.appendFileSync(FLOG, s); for (const line of String(s).split('\n').filter(Boolean)) if (!/ (POST \/verify|GET \/tabs\/\w+ )200/.test(line)) console.log('   [facilitator]', line); };
  p.stdout.on('data', out);
  p.stderr.on('data', out);
  return new Promise((resolve, reject) => {
    const on = (d) => { if (String(d).includes('tab facilitator on')) { p.stdout.off('data', on); resolve(p); } };
    p.stdout.on('data', on);
    p.exited.then((e) => reject(new Error(`facilitator exited during startup ${j(e)}`)));
  });
}
async function kill(signal = 'SIGKILL') { const p = proc; p.kill(signal); const e = await p.exited; log(`facilitator stopped ${j(e)}`); }

async function http(method, path, body) {
  const r = await fetch(BASE + path, { method, headers: { 'content-type': 'application/json' }, body: body === undefined ? undefined : j(body) });
  return { status: r.status, body: await r.json() };
}
const verifyCall = (tabId, price, sv) => http('POST', '/verify', {
  paymentPayload: { x402Version: 2, scheme: 'batch-settlement', network: TESTNET.caip2, payload: toWire(sv) },
  paymentRequirements: { scheme: 'batch-settlement', network: TESTNET.caip2, amount: price.toString(), asset: 'CCD', payTo: seller.address, extra: { tabId } },
});
const sign = (tpl, seq, total, over = {}) => {
  const { minExpiry, ...base } = tpl;
  return signVoucher({ ...base, seq, cumulativeAmount: atomic(BigInt(total)), expiry: minExpiry, ...over }, agentSigner);
};

// ======================================================================
await start();
const supported = await http('GET', '/supported');
log('GET /supported', j(supported.body.kinds[0]));

// ---------- read-only first: what does the node say for an unknown transaction hash? ----------
try { await node.getBlockItemStatus(TransactionHash.fromHexString('00'.repeat(32))); log('unknown hash: no error'); }
catch (e) { log('unknown hash ->', e.code, String(e.message).slice(0, 80)); }

// ---------- ineligible owner ----------
const refused = await http('POST', '/tabs', { agent: lapsed.address, payTo: seller.address, limit: '300000000', dueInSeconds: 10 * 86400 });
expect('owner whose identity ends before settlement is refused', [refused.status, refused.body.error, refused.body.reasons], [403, 'owner_not_eligible', ['credential_expires_before_settlement', 'not_enough_valid_credentials']]);

// ---------- open both tabs ----------
const minSettle = BigInt((await http('POST', '/tabs', { agent: agent.address, payTo: seller.address, limit: '1' })).body.minSettle);
const CALLS = 300;
const price = (minSettle + BigInt(CALLS) - 1n) / BigInt(CALLS);
const limitA = price * BigInt(CALLS) * 2n;
log(`minimum settlement today ${minSettle} µCCD; price per call ${price} µCCD; tab A limit ${limitA}`);

let tOpen = Date.now();
const openB = await http('POST', '/tabs', { agent: agent.address, payTo: seller.address, limit: limitA.toString(), dueInSeconds: 60, graceSeconds: 60, openKey: `d024-b-${t0}` });
log('POST /tabs (B)', openB.status, `${Date.now() - tOpen} ms`, 'openTx', openB.body.tab?.openTx, openB.body.error ?? '');
if (openB.status !== 201) process.exit(1);
const B = openB.body;
const retryB = await http('POST', '/tabs', { agent: agent.address, payTo: seller.address, limit: limitA.toString(), dueInSeconds: 60, graceSeconds: 60, openKey: `d024-b-${t0}` });
expect('repeating an open with the same openKey returns the same tab', [retryB.status, retryB.body.tab.tabId], [200, B.tab.tabId]);
for (let i = 1; i <= 3; i++) {
  const r = await verifyCall(B.tab.tabId, price * 10n, await sign(B.voucherTemplate, i, price * 10n * BigInt(i)));
  if (r.status !== 200) { log('tab B voucher refused', j(r.body)); process.exit(1); }
}
log(`tab B: 3 vouchers, total ${price * 30n} µCCD; due at ${B.tab.dueAt}, grace ${B.tab.graceSeconds} s; the agent will not settle`);

tOpen = Date.now();
const openA = await http('POST', '/tabs', { agent: agent.address, payTo: seller.address, limit: limitA.toString(), dueInSeconds: 86400 });
log('POST /tabs (A)', openA.status, `${Date.now() - tOpen} ms`, 'openTx', openA.body.tab?.openTx);
const A = openA.body;
const tA = A.tab.tabId;
log('voucher template A', j(A.voucherTemplate));
expect('tab A on chain right after open: seq 0, limit as agreed', await ledgerView.viewTab(tA).then((t) => [t.seq, t.limit, t.dueAt === BigInt(A.tab.dueAt)]), [0n, limitA, true]);

// ---------- 300 vouchers, with a kill -9 at 150 ----------
let seq = 0, total = 0n;
const signed = [];
for (let i = 1; i <= CALLS; i++) signed.push(await sign(A.voucherTemplate, i, price * BigInt(i)));
let tv = Date.now();
for (let i = 1; i <= 150; i++) {
  const r = await verifyCall(tA, price, signed[i - 1]);
  if (r.status !== 200) { log('refused', i, j(r.body)); process.exit(1); }
  seq = i; total = price * BigInt(i);
}
log(`150 vouchers accepted over HTTP in ${Date.now() - tv} ms`);
await kill('SIGKILL');
await start();
const afterKill = await http('GET', `/tabs/${tA}`);
expect('after kill -9 and restart the tab is intact', [afterKill.body.status, afterKill.body.seq, afterKill.body.cumulativeAmount], ['open', 150, (price * 150n).toString()]);
tv = Date.now();
for (let i = 151; i <= CALLS; i++) {
  const r = await verifyCall(tA, price, signed[i - 1]);
  if (r.status !== 200) { log('refused', i, j(r.body)); process.exit(1); }
  seq = i; total = price * BigInt(i);
}
log(`150 more vouchers in ${Date.now() - tv} ms; total ${total} µCCD`);

// ---------- faults over HTTP ----------
const fault = async (label, sv, want, p = price) => {
  const r = await verifyCall(tA, p, sv);
  expect(`fault: ${label}`, [r.status, r.body.invalidReason ?? (r.body.applied === false ? 'duplicate_accepted' : 'applied')], want);
};
await fault('exact duplicate of the latest voucher', signed[CALLS - 1], [200, 'duplicate_accepted']);
await fault('older voucher replayed', signed[10], [402, 'voucher_stale']);
await fault('expiry before due + grace + margin', await sign(A.voucherTemplate, CALLS + 1, total + price, { expiry: A.voucherTemplate.minExpiry - 1 }), [402, 'voucher_expiry_too_soon']);
await fault('above the limit', await sign(A.voucherTemplate, CALLS + 1, limitA + 1n), [402, 'tab_exhausted']);
await fault('amount raised after signing', { ...signed[CALLS - 1], voucher: { ...signed[CALLS - 1].voucher, seq: CALLS + 1, cumulativeAmount: atomic(total + price) } }, [402, 'invalid_signature']);
await fault('signed by the seller key', await signVoucher({ ...signed[0].voucher, seq: CALLS + 1, cumulativeAmount: atomic(total + price) }, buildBasicAccountSigner(seller.signKey)), [402, 'invalid_signature']);
await fault('signed for another ledger', await sign({ ...A.voucherTemplate, ledger: '13058,0' }, CALLS + 1, total + price), [402, 'wrong_ledger']);
await fault("voucher for tab B sent as tab A's", await sign(B.voucherTemplate, 4, price * 40n), [402, 'wrong_tab']);
expect('total unchanged by the faults', (await http('GET', `/tabs/${tA}`)).body.cumulativeAmount, total.toString());

// ---------- settle, with the facilitator dying right after submit ----------
const info = await http('GET', `/tabs/${tA}/settlement`);
log('GET settlement', j({ required: info.body.required, decision: info.body.decision, req: info.body.paymentRequirements }));
const req = info.body.paymentRequirements;
const client = new ExactClient({ accountAddress: AccountAddress.fromBase58(agent.address), signer: agentSigner });
const paymentPayload = { ...(await client.createPaymentPayload(2, req)), accepted: req };
const b0 = { agent: await bal(agent.address), seller: await bal(seller.address), sponsor: await bal(sponsor.address) };

await kill('SIGTERM');
await start({ TAB_CHAOS: 'exit_after_submit' });
const tS = Date.now();
const died = await http('POST', '/settle', { tabId: tA, paymentPayload }).then((r) => `answered ${r.status}`, (e) => `no answer (${e.cause?.code ?? e.message})`);
// If the chaos hook never fires the process stays up; fail the check instead of waiting forever.
const ex = await Promise.race([proc.exited, sleep(60000).then(() => ({ code: 'still_running' }))]);
if (ex.code === 'still_running') await kill('SIGTERM');
log(`POST /settle -> ${died}; facilitator exit ${j(ex)}`);
expect('chaos: the facilitator died after submitting, before answering', [died.startsWith('no answer'), ex.code], [true, 137]);
const midDb = await import('node:sqlite').then(({ DatabaseSync }) => {
  const db = new DatabaseSync(DB, { readOnly: true });
  const r = JSON.parse(db.prepare('SELECT record FROM tabs WHERE tab_id = ?').get(tA).record);
  db.close();
  return r;
});
log('state on disk while down', j({ status: midDb.status, settlement: { state: midDb.settlement.state, txHash: midDb.settlement.txHash } }));
expect('write-ahead: the hash was on disk before the process died', [midDb.status, midDb.settlement.state, /^[0-9a-f]{64}$/.test(midDb.settlement.txHash)], ['settling', 'submitted', true]);
const txHash = midDb.settlement.txHash;

await start(); // startup tick reconciles from the chain
let sA;
for (let i = 0; i < 30; i++) { sA = (await http('GET', `/tabs/${tA}`)).body; if (sA.status !== 'settling') break; await sleep(2000); }
log(`after restart: ${sA.status} ${(Date.now() - tS) / 1000} s after POST /settle`);
expect('recovered from the chain: settled with the precomputed hash', [sA.status, sA.settled, sA.settlement.txHash], ['settled', total.toString(), txHash]);
const st = await node.getBlockItemStatus(TransactionHash.fromHexString(txHash));
const sum = st.outcome?.summary;
log('chain status', st.status, 'type', sum?.transactionType, 'energy', j(sum?.energyCost), 'sponsor', j(sum?.sponsor), 'amount', j(sum?.transfer?.amount));
const b1 = { agent: await bal(agent.address), seller: await bal(seller.address), sponsor: await bal(sponsor.address) };
const delta = Object.fromEntries(Object.keys(b0).map((k) => [k, b1[k] - b0[k]]));
log('balance deltas µCCD', j(delta));
expect('one transfer: agent paid the total, seller got it, sponsor paid the fee', [delta.agent, delta.seller, delta.sponsor < 0n], [-total, total, true]);
const again = await http('POST', '/settle', { tabId: tA, paymentPayload });
expect('repeating POST /settle returns the same transaction, sends nothing', [again.status, again.body.transaction], [200, txHash]);
expect('D-024: tab A settled in time, nothing on the ledger but openTab', await ledgerView.viewTab(tA).then((t) => [t.seq, t.cumulativeAmount, t.settledAmount]), [0n, 0n, 0n]);
const after = await http('POST', '/verify', {
  paymentPayload: { payload: toWire(await sign(A.voucherTemplate, CALLS + 1, total + price)) }, paymentRequirements: { amount: price.toString(), extra: { tabId: tA } },
});
expect('a settled tab takes no more vouchers', [after.status, after.body.invalidReason], [402, 'tab_not_open']);

// ---------- tab B: wait for the scheduler to record delinquency ----------
let sB;
for (let i = 0; i < 120; i++) { sB = (await http('GET', `/tabs/${B.tab.tabId}`)).body; if (sB.status === 'delinquent') break; await sleep(3000); }
log(`tab B now ${sB.status}; due+grace was ${new Date((B.tab.dueAt + B.tab.graceSeconds) * 1000).toISOString()}`);
const eventsB = (await http('GET', `/tabs/${B.tab.tabId}/events`)).body;
for (const e of eventsB) log('   B event', new Date(e.at).toISOString().slice(11, 19), e.type, j(e.data).slice(0, 160));
const onB = await ledgerView.viewTab(B.tab.tabId);
log('tab B on chain', j(onB));
expect('tab B: latest voucher and delinquency recorded on chain by the scheduler', [sB.status, sB.ledgerWrites.map((w) => w.entrypoint), onB.seq, onB.cumulativeAmount, onB.delinquent?.kind, onB.delinquent?.outstanding], ['delinquent', ['recordVoucher', 'markDelinquent'], 3n, price * 30n, 'unreachable', price * 30n]);
const lateB = await verifyCall(B.tab.tabId, price, await sign(B.voucherTemplate, 4, price * 40n));
expect('a delinquent tab takes no more vouchers', [lateB.status, lateB.body.invalidReason], [402, 'tab_not_open']);

const eventsA = (await http('GET', `/tabs/${tA}/events`)).body;
for (const e of eventsA.filter((x) => x.type !== 'voucher')) log('   A event', new Date(e.at).toISOString().slice(11, 19), e.type, j(e.data).slice(0, 160));
log(`   A events: ${eventsA.filter((x) => x.type === 'voucher').length} voucher events`);
await kill('SIGTERM');
fs.writeFileSync(new URL('d024-result.json', RUN), j({ A: A.tab, B: B.tab, txHash, delta, checks, eventsB, eventsA: eventsA.filter((x) => x.type !== 'voucher') }));
const failed = checks.filter((c) => !c.ok);
log(`RESULT ${checks.length - failed.length}/${checks.length} checks passed${failed.length ? `; FAILED: ${failed.map((c) => c.label).join('; ')}` : ''}`);
log('tab A', tA, 'openTx', A.tab.openTx, 'settlement', txHash);
log('tab B', B.tab.tabId, 'openTx', B.tab.openTx, 'ledger writes', j(sB.ledgerWrites));
process.exit(failed.length ? 1 : 0);
