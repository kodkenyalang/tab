// TESTNET ONLY. Creates a test identity at the Concordium testnet IDP (ip 0) from a local seed,
// then deploys credential 0 to create an account. Secrets stay in .secrets/ (gitignored).
// usage: node mk_account.mjs <name> [identityExpiry YYYY-MM] [--fund]
import { ConcordiumGRPCNodeClient, credentials } from '@concordium/web-sdk/nodejs';
import { createIdentityRequest, createCredentialPayload, signCredentialTransaction, serializeCredentialDeploymentPayload,
  getAccountAddress, ConcordiumHdWallet, TransactionExpiry, AccountAddress } from '@concordium/web-sdk';
import fs from 'fs'; import crypto from 'crypto';
const [,, name, maybeExpiry] = process.argv;
const expiryArg = /^\d{4}-\d{2}$/.test(maybeExpiry ?? '') ? maybeExpiry : undefined;
const NET = 'Testnet';
const seedFile = `.secrets/${name}.seed`, idFile = `.secrets/${name}.id.json`, accFile = `.secrets/${name}.account.json`;
if (!fs.existsSync(seedFile)) fs.writeFileSync(seedFile, crypto.randomBytes(64).toString('hex'), { mode: 0o600 });
const seed = fs.readFileSync(seedFile, 'utf8').trim();
const ip = JSON.parse(fs.readFileSync('ip0.json', 'utf8'));
const c = new ConcordiumGRPCNodeClient('grpc.testnet.concordium.com', 20000, credentials.createSsl(), { timeout: 30000 });
const globalContext = await c.getCryptographicParameters();
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

// Idempotent (7 Dec): the account address follows from the seed alone (credential 0 of identity 0
// at ip 0), so a rerun with an existing seed finds the account on chain and issues no new identity.
// Then, with --fund, ask the testnet faucet for CCD if the balance is under 1,000 CCD.
const FUND = process.argv.includes('--fund');
const hd = ConcordiumHdWallet.fromHex(seed, NET);
const derived = getAccountAddress(hd.getCredentialId(ip.ipInfo.ipIdentity, 0, 0, globalContext).toString('hex')).address;
const derivedKey = hd.getAccountSigningKey(ip.ipInfo.ipIdentity, 0, 0).toString('hex');
const balanceOf = async () => (await c.getAccountInfo(AccountAddress.fromBase58(derived))).accountAmount.microCcdAmount;
async function fund() {
  if (!FUND) return;
  const before = await balanceOf();
  if (before >= 1_000_000_000n) { console.log('funded already', before.toString(), 'µCCD'); return; }
  const r = await fetch(`https://wallet-proxy.testnet.concordium.com/v0/testnetGTUDrop/${derived}`, { method: 'PUT' });
  console.log('faucet', r.status, (await r.text()).slice(0, 200));
  for (let i = 0; i < 40; i++) { await sleep(3000); const b = await balanceOf(); if (b > before) { console.log('balance', b.toString(), 'µCCD'); return; } }
  throw new Error('faucet transfer not seen within 120 s');
}
if (await c.getAccountInfo(AccountAddress.fromBase58(derived)).then(() => true, () => false)) {
  console.log('account exists', derived);
  fs.writeFileSync(accFile, JSON.stringify({ name, address: derived, signKey: derivedKey }), { mode: 0o600 });
  await fund();
  process.exit(0);
}

let idObject;
if (fs.existsSync(idFile)) idObject = JSON.parse(fs.readFileSync(idFile, 'utf8'));
else {
  const req = createIdentityRequest({ ipInfo: ip.ipInfo, globalContext, arsInfos: ip.arsInfos, arThreshold: 2, seed, net: NET, identityIndex: 0 });
  const p = new URLSearchParams({ scope: 'identity', response_type: 'code', redirect_uri: 'http://localhost:4173/cb', state: JSON.stringify({ idObjectRequest: req }) });
  const r1 = await fetch(ip.metadata.issuanceStart + '?' + p, { redirect: 'manual' });
  const formUrl = r1.headers.get('location');
  if (r1.status !== 302) throw new Error('issuanceStart ' + r1.status + ' ' + (await r1.text()).slice(0, 300));
  const [, idCredPub, sig] = formUrl.match(/\/v1\/([0-9a-f]+)\/([0-9a-f]+)$/);
  const d = new Date(); const defExp = `${d.getFullYear() + 1}-${String(d.getMonth() + 1).padStart(2, '0')}`;
  const form = new URLSearchParams({ id_cred_pub: idCredPub, endpoint_version: 'v1', id_cred_pub_signature: sig, fail_delay: '10',
    expiry: expiryArg || defExp, firstName: 'Test', lastName: name, sex: '0', dob: '19700101', countryOfResidence: 'DK', nationality: 'DK',
    idDocType: '1', idDocNo: '12345', idDocIssuer: 'DK', idDocIssuedAt: '20200101', idDocExpiresAt: '20300101', nationalIdNo: 'N-1234', taxIdNo: 'T-1234' });
  let r = await fetch('https://id-verifier.testnet.concordium.com/api/submit', { method: 'POST', body: form, redirect: 'manual' });
  let loc = r.headers.get('location'); let hops = 0;
  while (loc && !loc.startsWith('http://localhost') && hops++ < 5) { r = await fetch(loc, { redirect: 'manual' }); loc = r.headers.get('location'); }
  if (!loc) throw new Error('no redirect after submit: ' + r.status + ' ' + (await r.text()).slice(0, 400));
  const codeUri = decodeURIComponent(loc.split('code_uri=')[1]);
  console.log('polling', codeUri);
  for (let i = 0; i < 40; i++) {
    const j = await (await fetch(codeUri)).json();
    if (j.status === 'done') { idObject = j.token.identityObject.value; break; }
    if (j.status === 'error') throw new Error(JSON.stringify(j));
    await sleep(3000);
  }
  if (!idObject) throw new Error('identity not issued in time');
  fs.writeFileSync(idFile, JSON.stringify(idObject), { mode: 0o600 });
}
console.log('identity ok, validTo', idObject.attributeList.validTo);

const expiry = TransactionExpiry.futureMinutes(30);
const payload = createCredentialPayload({ ipInfo: ip.ipInfo, globalContext, arsInfos: ip.arsInfos, idObject, revealedAttributes: [], credNumber: 0, seedAsHex: seed, net: NET, identityIndex: 0 }, expiry);
const wallet = ConcordiumHdWallet.fromHex(seed, NET);
const signKey = wallet.getAccountSigningKey(ip.ipInfo.ipIdentity, 0, 0).toString('hex');
const address = getAccountAddress(payload.unsignedCdi.credId).address;
const sigHex = await signCredentialTransaction({ unsignedCdi: payload.unsignedCdi, expiry }, signKey);
const raw = serializeCredentialDeploymentPayload([sigHex], { unsignedCdi: payload.unsignedCdi, expiry });
const hash = await c.sendCredentialDeploymentTransaction(raw, expiry);
console.log('deploy tx', hash.toString(), 'address', address);
fs.writeFileSync(accFile, JSON.stringify({ name, address, signKey, deployTx: hash.toString() }), { mode: 0o600 });
const st = await c.waitForTransactionFinalization(hash, 60000);
console.log('finalized', st.summary?.type ?? JSON.stringify(st).slice(0, 200));
if (address !== derived) throw new Error(`derived address ${derived} differs from the deployed ${address}`);
await fund();
process.exit(0);
