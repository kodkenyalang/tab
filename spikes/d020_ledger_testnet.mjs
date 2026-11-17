// D-020 and D-022 on TESTNET: deploy the tab-ledger contract, open one tab, and have the contract
// accept vouchers signed with the real agent key. The same vouchers are checked off-chain by
// facilitator/src/voucher.ts against the keys on chain, so both verifiers see identical bytes.
// Then (D-022) record one real settlement transfer, and let a second tab run past its due date and
// grace period so the contract itself allows the delinquency record. Takes about two minutes.
//
//   node d020_ledger_testnet.mjs                  deploy the module if needed, init a new ledger
//   node d020_ledger_testnet.mjs --ledger 1234,0  reuse an existing ledger instance
//
// Build the module first: cd ../contracts/tab-ledger && cargo concordium build --out concordium-out/module.wasm.v1
// Keys: deployer owns the ledger and opens tabs; sponsor delivers vouchers (anyone may), so it pays those fees.
import {
  AccountAddress, AccountTransactionType, CcdAmount, ContractAddress, ContractName, Energy, ModuleReference,
  Parameter, ReceiveName, ReturnValue, TransactionExpiry, TransactionHash, buildBasicAccountSigner, signTransaction,
} from '@concordium/web-sdk';
import { ConcordiumGRPCNodeClient, credentials } from '@concordium/web-sdk/nodejs';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { atomic } from '../facilitator/src/amount.ts';
import { testnetClient, fetchAccountKeys } from '../facilitator/src/chain.ts';
import { TESTNET } from '../facilitator/src/networks.ts';
import { signVoucher, verifyVoucher, voucherMessage } from '../facilitator/src/voucher.ts';

const log = (...a) => console.log(new Date().toISOString().slice(11, 23), ...a);
const acc = (n) => JSON.parse(fs.readFileSync(new URL(`.secrets/${n}.account.json`, import.meta.url), 'utf8'));
const deployer = acc('deployer'), sponsor = acc('sponsor'), agent = acc('agent'), seller = acc('seller');
// Two clients, because spikes/ and facilitator/ each load their own copy of @concordium/web-sdk and
// the SDK refuses value objects (AccountAddress, ...) made by the other copy. `node` takes objects
// built here; `fnode` is the facilitator's own client, used only through product code.
const node = new ConcordiumGRPCNodeClient(TESTNET.grpcHost, TESTNET.grpcPort, credentials.createSsl(), { timeout: 30000 });
const fnode = testnetClient(30000);
const ENERGY = Energy.create(30000n);
// Order of `enum Error` in contracts/tab-ledger/src/lib.rs. The return value of a rejected call is its tag byte.
const ERRORS = ['ParseParams', 'Unauthorized', 'MalformedText', 'TabExists', 'UnknownTab', 'VoucherExpired', 'VoucherStale',
  'AmountDecreased', 'TabExhausted', 'WrongSigner', 'InvalidSignature', 'Log', 'TabFrozen', 'BadTerms', 'SettlementTooLarge',
  'GraceNotOver', 'NothingOutstanding', 'AlreadyDelinquent'];
const KIND = { Unreachable: 0, Unresponsive: 1 };

// ---------- parameter encoding (concordium-std Serial, little-endian) ----------
const u64 = (n) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(n)); return b; };
const str = (s) => { const b = Buffer.from(s, 'utf8'); const l = Buffer.alloc(4); l.writeUInt32LE(b.length); return Buffer.concat([l, b]); };
const addr = (a) => Buffer.from(AccountAddress.fromBase58(a).decodedAddress);
const param = (buf) => Parameter.fromBuffer(buf);
/** AccountSignatures: u8 count, then (u8 credential, u8 count, then (u8 key, u8 scheme 0 = ed25519, 64 bytes)). */
function signatures(sig) {
  const parts = [];
  const creds = Object.keys(sig).map(Number).sort((a, b) => a - b);
  parts.push(Buffer.from([creds.length]));
  for (const c of creds) {
    const keys = Object.keys(sig[c]).map(Number).sort((a, b) => a - b);
    parts.push(Buffer.from([c, keys.length]));
    for (const k of keys) parts.push(Buffer.from([k, 0]), Buffer.from(sig[c][k], 'hex'));
  }
  return Buffer.concat(parts);
}
const openTabParam = (t) => param(Buffer.concat([Buffer.from(t.tabId, 'hex'), addr(t.agent), addr(t.payTo), str(t.asset), u64(t.limit), u64(t.dueAt), u64(t.graceSeconds)]));
const settleParam = (tabId, amount, txHash) => param(Buffer.concat([Buffer.from(tabId, 'hex'), u64(amount), Buffer.from(txHash, 'hex')]));
const markParam = (tabId, kind) => param(Buffer.concat([Buffer.from(tabId, 'hex'), Buffer.from([KIND[kind]])]));
const recordParam = (sv) => param(Buffer.concat([
  Buffer.from(sv.voucher.tabId, 'hex'), u64(sv.voucher.seq), u64(sv.voucher.cumulativeAmount), u64(sv.voucher.expiry), signatures(sv.signature),
]));

