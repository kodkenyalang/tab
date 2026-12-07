// Genchi genbutsu for 25-26 Nov (D-026, D-009, D-022, D-029, D-030) on TESTNET. Not yet run: the
// session that wrote it had no testnet access. Read it before running; every wait has a timeout,
// and the first phase is read-only (kaizen 17 Nov, 21 Nov).
//
//   node d026_testnet.mjs --token <id> --probe        read-only: the registry record for the token,
//                                                      decoded with the registry's own schema, and
//                                                      whether the agent account is bound to it
//   node d026_testnet.mjs --token <id> [--ledger i,s]  full trace, about 4 minutes:
//     1. deploy contracts/releases/tab-ledger-0.2.0 if the module is not on chain; init a ledger for
//        registry 12802,0 (or reuse --ledger); check viewLedger
//     2. run the facilitator with a seller key; refusals: unknown token, no seller key, unknown seller;
//        each paid call is /verify (check) then /settle (store, commitment id), as in x402
//     3. tab A: open through packages/client, 20 vouchers, settle with one sponsored transfer;
//        the ledger's tab names the token and the registry owner
//     4. tab B: 60 s period, 60 s grace, a webhook; the agent never pays; delinquency on chain keyed
//        to the token; a new tab for the token is refused (agent_delinquent); the agent pays late;
//        recordSettlement clears the record; a new tab opens
//   Ends with a RESULT line. Write "verified" in docs only after that line says all checks passed.
//
// Needs .secrets/{deployer,sponsor,agent,seller}.account.json, the agent registered in CIS-8004
// testnet 12802,0 with the agent account as its owner or agentWallet (MCP: build_register,
// build_set_agent_wallet), and the facilitator's and client's npm dependencies installed.
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import {
  AccountAddress, AccountTransactionType, CcdAmount, ContractName, Energy, ModuleReference, Parameter,
  TransactionExpiry, TransactionHash, buildBasicAccountSigner, signTransaction,
} from '@concordium/web-sdk';
import { ConcordiumGRPCNodeClient, credentials } from '@concordium/web-sdk/nodejs';
import { testnetClient } from '../facilitator/src/chain.ts';
import { GrpcLedger, encodeInit } from '../facilitator/src/ledger.ts';
import { TESTNET } from '../facilitator/src/networks.ts';
import { GrpcRegistry, checkAgent } from '../facilitator/src/registry.ts';
import { TabClient } from '../packages/client/src/client.ts';

const arg = (k) => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : undefined; };
const TOKEN = arg('--token');
if (!TOKEN || !/^\d+$/.test(TOKEN)) { console.error('usage: node d026_testnet.mjs --token <agent token id> [--probe] [--ledger i,s]'); process.exit(2); }
const PROBE = process.argv.includes('--probe');
const REGISTRY = `${TESTNET.cis8004.index},${TESTNET.cis8004.subindex}`;
const PORT = 4026;
const BASE = `http://127.0.0.1:${PORT}`;
const RUN = new URL('.run/', import.meta.url);
fs.mkdirSync(RUN, { recursive: true });

