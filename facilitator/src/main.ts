// Start the facilitator. Config comes from the environment and is validated before anything else
// happens (AGENT.md §8): a missing or malformed value stops the process with a message.
//
//   TAB_LEDGER            tab-ledger 0.2.0 instance, "<index>,<subindex>"     (required)
//   TAB_OPERATOR_KEY      JSON file {address, signKey}: the ledger's owner     (required)
//   TAB_SPONSOR_KEY       JSON file {address, signKey}: pays settlement fees   (required, must differ from operator)
//   TAB_DB                SQLite file                                         (default ./tab.db)
//   TAB_PORT              default 4020; TAB_HOST default 127.0.0.1
//   TAB_SELLER_KEYS       JSON file [{name, payTo, keySha256}]: seller API keys (D-029). Required
//                         to bind any host other than loopback. `node src/main.ts --hash-key <key>`
//                         prints the keySha256 for a key.
//                         The file is re-read when it changes (key rotation without a restart, D-034).
//   TAB_ADMIN_KEY_SHA256  SHA-256 of the operator key for POST /tabs/:id/resolve (D-033); unset: route off
//   TAB_ASSETS            settlement assets, e.g. "CCD,EURQ:eur:6"           (default CCD; D-023: only
//                         euro-pegged tokens can be priced from chain parameters)
//   TAB_ALLOW_LOOPBACK_WEBHOOKS=1  accept http webhooks on 127.0.0.1 (local demos only; off by default, SSRF)
//   TAB_TRUST_PROXY=1     behind a reverse proxy on this host: take the client address from X-Forwarded-For
//                         when the connection comes from loopback (rate limits per client, D-034)
//   TAB_REGISTRY          CIS-8004 instance, "<index>,<subindex>"             (default: testnet 12802,0)
//   TAB_MAX_OWNER_EXPOSURE most credit per owner identity, µCCD              (default 3000000000)
//   TAB_ALLOWED_IDPS      comma-separated identity provider ids              (default 0,3,5: testnet)
//   TAB_TICK_MS           scheduler interval                                  (default 5000)
//   TAB_CHAOS             testnet fault injection: exit_after_submit          (unset in normal runs)
import fs from 'node:fs';
import { atomic } from './amount.ts';
import { GrpcChainReader, testnetClient } from './chain.ts';
import { ExactSettler } from './exact.ts';
import { GrpcLedger, parseLedgerAddress } from './ledger.ts';
import { TESTNET } from './networks.ts';
import { HttpNotifier } from './notify.ts';
import { CachedRegistry, GrpcRegistry } from './registry.ts';
import { createServer, parseSellerKeys, sha256hex, type SellerKey } from './server.ts';
import { parseAssets } from './settlement.ts';
import { DEFAULT_SERVICE_CONFIG, TabService } from './service.ts';
import { TabStore } from './store.ts';
import { VOUCHER_TAG } from './voucher.ts';

if (process.argv[2] === '--hash-key') {
  const k = process.argv[3] ?? '';
  if (k.length < 16) { console.error('a seller key must be at least 16 characters'); process.exit(2); }
  console.log(sha256hex(k));
  process.exit(0);
}

function fail(msg: string): never {
  console.error(`config error: ${msg}`);
  process.exit(2);
}
function keyFile(name: string): { address: string; signKey: string } {
  const p = process.env[name];
  if (!p) fail(`${name} is required (path to a JSON file with address and signKey)`);
  let k: any;
  try { k = JSON.parse(fs.readFileSync(p, 'utf8')); } catch (e) { fail(`${name}: cannot read ${p}: ${(e as Error).message}`); }
  if (typeof k?.address !== 'string' || !/^[0-9a-f]{64}$/.test(k?.signKey ?? '')) fail(`${name}: ${p} needs "address" and a 64-hex "signKey"`);
  return { address: k.address, signKey: k.signKey };
}