// ---------- chain helpers ----------
async function send(who, type, payload) {
  const sender = AccountAddress.fromBase58(who.address);
  const { nonce } = await node.getNextAccountNonce(sender);
  const tx = { type, header: { sender, nonce, expiry: TransactionExpiry.futureMinutes(5) }, payload };
  const hash = await node.sendAccountTransaction(tx, await signTransaction(tx, buildBasicAccountSigner(who.signKey)));
  const t0 = Date.now();
  const { summary } = await node.waitForTransactionFinalization(hash, 120000);
  const hex = TransactionHash.toHexString(hash);
  const out = { hash: hex, ms: Date.now() - t0, energy: summary.energyCost?.value ?? summary.energyCost, fee: summary.cost?.microCcdAmount ?? summary.cost, summary };
  if (summary.transactionType === 'failed') {
    out.reject = summary.failedTransactionType + ' ' + JSON.stringify(summary.rejectReason, (k, v) => (typeof v === 'bigint' ? v.toString() : v));
  }
  return out;
}
const ledgerString = (l) => `${l.index},${l.subindex}`;
const method = (name) => ReceiveName.fromString(`tab_ledger.${name}`);

/** Dry-run an update on the node: no transaction, no fee. Returns 'ok' or the contract's error name. */
async function dryRun(ledger, name, parameter, invoker = sponsor.address) {
  const r = await node.invokeContract({ contract: ledger, invoker: AccountAddress.fromBase58(invoker), method: method(name), parameter, energy: ENERGY });
  if (r.tag === 'success') return { result: 'ok', energy: r.usedEnergy.value };
  const tag = r.returnValue ? ReturnValue.toBuffer(r.returnValue)[0] : undefined;
  return { result: tag === undefined ? `failed ${JSON.stringify(r.reason)}` : ERRORS[tag] ?? `tag ${tag}`, energy: r.usedEnergy.value };
}

/** viewTab, decoded: Option<Tab> = u8 tag, agent(32), pay_to(32), asset(u32 len + bytes), limit, seq, cumulative_amount,
 *  due_at, grace_seconds, settled_amount, Option<Delinquency{kind u8, at, outstanding}>. */
async function viewTab(ledger, tabId) {
  const r = await node.invokeContract({ contract: ledger, method: method('viewTab'), parameter: param(Buffer.from(tabId, 'hex')), energy: ENERGY });
  if (r.tag !== 'success') throw new Error('viewTab failed ' + JSON.stringify(r.reason));
  const b = Buffer.from(ReturnValue.toBuffer(r.returnValue));
  if (b[0] === 0) return null;
  let o = 1 + 64;
  const len = b.readUInt32LE(o); o += 4;
  const asset = b.subarray(o, o + len).toString('utf8'); o += len;
  const n = (i) => b.readBigUInt64LE(o + 8 * i);
  const t = { asset, limit: n(0), seq: n(1), cumulativeAmount: n(2), dueAt: n(3), graceSeconds: n(4), settledAmount: n(5), delinquent: null };
  o += 48;
  if (b[o] === 1) t.delinquent = { kind: Object.keys(KIND)[b[o + 1]], at: b.readBigUInt64LE(o + 2), outstanding: b.readBigUInt64LE(o + 10) };
  return t;
}

