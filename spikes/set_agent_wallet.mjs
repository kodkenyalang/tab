// D-017 on TESTNET: give an agent its own account. The token is owned by `--owner` (a separate
// account with its own identity) and its agentWallet is set to `--wallet`, so the agent signs vouchers
// and settlements with a key that is not the owner's. Read-only first; every wait has a timeout; ends
// with a RESULT line.
//
//   node set_agent_wallet.mjs --token <id> [--owner owner] [--wallet agent]          read-only: current wallet
//   node set_agent_wallet.mjs --token <id> [--owner owner] [--wallet agent] --send   one setAgentWallet update
//
// Two authorisations (CIS-8004): the wallet's key signs the registry's 162-byte canonical message
// (plain ed25519, no signMessage prefix), and the owner signs and sends the transaction. Bytes and
// parameter come from the hosted registry service's builders and are checked here before signing.
import crypto from 'node:crypto';
import fs from 'node:fs';
import {
  AccountAddress, AccountTransactionType, CcdAmount, ContractAddress, Energy, Parameter, ReceiveName,
  TransactionExpiry, TransactionHash, buildBasicAccountSigner, signTransaction,
} from '@concordium/web-sdk';
import { ConcordiumGRPCNodeClient, credentials } from '@concordium/web-sdk/nodejs';

const arg = (k, d) => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : d; };
const TOKEN = arg('--token');
if (!TOKEN || !/^\d+$/.test(TOKEN)) { console.error('usage: node set_agent_wallet.mjs --token <id> [--owner owner] [--wallet agent] [--send]'); process.exit(2); }
const SEND = process.argv.includes('--send');
const MCP = 'https://agent-registry-mcp.concordium.com/mcp';
const REGISTRY = ContractAddress.create(12802n, 0n);
const acc = (n) => JSON.parse(fs.readFileSync(new URL(`.secrets/${n}.account.json`, import.meta.url), 'utf8'));
const owner = acc(arg('--owner', 'owner'));
const wallet = acc(arg('--wallet', 'agent'));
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
  const text = body.result.content[0].text;
  try { return JSON.parse(text); } catch { return text; }
}
const currentWallet = async () => tool('get_agent_wallet', { token_id: TOKEN });

log('token', TOKEN, 'owner', owner.address, 'wanted wallet', wallet.address);
const before = await currentWallet();
log('current wallet ->', JSON.stringify(before));
const walletOf = (w) => (typeof w === 'string' ? w : w?.agent_wallet ?? w?.wallet ?? w?.address ?? null);
if (walletOf(before) === wallet.address) { console.log(`RESULT already set: token ${TOKEN} wallet ${wallet.address}`); process.exit(0); }
if (!SEND) { console.log('RESULT not set; run again with --send'); process.exit(0); }

const deadline = Date.now() + 10 * 60_000;
const canon = await tool('set_agent_wallet_canonical_bytes', { token_id: TOKEN, new_wallet: wallet.address, deadline_unix_ms: deadline });
const hex = typeof canon === 'string' ? canon : canon.canonical_bytes_hex ?? canon.bytes_hex ?? canon.hex;
const bytes = Buffer.from(hex, 'hex');
// Check the layout before signing anything (poka-yoke): prefix, token, owner, wallet, deadline.
const ok = bytes.length === 162
  && bytes.subarray(0, 26).toString() === 'CIS-8004/v1/setAgentWallet'
  && bytes.readBigUInt64LE(26) === BigInt(TOKEN)
  && Buffer.from(AccountAddress.fromBase58(owner.address).decodedAddress).equals(bytes.subarray(34, 66))
  && Buffer.from(AccountAddress.fromBase58(wallet.address).decodedAddress).equals(bytes.subarray(66, 98))
  && bytes.readBigUInt64LE(106) === BigInt(deadline)
  && bytes.readBigUInt64LE(114) === 12802n && bytes.readBigUInt64LE(122) === 0n;
log('canonical bytes', bytes.length, ok ? 'match token, owner, wallet, deadline and registry' : 'DO NOT MATCH', hex.slice(0, 64) + '…');
if (!ok) { console.log('RESULT refused: canonical bytes do not match what was asked; nothing signed'); process.exit(1); }

const key = crypto.createPrivateKey({ key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), Buffer.from(wallet.signKey, 'hex')]), format: 'der', type: 'pkcs8' });
const sig = crypto.sign(null, bytes, key).toString('hex');
const built = await tool('build_set_agent_wallet', { token_id: TOKEN, new_wallet: wallet.address, deadline_unix_ms: deadline, signature_hex: sig, sender: owner.address });
if (built.receive_name !== 'CIS-8004.setAgentWallet' || built.contract_address?.index !== 12802) throw new Error(`unexpected builder output ${JSON.stringify(built)}`);

const node = new ConcordiumGRPCNodeClient('grpc.testnet.concordium.com', 20000, credentials.createSsl(), { timeout: 30000 });
const sender = AccountAddress.fromBase58(owner.address);
const payload = {
  amount: CcdAmount.zero(), address: REGISTRY, receiveName: ReceiveName.fromString(built.receive_name),
  message: Parameter.fromHexString(built.parameter_hex), maxContractExecutionEnergy: Energy.create(BigInt(built.suggested_energy ?? 30000)),
};
const dry = await node.invokeContract({ contract: REGISTRY, invoker: sender, method: payload.receiveName, parameter: payload.message, energy: payload.maxContractExecutionEnergy });
log('dry run ->', dry.tag, dry.tag === 'success' ? `energy ${dry.usedEnergy.value}` : JSON.stringify(dry.reason, (k, v) => (typeof v === 'bigint' ? v.toString() : v)));
if (dry.tag !== 'success') { console.log('RESULT refused in dry run; nothing sent'); process.exit(1); }
const { nonce } = await node.getNextAccountNonce(sender);
const tx = { type: AccountTransactionType.Update, header: { sender, nonce, expiry: TransactionExpiry.futureMinutes(5) }, payload };
const hash = await node.sendAccountTransaction(tx, await signTransaction(tx, buildBasicAccountSigner(owner.signKey)));
log('sent', TransactionHash.toHexString(hash));
const { summary } = await node.waitForTransactionFinalization(hash, 120_000);
if (summary.transactionType === 'failed') { console.log(`RESULT failed on chain: ${JSON.stringify(summary.rejectReason)}`); process.exit(1); }
const after = await currentWallet();
log('wallet now ->', JSON.stringify(after));
console.log(walletOf(after) === wallet.address
  ? `RESULT set: token ${TOKEN} owned by ${owner.address}, agentWallet ${wallet.address}, tx ${TransactionHash.toHexString(hash)}`
  : `RESULT sent and finalized (tx ${TransactionHash.toHexString(hash)}), but get_agent_wallet does not show the wallet yet`);
process.exit(0);
