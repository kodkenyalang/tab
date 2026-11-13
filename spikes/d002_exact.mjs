// D-002: run the upstream @x402/concordium exact scheme end to end on TESTNET.
// agent pays seller 0.01 CCD; sponsor pays the fee. Also runs negative cases.
import { ExactConcordiumScheme as Client } from '@x402/concordium/exact/client';
import { ExactConcordiumScheme as Facilitator } from '@x402/concordium/exact/facilitator';
import { CONCORDIUM_TESTNET_CAIP2, getConcordiumGrpcUrl, parseGrpcUrl, toConcordiumFacilitatorSigner } from '@x402/concordium';
import { buildBasicAccountSigner, AccountAddress } from '@concordium/web-sdk';
import { ConcordiumGRPCNodeClient, credentials } from '@concordium/web-sdk/nodejs';
import fs from 'fs';
const acc = (n) => JSON.parse(fs.readFileSync(`.secrets/${n}.account.json`, 'utf8'));
const sponsor = acc('sponsor'), seller = acc('seller'), agent = acc('agent');
const network = CONCORDIUM_TESTNET_CAIP2;
const [host, port] = parseGrpcUrl(getConcordiumGrpcUrl(network));
const node = new ConcordiumGRPCNodeClient(host, port, credentials.createSsl(), { timeout: 30000 });
const bal = async (a) => { const i = await node.getAccountInfo(AccountAddress.fromBase58(a)); return BigInt(i.accountAmount.microCcdAmount ?? i.accountAmount); };

const fac = new Facilitator({ signer: toConcordiumFacilitatorSigner(sponsor.address, sponsor.signKey, { host, port, useTls: true, network }) });
console.log('facilitator extra', JSON.stringify(fac.getExtra(network)), 'signers', fac.getSigners(network));
const requirements = { scheme: 'exact', network, amount: '10000', asset: 'CCD', payTo: seller.address, maxTimeoutSeconds: 300, extra: { ...(fac.getExtra(network) ?? {}), feePayer: sponsor.address } };
const client = new Client({ accountAddress: AccountAddress.fromBase58(agent.address), signer: buildBasicAccountSigner(agent.signKey) });

const before = { agent: await bal(agent.address), seller: await bal(seller.address), sponsor: await bal(sponsor.address) };
const pp = await client.createPaymentPayload(2, requirements);
const payload = { ...pp, accepted: requirements };
console.log('payload header', JSON.stringify(pp.payload.signedTransaction.header));
console.log('payload body', JSON.stringify(pp.payload.signedTransaction.payload));

// negative 1: tampered amount in requirements
const bad1 = await fac.verify(payload, { ...requirements, amount: '20000' });
console.log('NEG wrong amount ->', JSON.stringify(bad1));
// negative 2: wrong recipient
const bad2 = await fac.verify(payload, { ...requirements, payTo: sponsor.address });
console.log('NEG wrong payTo ->', JSON.stringify(bad2));
// negative 3: requirements name a different feePayer than the sponsor in the tx (spec rule vs package rule)
const bad3 = await fac.verify(payload, { ...requirements, extra: { feePayer: seller.address } });
console.log('NEG feePayer mismatch in requirements ->', JSON.stringify(bad3));

const v = await fac.verify(payload, requirements);
console.log('verify', JSON.stringify(v));
const t0 = Date.now();
const s = await fac.settle(payload, requirements);
console.log('settle', JSON.stringify(s), 'ms', Date.now() - t0);
// negative 4: replay the same payload
const replay = await fac.settle(payload, requirements);
console.log('NEG replay ->', JSON.stringify(replay));
const after = { agent: await bal(agent.address), seller: await bal(seller.address), sponsor: await bal(sponsor.address) };
for (const k of Object.keys(before)) console.log('delta', k, (after[k] - before[k]).toString(), 'microCCD');
process.exit(0);