// ---------- 1. module and instance ----------
const ledgerArg = process.argv.indexOf('--ledger');
let ledger;
const wasmPath = new URL('../contracts/tab-ledger/concordium-out/module.wasm.v1', import.meta.url);
const versioned = fs.readFileSync(wasmPath);
// The module reference is sha256 of the versioned module bytes (version u32 BE, length u32 BE, wasm).
const moduleRef = ModuleReference.fromHexString(crypto.createHash('sha256').update(versioned).digest('hex'));
log('module', ModuleReference.toHexString(moduleRef), `${versioned.length} bytes`);

if (ledgerArg > 0) {
  const [i, s] = process.argv[ledgerArg + 1].split(',');
  ledger = ContractAddress.create(BigInt(i), BigInt(s));
  log('reusing ledger', ledgerString(ledger));
} else {
  const onChain = await node.getModuleSource(moduleRef).then(() => true, () => false);
  if (onChain) log('module already on chain, not deploying');
  else {
    // `source` is the versioned module as built by cargo concordium; the SDK reads the version from it.
    const d = await send(deployer, AccountTransactionType.DeployModule, { source: new Uint8Array(versioned) });
    log('deploy module tx', d.hash, 'energy', d.energy, 'fee µCCD', d.fee, 'ms', d.ms, d.reject ?? '');
    if (d.reject) process.exit(1);
    const deployedRef = d.summary.moduleDeployed?.contents ?? d.summary.moduleDeployed?.reference;
    log('module ref reported by chain', deployedRef ? (typeof deployedRef === 'string' ? deployedRef : ModuleReference.toHexString(deployedRef)) : '(not in summary)');
  }
  const init = await send(deployer, AccountTransactionType.InitContract, {
    amount: CcdAmount.zero(), moduleRef, initName: ContractName.fromString('tab_ledger'),
    param: param(str(TESTNET.caip2)), maxContractExecutionEnergy: ENERGY,
  });
  log('init tx', init.hash, 'energy', init.energy, 'fee µCCD', init.fee, 'ms', init.ms, init.reject ?? '');
  if (init.reject) process.exit(1);
  ledger = init.summary.contractInitialized.address;
  log('ledger instance', ledgerString(ledger), 'owner', deployer.address);
}

// ---------- 2. open a tab ----------
const LIMIT = 5_000n;
const nowS = () => Math.floor(Date.now() / 1000);
const tab = { tabId: crypto.randomBytes(16).toString('hex'), agent: agent.address, payTo: seller.address, asset: 'CCD', limit: LIMIT, dueAt: nowS() + 86400, graceSeconds: 72 * 3600 };
const J = (x) => JSON.stringify(x, (k, v) => (typeof v === 'bigint' ? v.toString() : v));
log('dry run openTab by a non-owner ->', (await dryRun(ledger, 'openTab', openTabParam(tab), sponsor.address)).result);
const opened = await send(deployer, AccountTransactionType.Update, {
  amount: CcdAmount.zero(), address: ledger, receiveName: method('openTab'), message: openTabParam(tab), maxContractExecutionEnergy: ENERGY,
});
log('openTab tx', opened.hash, 'energy', opened.energy, 'fee µCCD', opened.fee, 'ms', opened.ms, opened.reject ?? '');
if (opened.reject) process.exit(1);
log('dry run openTab again with 100x the limit ->', (await dryRun(ledger, 'openTab', openTabParam({ ...tab, limit: LIMIT * 100n }), deployer.address)).result);
log('dry run openTab already due ->', (await dryRun(ledger, 'openTab', openTabParam({ ...tab, tabId: crypto.randomBytes(16).toString('hex'), dueAt: nowS() - 60 }), deployer.address)).result);
log('tab on chain', J(await viewTab(ledger, tab.tabId)));

// ---------- 3. vouchers: same bytes, two verifiers ----------
const signer = buildBasicAccountSigner(agent.signKey);
const expiry = Math.floor(Date.now() / 1000) + 3600;
const base = { network: TESTNET.caip2, ledger: ledgerString(ledger), tabId: tab.tabId, agent: agent.address, payTo: seller.address, asset: 'CCD', expiry };
const v1 = await signVoucher({ ...base, seq: 1, cumulativeAmount: atomic(1000n) }, signer);
const v2 = await signVoucher({ ...base, seq: 2, cumulativeAmount: atomic(2500n) }, signer);
log('signed text of voucher 2:\n' + voucherMessage(v2.voucher));

