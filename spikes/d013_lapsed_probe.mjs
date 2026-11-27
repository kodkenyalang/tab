// D-013 on TESTNET: does the chain stop an account from transacting once its identity credential's
// validTo has passed? Test account `lapsed` has an identity that ends 2026-11 (valid through
// 30 Nov 2026). Run on or after 1 Dec 2026. Not yet run.
//
//   node d013_lapsed_probe.mjs           read-only: prints the credential and the account's balance
//   node d013_lapsed_probe.mjs --send    also sends 1 µCCD from `lapsed` to `sponsor` (refused before 1 Dec)
//
// Prints a RESULT line: "accepted" (an expired owner can still pay: our gate is stricter than the
// chain), "rejected at submission" or "failed on chain" (an owner whose credential lapses before
// settlement cannot pay: the gate's settle-by check is load-bearing), with the node's words.
import fs from 'node:fs';
import { AccountAddress, AccountTransactionType, CcdAmount, TransactionExpiry, TransactionHash, buildBasicAccountSigner, signTransaction } from '@concordium/web-sdk';
import { ConcordiumGRPCNodeClient, credentials } from '@concordium/web-sdk/nodejs';

const j = (x) => JSON.stringify(x, (k, v) => (typeof v === 'bigint' ? v.toString() : v));
const acc = (n) => JSON.parse(fs.readFileSync(new URL(`.secrets/${n}.account.json`, import.meta.url), 'utf8'));
const lapsed = acc('lapsed'), sponsor = acc('sponsor');
const node = new ConcordiumGRPCNodeClient('grpc.testnet.concordium.com', 20000, credentials.createSsl(), { timeout: 30000 });

const info = await node.getAccountInfo(AccountAddress.fromBase58(lapsed.address));
const creds = Object.entries(info.accountCredentials).map(([i, c]) => ({ index: i, validTo: c.value.contents.policy?.validTo, ip: c.value.contents.ipIdentity }));
console.log('lapsed', lapsed.address, 'credentials', j(creds), 'balance µCCD', info.accountAmount.microCcdAmount.toString());
const now = new Date();
const nowM = `${now.getUTCFullYear()}${String(now.getUTCMonth() + 1).padStart(2, '0')}`;
const expired = creds.every((c) => String(c.validTo) < nowM);
console.log('now', now.toISOString(), 'month', nowM, 'all credentials expired:', expired);

if (!process.argv.includes('--send')) process.exit(0);
if (!expired) { console.log('RESULT not run: the credential has not expired yet (run on or after 1 Dec 2026)'); process.exit(1); }
// A refusal for funds would look like a refusal for the expired credential (kaizen 14 Nov: assert
// the exact reason). The account was empty until 27 Nov (funded: tx 4300c7f6…adb6, 20,000 CCD).
if (info.accountAmount.microCcdAmount < 1_000_000n) { console.log(`RESULT not run: lapsed holds ${info.accountAmount.microCcdAmount} µCCD, too little to pay a fee; fund it first`); process.exit(1); }

const sender = AccountAddress.fromBase58(lapsed.address);
const { nonce } = await node.getNextAccountNonce(sender);
const tx = {
  type: AccountTransactionType.Transfer,
  header: { sender, nonce, expiry: TransactionExpiry.futureMinutes(5) },
  payload: { amount: CcdAmount.fromMicroCcd(1n), toAddress: AccountAddress.fromBase58(sponsor.address) },
};
let hash;
try {
  hash = await node.sendAccountTransaction(tx, await signTransaction(tx, buildBasicAccountSigner(lapsed.signKey)));
} catch (e) {
  console.log(`RESULT rejected at submission: ${e.code ?? ''} ${e.message}`);
  process.exit(0);
}
console.log('sent', TransactionHash.toHexString(hash));
try {
  const { summary } = await node.waitForTransactionFinalization(hash, 180_000);
  if (summary.transactionType === 'failed') console.log(`RESULT failed on chain: ${j(summary.rejectReason)}`);
  else console.log(`RESULT accepted: finalized ${TransactionHash.toHexString(hash)}, energy ${summary.energyCost?.value ?? summary.energyCost}`);
} catch (e) {
  console.log(`RESULT unknown: no finality within 180 s (${e.message}); look the hash up on CCDScan`);
}
process.exit(0);