const ledgerArg = process.env.TAB_LEDGER ?? fail('TAB_LEDGER is required, e.g. 13057,0');
try { parseLedgerAddress(ledgerArg); } catch (e) { fail((e as Error).message); }
const operator = keyFile('TAB_OPERATOR_KEY');
const sponsor = keyFile('TAB_SPONSOR_KEY');
if (operator.address === sponsor.address) fail('operator and sponsor must be different accounts (AGENT.md §11)');
const port = Number(process.env.TAB_PORT ?? 4020);
if (!Number.isInteger(port) || port < 1 || port > 65535) fail('TAB_PORT must be a port number');
const host = process.env.TAB_HOST ?? '127.0.0.1';
let sellers: SellerKey[] | null = null;
const sellersFile = process.env.TAB_SELLER_KEYS;
let sellersMtime = 0;
if (sellersFile) {
  try { sellers = parseSellerKeys(JSON.parse(fs.readFileSync(sellersFile, 'utf8'))); sellersMtime = fs.statSync(sellersFile).mtimeMs; } catch (e) { fail(`TAB_SELLER_KEYS: ${(e as Error).message}`); }
}
const adminKeySha256 = process.env.TAB_ADMIN_KEY_SHA256 ?? null;
const flag = (k: string) => { const v = process.env[k]; if (v !== undefined && v !== '0' && v !== '1') fail(`${k} must be 0 or 1`); return v === '1'; };
const allowLoopbackWebhooks = flag('TAB_ALLOW_LOOPBACK_WEBHOOKS');
const trustProxy = flag('TAB_TRUST_PROXY');
let assets;
try { assets = parseAssets(process.env.TAB_ASSETS ?? 'CCD'); } catch (e) { fail(`TAB_ASSETS: ${(e as Error).message}`); }
if (adminKeySha256 !== null && !/^[0-9a-f]{64}$/.test(adminKeySha256)) fail('TAB_ADMIN_KEY_SHA256 must be 64 lowercase hex chars (node src/main.ts --hash-key <key>)');
const loopback = host === '127.0.0.1' || host === '::1' || host === 'localhost';
// Poka-yoke (D-029): an open facilitator on a public address is an open fee sink.
if (!loopback && !sellers) fail(`TAB_HOST=${host} is not loopback; set TAB_SELLER_KEYS so only known sellers can use it`);
const registryArg = process.env.TAB_REGISTRY ?? `${TESTNET.cis8004.index},${TESTNET.cis8004.subindex}`;
let registryAddr;
try { registryAddr = parseLedgerAddress(registryArg); } catch (e) { fail(`TAB_REGISTRY: ${(e as Error).message}`); }
let maxOwnerExposure;
try { maxOwnerExposure = atomic(process.env.TAB_MAX_OWNER_EXPOSURE ?? DEFAULT_SERVICE_CONFIG.maxOwnerExposure.toString()); } catch { fail('TAB_MAX_OWNER_EXPOSURE must be a decimal amount in µCCD'); }
const idps = (process.env.TAB_ALLOWED_IDPS ?? '0,3,5').split(',').map((s) => Number(s.trim()));
if (idps.some((n) => !Number.isInteger(n) || n < 0)) fail('TAB_ALLOWED_IDPS must be comma-separated integers');
const tickMs = Number(process.env.TAB_TICK_MS ?? 5000);
if (!Number.isInteger(tickMs) || tickMs < 500) fail('TAB_TICK_MS must be an integer >= 500');
const chaos = process.env.TAB_CHAOS;
if (chaos !== undefined && chaos !== 'exit_after_submit') fail('TAB_CHAOS may only be exit_after_submit');

const node = testnetClient(30_000);
const ledger = new GrpcLedger(node, ledgerArg, operator);
// Startup check: a tab-ledger 0.2.0 instance on this network, owned by the operator, for this registry.
const info = await ledger.viewLedger().catch((e) => fail(`ledger ${ledgerArg}: viewLedger failed (${(e as Error).message}); is it a tab-ledger 0.2.0 instance on testnet?`));
if (info.owner !== operator.address) fail(`${operator.address} does not own ledger ${ledgerArg} (owner ${info.owner})`);
if (info.network !== TESTNET.caip2) fail(`ledger ${ledgerArg} is for ${info.network}, not ${TESTNET.caip2}`);
if (info.registry !== registryArg) fail(`ledger ${ledgerArg} names registry ${info.registry}, TAB_REGISTRY is ${registryArg}`);

const store = new TabStore(process.env.TAB_DB ?? './tab.db');
const svc = new TabService({
  store, ledger,
  chain: new GrpcChainReader(node, idps, 60_000, assets),
  registry: new CachedRegistry(new GrpcRegistry(node, registryAddr), 60_000),
  notifier: new HttpNotifier(5000, { allowLoopback: allowLoopbackWebhooks }),
  settler: new ExactSettler({ sponsor, chaos: chaos as 'exit_after_submit' | undefined }),
  now: Date.now,
  config: { ...DEFAULT_SERVICE_CONFIG, maxOwnerExposure, assets: Object.keys(assets), allowLoopbackWebhooks, network: TESTNET.caip2 },
});

const supported = {
  kinds: [{
    x402Version: 2, scheme: 'batch-settlement', network: TESTNET.caip2,
    extra: { ledger: ledgerArg, registry: registryArg, voucherFormat: VOUCHER_TAG, settlementScheme: 'exact', feePayer: sponsor.address, assets: Object.keys(assets) },
  }],
  extensions: [],
  signers: { [TESTNET.caip2]: [sponsor.address] },
};

const log = (line: string) => console.log(`${new Date().toISOString()} ${line}`);
let ticking = false;
async function tick() {
  if (ticking) return;
  ticking = true;
  try { for (const a of await svc.tick()) log(`tick ${a.tabId} ${a.action}${a.error ? ` ${a.error}` : ''}`); }
  catch (e) { log(`tick error ${(e as Error).message}`); }
  finally { ticking = false; }
}
await tick(); // recover anything a previous run left in flight before serving requests
setInterval(tick, tickMs).unref();

// Seller keys: re-read when the file changes. A bad file is logged and the old keys stay in force.
if (sellersFile) {
  setInterval(() => {
    try {
      const m = fs.statSync(sellersFile).mtimeMs;
      if (m === sellersMtime) return;
      sellers = parseSellerKeys(JSON.parse(fs.readFileSync(sellersFile, 'utf8')));
      sellersMtime = m;
      log(`seller keys reloaded: ${sellers.map((k) => k.name).join(',')}`);
    } catch (e) { log(`seller keys NOT reloaded, keeping the old ones: ${(e as Error).message}`); }
  }, 10_000).unref();
}

createServer(svc, supported, { log, sellers: () => sellers, adminKeySha256, rateStore: store, trustProxy }).listen(port, host, () => {
  log(`tab facilitator on http://${host}:${port} ledger ${ledgerArg} registry ${registryArg} operator ${operator.address} sponsor ${sponsor.address} sellers ${sellers ? sellers.map((s) => s.name).join(',') : 'open (loopback only)'}${chaos ? ` CHAOS=${chaos}` : ''}`);
});