const keys = await fetchAccountKeys(fnode, agent.address);
const terms = { network: TESTNET.caip2, ledger: ledgerString(ledger), tabId: tab.tabId, agent: agent.address, payTo: seller.address, asset: 'CCD', limit: atomic(LIMIT) };
const offChain1 = await verifyVoucher(v1, terms, { latest: null }, keys, { now: Math.floor(Date.now() / 1000), price: atomic(1n) });
log('facilitator verifies voucher 1 against keys on chain ->', offChain1.ok ? 'ok' : offChain1.reason);

for (const [name, sv] of [['voucher 1', v1], ['voucher 2', v2]]) {
  const r = await send(sponsor, AccountTransactionType.Update, {
    amount: CcdAmount.zero(), address: ledger, receiveName: method('recordVoucher'), message: recordParam(sv), maxContractExecutionEnergy: ENERGY,
  });
  log(`recordVoucher ${name} tx`, r.hash, 'energy', r.energy, 'fee µCCD', r.fee, 'ms', r.ms, r.reject ?? '');
  if (r.reject) process.exit(1);
}
const after = await viewTab(ledger, tab.tabId);
log('tab on chain after two vouchers: seq', after.seq.toString(), 'cumulativeAmount', after.cumulativeAmount.toString(), 'limit', after.limit.toString());

// ---------- 4. faults, as dry runs on the live contract (no fee) ----------
const faults = [];
const fault = async (label, sv, expected, run = () => dryRun(ledger, 'recordVoucher', recordParam(sv))) => {
  const r = await run();
  faults.push({ label, expected, got: r.result, energy: r.energy });
  log(`fault: ${label} -> ${r.result}${r.result === expected ? '' : `  (EXPECTED ${expected})`}`, 'energy', r.energy);
};
await fault('replay of voucher 2', v2, 'VoucherStale');
await fault('older voucher 1 after 2', v1, 'VoucherStale');
await fault('amount raised after signing', { ...v2, voucher: { ...v2.voucher, seq: 3, cumulativeAmount: atomic(4000n) } }, 'InvalidSignature');
await fault('signed for another ledger', await signVoucher({ ...base, ledger: `${ledger.index + 1n},${ledger.subindex}`, seq: 3, cumulativeAmount: atomic(3000n) }, signer), 'InvalidSignature');
await fault('signed by the seller key', await signVoucher({ ...base, seq: 3, cumulativeAmount: atomic(3000n) }, buildBasicAccountSigner(seller.signKey)), 'InvalidSignature');
await fault('valid signature, above the limit', await signVoucher({ ...base, seq: 3, cumulativeAmount: atomic(LIMIT + 1n) }, signer), 'TabExhausted');
await fault('total lower than accepted', await signVoucher({ ...base, seq: 3, cumulativeAmount: atomic(2000n) }, signer), 'AmountDecreased');
await fault('expired', await signVoucher({ ...base, expiry: Math.floor(Date.now() / 1000) - 60, seq: 3, cumulativeAmount: atomic(3000n) }, signer), 'VoucherExpired');
await fault('unknown tab', await signVoucher({ ...base, tabId: 'f'.repeat(32), seq: 1, cumulativeAmount: atomic(1n) }, signer), 'UnknownTab');
await fault('valid next voucher (control)', await signVoucher({ ...base, seq: 3, cumulativeAmount: atomic(3000n) }, signer), 'ok');
const still = await viewTab(ledger, tab.tabId);
log('tab on chain after faults: seq', still.seq.toString(), 'cumulativeAmount', still.cumulativeAmount.toString());

// ---------- 5. D-022: settlement record ----------
// One real transfer from the agent to the seller (the agent pays its own fee here; the sponsored
// path is traced in d005_d015_d016_trace.mjs), then the owner records it with the transfer hash.
const paid = await send(agent, AccountTransactionType.Transfer, { amount: CcdAmount.fromMicroCcd(after.cumulativeAmount), toAddress: AccountAddress.fromBase58(seller.address) });
log('settlement transfer agent -> seller', after.cumulativeAmount.toString(), 'µCCD tx', paid.hash, paid.reject ?? '');
if (paid.reject) process.exit(1);
await fault('settle more than the agent signed for', null, 'SettlementTooLarge', () => dryRun(ledger, 'recordSettlement', settleParam(tab.tabId, after.cumulativeAmount + 1n, paid.hash), deployer.address));
await fault('settlement recorded by a non-owner', null, 'Unauthorized', () => dryRun(ledger, 'recordSettlement', settleParam(tab.tabId, after.cumulativeAmount, paid.hash), sponsor.address));
const settled = await send(deployer, AccountTransactionType.Update, {
  amount: CcdAmount.zero(), address: ledger, receiveName: method('recordSettlement'), message: settleParam(tab.tabId, after.cumulativeAmount, paid.hash), maxContractExecutionEnergy: ENERGY,
});
log('recordSettlement tx', settled.hash, 'energy', settled.energy, 'fee µCCD', settled.fee, 'ms', settled.ms, settled.reject ?? '');
if (settled.reject) process.exit(1);
log('tab on chain after settlement', J(await viewTab(ledger, tab.tabId)));

