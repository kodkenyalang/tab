// Register the demo agent in the testnet CIS-8004 Agent Registry (12802,0), so D-032 has a token.
// Not yet run (written 27 Nov; the session had HTTPS but no gRPC). Read-only first; every wait has
// a timeout; ends with a RESULT line.
//
//   node register_agent.mjs [--account agent]          look up tokens the account owns (read-only)
//   node register_agent.mjs [--account agent] --send   register one if it owns none (one contract update)
//
// The parameter comes from the registry's own builder (build_register on the hosted registry
// service; with no URI, hash, reference or metadata it is the 7 bytes 00000000000000, checked
// 27 Nov). The transaction is signed here with the account's key from .secrets/ and sent with gRPC.
import fs from 'node:fs';
import {
  AccountAddress, AccountTransactionType, CcdAmount, ContractAddress, Energy, Parameter, ReceiveName,
  TransactionExpiry, TransactionHash, buildBasicAccountSigner, signTransaction,
} from '@concordium/web-sdk';
import { ConcordiumGRPCNodeClient, credentials } from '@concordium/web-sdk/nodejs';

const arg = (k, d) => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : d; };
const NAME = arg('--account', 'agent');
const SEND = process.argv.includes('--send');
const MCP = 'https://agent-registry-mcp.concordium.com/mcp';
const REGISTRY = ContractAddress.create(12802n, 0n);
const acc = JSON.parse(fs.readFileSync(new URL(`.secrets/${NAME}.account.json`, import.meta.url), 'utf8'));
const log = (...a) => console.log(new Date().toISOString().slice(11, 23), ...a);

async function tool(name, args) {
  const r = await fetch(MCP, {
    method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: { network: 'testnet', ...args } } }),
    signal: AbortSignal.timeout(30_000),
  });
  const t = await r.text();
  const body = t.trim().startsWith('{') ? JSON.parse(t) : JSON.parse(t.split('\n').filter((l) => l.startsWith('data:')).map((l) => l.slice(5)).join(''));
  if (body.error || body.result?.isError) throw new Error(`${name}: ${JSON.stringify(body.error ?? body.result)}`);
  return JSON.parse(body.result.content[0].text);
}
const owned = async () => {
  const r = await tool('agents_by_owner', { owner_account: acc.address });
  return (r.agents ?? r.items ?? r).filter?.((a) => a.status === 'Active') ?? [];
};

const before = await owned();
log(NAME, acc.address, 'owns', before.length, 'active agent token(s):', before.map((a) => a.token_id).join(', ') || 'none');
if (before.length) { console.log(`RESULT already registered: token ${before[0].token_id} (use --token ${before[0].token_id})`); process.exit(0); }
if (!SEND) { console.log('RESULT none registered; run again with --send to register one'); process.exit(0); }

const built = await tool('build_register', { sender: acc.address, agent_uri: null });
if (built.receive_name !== 'CIS-8004.register' || built.contract_address?.index !== 12802) throw new Error(`unexpected builder output ${JSON.stringify(built)}`);
log('parameter from build_register:', built.parameter_hex);

const node = new ConcordiumGRPCNodeClient('grpc.testnet.concordium.com', 20000, credentials.createSsl(), { timeout: 30000 });
const sender = AccountAddress.fromBase58(acc.address);
const payload = {
  amount: CcdAmount.zero(), address: REGISTRY, receiveName: ReceiveName.fromString('CIS-8004.register'),
  message: Parameter.fromHexString(built.parameter_hex), maxContractExecutionEnergy: Energy.create(BigInt(built.suggested_energy ?? 30000)),
};
const dry = await node.invokeContract({ contract: REGISTRY, invoker: sender, method: payload.receiveName, parameter: payload.message, energy: payload.maxContractExecutionEnergy });
log('dry run ->', dry.tag, dry.tag === 'success' ? `energy ${dry.usedEnergy.value}` : JSON.stringify(dry.reason, (k, v) => (typeof v === 'bigint' ? v.toString() : v)));
if (dry.tag !== 'success') { console.log('RESULT refused in dry run; nothing sent'); process.exit(1); }

const { nonce } = await node.getNextAccountNonce(sender);
const tx = { type: AccountTransactionType.Update, header: { sender, nonce, expiry: TransactionExpiry.futureMinutes(5) }, payload };
const hash = await node.sendAccountTransaction(tx, await signTransaction(tx, buildBasicAccountSigner(acc.signKey)));
log('sent', TransactionHash.toHexString(hash));
const { summary } = await node.waitForTransactionFinalization(hash, 120_000);
if (summary.transactionType === 'failed') { console.log(`RESULT failed on chain: ${JSON.stringify(summary.rejectReason)}`); process.exit(1); }
// The indexer behind agents_by_owner can lag a few blocks: poll, with a limit.
const end = Date.now() + 120_000;
let after = [];
while (Date.now() < end && !(after = await owned()).length) await new Promise((r) => setTimeout(r, 5000));
console.log(after.length ? `RESULT registered: token ${after[0].token_id}, tx ${TransactionHash.toHexString(hash)}` : `RESULT sent and finalized (tx ${TransactionHash.toHexString(hash)}), but the indexer shows no token yet; look the tx up on CCDScan`);
process.exit(0);
