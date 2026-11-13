// Fee economics: what does one sponsored transfer cost, in EUR, on each network?
import { ConcordiumGRPCNodeClient, credentials } from '@concordium/web-sdk/nodejs';
import { TransactionHash } from '@concordium/web-sdk';
const nets = { testnet: 'grpc.testnet.concordium.com', mainnet: 'grpc.mainnet.concordium.software' };
const num = (r) => Number(r.numerator) / Number(r.denominator);
for (const [n, host] of Object.entries(nets)) {
  const c = new ConcordiumGRPCNodeClient(host, 20000, credentials.createSsl(), { timeout: 30000 });
  const p = await c.getBlockChainParameters();
  const eurPerEnergy = num(p.euroPerEnergy), microPerEur = num(p.microGTUPerEuro);
  console.log(n, 'protocol', (await c.getConsensusStatus()).protocolVersion.toString(), 'euroPerEnergy', eurPerEnergy, 'microCCD/EUR', microPerEur.toFixed(0), '=> CCD price EUR', (1e6 / microPerEur).toFixed(6));
  if (n === 'testnet' && process.argv[2]) {
    const st = await c.getBlockItemStatus(TransactionHash.fromHexString(process.argv[2]));
    const s = st.outcome.summary;
    const energy = Number(s.energyCost.value ?? s.energyCost), cost = Number(s.cost.microCcdAmount ?? s.cost);
    console.log(' tx energy', energy, 'cost microCCD', cost, 'EUR', (energy * eurPerEnergy).toFixed(6), 'sponsor', JSON.stringify(s.sponsorDetails ?? s.sponsor ?? null, (k, v) => typeof v === 'bigint' ? v.toString() : v));
    globalThis.energy = energy;
  }
  if (globalThis.energy) console.log(' same tx on', n, ':', (globalThis.energy * eurPerEnergy * microPerEur / 1e6).toFixed(4), 'CCD =', (globalThis.energy * eurPerEnergy).toFixed(6), 'EUR');
}
process.exit(0);
