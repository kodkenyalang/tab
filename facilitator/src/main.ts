// Start the facilitator. Config comes from the environment and is validated before anything else
// happens (AGENT.md §8): a missing or malformed value stops the process with a message.
//
//   TAB_LEDGER            tab-ledger instance, "<index>,<subindex>"           (required)
//   TAB_OPERATOR_KEY      JSON file {address, signKey}: the ledger's owner     (required)
//   TAB_SPONSOR_KEY       JSON file {address, signKey}: pays settlement fees   (required, must differ from operator)
//   TAB_DB                SQLite file                                         (default ./tab.db)
//   TAB_PORT              default 4020; TAB_HOST default 127.0.0.1
//   TAB_ALLOWED_IDPS      comma-separated identity provider ids              (default 0,3,5: testnet)
//   TAB_TICK_MS           scheduler interval                                  (default 5000)
//   TAB_CHAOS             testnet fault injection: exit_after_submit          (unset in normal runs)
import fs from 'node:fs';
import { GrpcChainReader, testnetClient } from './chain.ts';
import { ExactSettler } from './exact.ts';
import { GrpcLedger, parseLedgerAddress } from './ledger.ts';
import { TESTNET } from './networks.ts';
import { createServer } from './server.ts';
import { DEFAULT_SERVICE_CONFIG, TabService } from './service.ts';
import { TabStore } from './store.ts';
import { VOUCHER_TAG } from './voucher.ts';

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
const idps = (process.env.TAB_ALLOWED_IDPS ?? '0,3,5').split(',').map((s) => Number(s.trim()));
if (idps.some((n) => !Number.isInteger(n) || n < 0)) fail('TAB_ALLOWED_IDPS must be comma-separated integers');
const tickMs = Number(process.env.TAB_TICK_MS ?? 5000);
if (!Number.isInteger(tickMs) || tickMs < 500) fail('TAB_TICK_MS must be an integer >= 500');
const chaos = process.env.TAB_CHAOS;
if (chaos !== undefined && chaos !== 'exit_after_submit') fail('TAB_CHAOS may only be exit_after_submit');

const node = testnetClient(30_000);
const ledger = new GrpcLedger(node, ledgerArg, operator);
// Startup check: the operator must own this ledger, or every openTab would be refused.
const probe = await ledger.dryRun('openTab', Buffer.alloc(0)).catch((e) => `unreachable: ${(e as Error).message}`);
if (probe === 'Unauthorized') fail(`${operator.address} does not own ledger ${ledgerArg}`);
if (probe !== 'ParseParams') fail(`ledger ${ledgerArg} probe returned ${probe}; is it a tab-ledger instance on testnet?`);

const store = new TabStore(process.env.TAB_DB ?? './tab.db');
const svc = new TabService({
  store, ledger,
  chain: new GrpcChainReader(node, idps),
  settler: new ExactSettler({ sponsor, chaos: chaos as 'exit_after_submit' | undefined }),
  now: Date.now,
  config: { ...DEFAULT_SERVICE_CONFIG, network: TESTNET.caip2 },
});

const supported = {
  kinds: [{
    x402Version: 2, scheme: 'batch-settlement', network: TESTNET.caip2,
    extra: { ledger: ledgerArg, voucherFormat: VOUCHER_TAG, settlementScheme: 'exact', feePayer: sponsor.address, assets: ['CCD'] },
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

createServer(svc, supported, log).listen(port, host, () => {
  log(`tab facilitator on http://${host}:${port} ledger ${ledgerArg} operator ${operator.address} sponsor ${sponsor.address}${chaos ? ` CHAOS=${chaos}` : ''}`);
});