const j = (x) => JSON.stringify(x, (k, v) => (typeof v === 'bigint' ? v.toString() : v));
const t0 = Date.now();
const log = (...a) => console.log(`${new Date().toISOString().slice(11, 23)} +${((Date.now() - t0) / 1000).toFixed(1)}s`, ...a);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const acc = (n) => JSON.parse(fs.readFileSync(new URL(`.secrets/${n}.account.json`, import.meta.url), 'utf8'));
const checks = [];
const expect = (label, got, want) => {
  const ok = j(got) === j(want);
  checks.push({ label, ok });
  log(`${ok ? 'PASS' : 'FAIL'} ${label}: ${j(got)}${ok ? '' : `  (expected ${j(want)})`}`);
  return ok;
};
const result = () => {
  const failed = checks.filter((c) => !c.ok);
  log(`RESULT ${failed.length === 0 ? 'all' : `${checks.length - failed.length} of`} ${checks.length} checks passed${failed.length ? `; failed: ${failed.map((c) => c.label).join(' | ')}` : ''}`);
};
/** Poll `fn` until it returns a truthy value or `ms` passes. Every wait in this script has a limit. */
async function until(label, fn, ms, every = 2000) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out after ${ms} ms waiting for ${label}`);
    await sleep(every);
  }
}

const agent = acc('agent');
// The facilitator's own gRPC client, used only through product code (strings in, strings out).
const fnode = testnetClient(30000);

// ---------- 0. read-only: the registry record ----------
const registry = new GrpcRegistry(fnode, TESTNET.cis8004);
let rec;
try { rec = await registry.agent(BigInt(TOKEN)); } catch (e) {
  log('registry read failed:', e.message);
  checks.push({ label: `registry readable (${e.message})`, ok: false });
  result();
  process.exit(1);
}
log('registry agentOf', TOKEN, '->', j(rec));
const bound = checkAgent(rec, agent.address, BigInt(TOKEN));
log('checkAgent(agent account) ->', j(bound));
expect('D-009: agentOf read straight from the registry contract, decoded with its schema', rec !== null && typeof rec.owner === 'string', true);
expect('D-026: the agent account is bound to the token (owner or agentWallet) and Active', bound.ok, true);
if (PROBE || !bound.ok) { result(); process.exit(bound.ok ? 0 : 1); }

const deployer = acc('deployer'), sponsor = acc('sponsor'), seller = acc('seller');
const node = new ConcordiumGRPCNodeClient(TESTNET.grpcHost, TESTNET.grpcPort, credentials.createSsl(), { timeout: 30000 });

// ---------- 1. module and ledger ----------
async function send(who, type, payload) {
  const sender = AccountAddress.fromBase58(who.address);
  const { nonce } = await node.getNextAccountNonce(sender);
  const tx = { type, header: { sender, nonce, expiry: TransactionExpiry.futureMinutes(5) }, payload };
  const hash = await node.sendAccountTransaction(tx, await signTransaction(tx, buildBasicAccountSigner(who.signKey)));
  const { summary } = await node.waitForTransactionFinalization(hash, 120000);
  return { hash: TransactionHash.toHexString(hash), summary, failed: summary.transactionType === 'failed' ? j(summary.rejectReason) : null };
}
let ledgerArg = arg('--ledger');
if (!ledgerArg) {
  const versioned = fs.readFileSync(new URL('../contracts/releases/tab-ledger-0.2.0/tab-ledger.wasm.v1', import.meta.url));
  const ref = crypto.createHash('sha256').update(versioned).digest('hex');
  log('module', ref, '(verifiable build, release 0.2.0)');
  const moduleRef = ModuleReference.fromHexString(ref);
  if (await node.getModuleSource(moduleRef).then(() => true, () => false)) log('module already on chain');
  else {
    const d = await send(deployer, AccountTransactionType.DeployModule, { source: new Uint8Array(versioned) });
    log('deploy module tx', d.hash, d.failed ?? '');
    if (d.failed) process.exit(1);
  }
  const init = await send(deployer, AccountTransactionType.InitContract, {
    amount: CcdAmount.zero(), moduleRef, initName: ContractName.fromString('tab_ledger'),
    param: Parameter.fromBuffer(encodeInit(TESTNET.caip2, TESTNET.cis8004)), maxContractExecutionEnergy: Energy.create(30000n),
  });
  log('init tx', init.hash, init.failed ?? '');
  if (init.failed) process.exit(1);
  const a = init.summary.contractInitialized.address;
  ledgerArg = `${a.index},${a.subindex}`;
}
const ledgerView = new GrpcLedger(fnode, ledgerArg, deployer); // reads only
log('ledger', ledgerArg);
expect('viewLedger: owner, network and registry', await ledgerView.viewLedger(), { owner: deployer.address, network: TESTNET.caip2, registry: REGISTRY });

// ---------- 2. the facilitator, with one seller key ----------
const sellerKey = crypto.randomBytes(24).toString('hex');
const keysFile = new URL(`d026-sellers-${t0}.json`, RUN).pathname;
fs.writeFileSync(keysFile, j([{ name: 'demo-seller', payTo: seller.address, keySha256: crypto.createHash('sha256').update(sellerKey).digest('hex') }]));
const FLOG = new URL('d026-facilitator.log', RUN).pathname;
fs.writeFileSync(FLOG, '');
let proc = null;
function start() {
  proc = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', 'src/main.ts'], {
    cwd: new URL('../facilitator/', import.meta.url).pathname,
    env: {
      ...process.env, TAB_LEDGER: ledgerArg, TAB_PORT: String(PORT), TAB_DB: new URL(`d026-${t0}.db`, RUN).pathname, TAB_TICK_MS: '2000', TAB_SELLER_KEYS: keysFile, TAB_ALLOW_LOOPBACK_WEBHOOKS: '1',
      TAB_OPERATOR_KEY: new URL('.secrets/deployer.account.json', import.meta.url).pathname,
      TAB_SPONSOR_KEY: new URL('.secrets/sponsor.account.json', import.meta.url).pathname,
    },
  });
  const p = proc;
  p.exited = new Promise((r) => p.on('exit', (code, sig) => r({ code, sig })));
  const out = (s) => { fs.appendFileSync(FLOG, s); for (const line of String(s).split('\n').filter(Boolean)) if (!/ POST \/verify 200/.test(line)) console.log('   [facilitator]', line); };
  p.stdout.on('data', out);
  p.stderr.on('data', out);
  return Promise.race([
    new Promise((resolve) => { const on = (d) => { if (String(d).includes('tab facilitator on')) { p.stdout.off('data', on); resolve(p); } }; p.stdout.on('data', on); }),
    p.exited.then((e) => { throw new Error(`facilitator exited during startup ${j(e)}`); }),
    sleep(60_000).then(() => { throw new Error('facilitator did not start within 60 s'); }),
  ]);
}
async function call(method, path, body, key) {
  const headers = { 'content-type': 'application/json', ...(key ? { authorization: `Bearer ${key}` } : {}) };
  const r = await fetch(BASE + path, { method, headers, body: body === undefined ? undefined : j(body), signal: AbortSignal.timeout(150_000) });
  return { status: r.status, body: await r.json() };
}
// One paid call the x402 way (genchi 27 Nov): /verify checks before serving, /settle stores after.
async function verifyAs(key, tabId, price, w) {
  const offer = { scheme: 'batch-settlement', network: TESTNET.caip2, amount: price.toString(), asset: 'CCD', payTo: seller.address, extra: { tabId } };
  const body = { paymentPayload: { x402Version: 2, accepted: offer, payload: w }, paymentRequirements: offer };
  const v = await call('POST', '/verify', body, key);
  if (v.status !== 200) return v;
  return call('POST', '/settle', body, key);
}

// A webhook the facilitator can reach (loopback http is allowed).
const hooks = [];
const hook = http.createServer(async (req, res) => { let b = ''; for await (const c of req) b += c; hooks.push(JSON.parse(b)); res.writeHead(204).end(); });
await new Promise((r) => hook.listen(0, '127.0.0.1', r));
const HOOK = `http://127.0.0.1:${hook.address().port}/tab-due`;