// ---------- 6. D-022: delinquency, gated by the contract's own clock ----------
const GRACE = 30;
const late = { ...tab, tabId: crypto.randomBytes(16).toString('hex'), limit: LIMIT, dueAt: nowS() + 30, graceSeconds: GRACE };
const lateOpen = await send(deployer, AccountTransactionType.Update, {
  amount: CcdAmount.zero(), address: ledger, receiveName: method('openTab'), message: openTabParam(late), maxContractExecutionEnergy: ENERGY,
});
log('openTab (short due date) tx', lateOpen.hash, 'dueAt', late.dueAt, 'grace s', GRACE, lateOpen.reject ?? '');
if (lateOpen.reject) process.exit(1);
const lateBase = { ...base, tabId: late.tabId };
const owed = await signVoucher({ ...lateBase, seq: 1, cumulativeAmount: atomic(1200n) }, signer);
const lr = await send(sponsor, AccountTransactionType.Update, {
  amount: CcdAmount.zero(), address: ledger, receiveName: method('recordVoucher'), message: recordParam(owed), maxContractExecutionEnergy: ENERGY,
});
log('recordVoucher on the short tab tx', lr.hash, lr.reject ?? '');
if (lr.reject) process.exit(1);
await fault('delinquency before due date + grace', null, 'GraceNotOver', () => dryRun(ledger, 'markDelinquent', markParam(late.tabId, 'Unreachable'), deployer.address));
await fault('delinquency on the settled main tab, not yet due', null, 'GraceNotOver', () => dryRun(ledger, 'markDelinquent', markParam(tab.tabId, 'Unreachable'), deployer.address));
// Wait on the chain's clock, not ours: the contract decides by block time.
const deadline = BigInt(late.dueAt + GRACE);
let blockTime = 0n;
while (blockTime < deadline + 2n) {
  await new Promise((r) => setTimeout(r, 5000));
  const ci = await node.getBlockInfo((await node.getConsensusStatus()).lastFinalizedBlock);
  blockTime = BigInt(Math.floor(ci.blockSlotTime.getTime() / 1000));
}
log('finalized block time', blockTime.toString(), 'is past due + grace', deadline.toString());
await fault('delinquency by a non-owner', null, 'Unauthorized', () => dryRun(ledger, 'markDelinquent', markParam(late.tabId, 'Unreachable'), sponsor.address));
const marked = await send(deployer, AccountTransactionType.Update, {
  amount: CcdAmount.zero(), address: ledger, receiveName: method('markDelinquent'), message: markParam(late.tabId, 'Unreachable'), maxContractExecutionEnergy: ENERGY,
});
log('markDelinquent tx', marked.hash, 'energy', marked.energy, 'fee µCCD', marked.fee, 'ms', marked.ms, marked.reject ?? '');
if (marked.reject) process.exit(1);
log('short tab on chain', J(await viewTab(ledger, late.tabId)));
await fault('valid voucher on a delinquent tab', await signVoucher({ ...lateBase, seq: 2, cumulativeAmount: atomic(1300n) }, signer), 'TabFrozen');
await fault('second delinquency record', null, 'AlreadyDelinquent', () => dryRun(ledger, 'markDelinquent', markParam(late.tabId, 'Unresponsive'), deployer.address));

const wrongAll = faults.filter((f) => f.got !== f.expected);
log(wrongAll.length ? `FAIL: ${wrongAll.length} dry run(s) gave an unexpected result` : `all ${faults.length} dry runs gave the expected result`);
log('explorer:', TESTNET.explorerTx(marked.hash));
process.exit(wrongAll.length ? 1 : 0);
