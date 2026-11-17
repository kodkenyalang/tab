// Signs the long-lived fixture vouchers used by the keyless tests (facilitator live test and the
// tab-ledger contract test). Off-chain only: sends nothing. Signatures are public material.
//   node sign_fixture_voucher.mjs
import { buildBasicAccountSigner } from '@concordium/web-sdk';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { atomic } from '../facilitator/src/amount.ts';
import { TESTNET } from '../facilitator/src/networks.ts';
import { signVoucher, toWire, voucherMessage } from '../facilitator/src/voucher.ts';

const acc = (n) => JSON.parse(fs.readFileSync(new URL(`.secrets/${n}.account.json`, import.meta.url), 'utf8'));
const agent = acc('agent'), seller = acc('seller');
const signer = buildBasicAccountSigner(agent.signKey);
// Ledger 1,0 is the second instance on the contract test chain; the first (0,0) must refuse these.
const base = { network: TESTNET.caip2, ledger: '1,0', tabId: '7ab00000000000000000000000000001', agent: agent.address, payTo: seller.address, asset: 'CCD', expiry: 4102444800 };
const first = await signVoucher({ ...base, seq: 1, cumulativeAmount: atomic(1000n) }, signer);
const second = await signVoucher({ ...base, seq: 2, cumulativeAmount: atomic(2500n) }, signer);
// The agent's public key, derived from the signing key. The contract test gives it to the test
// chain's copy of the agent account; the facilitator live test checks the same vouchers against
// the keys read from testnet, so a wrong key here cannot pass both.
const pkcs8 = Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), Buffer.from(agent.signKey, 'hex')]);
const agentVerifyKey = Buffer.from(crypto.createPublicKey(crypto.createPrivateKey({ key: pkcs8, format: 'der', type: 'pkcs8' })).export({ format: 'jwk' }).x, 'base64url').toString('hex');
const today = new Date().toISOString().slice(0, 10);
fs.writeFileSync(new URL('../facilitator/test/fixtures.voucher.testnet.json', import.meta.url), JSON.stringify({
  _note: `Vouchers signed ${today} with the real testnet agent account key by spikes/sign_fixture_voucher.mjs. Public material: signatures, no key.`,
  agentVerifyKey,
  ...toWire(first),
  next: toWire(second),
}, null, 2) + '\n');
console.log(voucherMessage(first.voucher));