try {
  await start();
  const sup = await call('GET', '/supported');
  expect('/supported names the ledger and the registry', [sup.body.kinds[0].extra.ledger, sup.body.kinds[0].extra.registry], [ledgerArg, REGISTRY]);

  const client = (opts = {}) => new TabClient({ facilitator: BASE, agent: { address: agent.address, signKey: agent.signKey }, agentTokenId: TOKEN, ...opts });
  // Opens are signed by the agent (x402-tab-open/1), so refusals are asked through the client too.
  const tryOpen = (c, opts) => c.open(opts).then((tab) => ({ status: 201, body: { tab } }), (e) => ({ status: e.status, body: e.body }));
  const unsigned = await call('POST', '/tabs', { agent: agent.address, agentTokenId: TOKEN, payTo: seller.address, limit: '100000000', openKey: `d026-u-${t0}` });
  expect('an open the agent did not sign is refused', [unsigned.status, unsigned.body.error], [401, 'open_not_signed']);
  const nope = await tryOpen(client({ agentTokenId: '18446744073709551000' }), { payTo: seller.address, limit: '100000000' });
  expect('an unknown token gets no tab', [nope.status, nope.body.error], [403, 'agent_not_registered']);
  const stranger = await call('POST', '/tabs', { agent: agent.address, agentTokenId: TOKEN, payTo: sponsor.address, limit: '100000000' });
  expect('a payTo that is not a configured seller gets no tab', [stranger.status, stranger.body.error], [403, 'unknown_seller']);

  // ---------- 3. tab A: normal path ----------
  const price = 5_000_000n; // 5 CCD a call: 20 calls (100 CCD) clear the minimum settlement (about 85 CCD)
  const A = client();
  const tA = await A.open({ payTo: seller.address, limit: '200000000', dueInSeconds: 86400, openKey: `d026-a-${t0}` });
  log('tab A', tA.tabId, 'openTx', tA.openTx);
  const onA = await ledgerView.viewTab(tA.tabId);
  expect('D-026: the ledger tab names the token and the registry owner', [onA.agentToken.toString(), onA.owner], [TOKEN, rec.owner]);
  const unauth = await verifyAs(undefined, tA.tabId, price, await A.voucher(price));
  expect('D-029: /verify without the seller key is refused', [unauth.status, unauth.body.error], [401, 'unauthorized']);
  // The refused voucher counts as spent on the client; the facilitator never saw it, so re-sync.
  const A2 = client();
  await A2.open({ payTo: seller.address, limit: '200000000', dueInSeconds: 86400, openKey: `d026-a-${t0}` });
  let accepted = 0;
  for (let i = 0; i < 20; i++) if ((await verifyAs(sellerKey, tA.tabId, price, await A2.voucher(price))).status === 200) accepted++;
  expect('20 vouchers accepted with the seller key', accepted, 20);
  const paid = await A2.settle();
  log('settle A ->', j(paid));
  expect('tab A settled by one sponsored transfer at finality', [paid?.state, (await A2.status()).status], ['finalized', 'settled']);

  // ---------- 4. tab B: default, then late payment ----------
  const B = client();
  const tB = await B.open({ payTo: seller.address, limit: '200000000', dueInSeconds: 60, graceSeconds: 60, notifyUrl: HOOK, openKey: `d026-b-${t0}` });
  log('tab B', tB.tabId, 'due', new Date(tB.dueAt * 1000).toISOString());
  for (let i = 0; i < 3; i++) await verifyAs(sellerKey, tB.tabId, price, await B.voucher(price));
  const sB = await until('tab B delinquent', async () => { const s = await B.status(); return s.status === 'delinquent' ? s : null; }, 240_000);
  expect('D-022: the webhook received the settlement request', hooks.some((h) => h.type === 'tab_due' && h.tabId === tB.tabId), true);
  const rB = await ledgerView.viewAgent(BigInt(TOKEN));
  expect('D-026: delinquency is on the ledger under the token', [rB.delinquencies >= 1n, rB.delinquentOutstanding >= 3n * price, rB.lastDelinquentTab], [true, true, tB.tabId]);
  log('tab B ledger writes', j(sB.ledgerWrites));
  const blocked = await tryOpen(client(), { payTo: seller.address, limit: '200000000' });
  expect('a new tab for a delinquent agent is refused', [blocked.status, blocked.body.error], [403, 'agent_delinquent']);
  const late = await B.settle();
  log('late settle B ->', j(late));
  const afterB = await until('tab B settled late and recorded', async () => { const s = await B.status(); return s.status === 'settled' ? s : null; }, 180_000);
  expect('the late payment is recorded on the ledger', afterB.ledgerWrites.map((w) => w.entrypoint).includes('recordSettlement'), true);
  expect('the agent record shows nothing unpaid', (await ledgerView.viewAgent(BigInt(TOKEN))).delinquentOutstanding, 0n);
  const again = await tryOpen(client(), { payTo: seller.address, limit: '200000000', dueInSeconds: 3600 });
  expect('paid up: a new tab opens', again.status, 201);
  log('tab A', tA.tabId, 'settlement', paid?.transaction, '| tab B', tB.tabId, 'late settlement', late?.transaction);
} catch (e) {
  log('ERROR', e.message);
  checks.push({ label: `no error (${e.message})`, ok: false });
} finally {
  proc?.kill('SIGTERM');
  hook.close();
  result();
}
