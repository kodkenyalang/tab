// GET /api/status  Is the explorer reaching testnet? One gRPC read and one CCDScan read.
import { CCDSCAN, ccdscan, grpc, route } from '../lib.ts';

export default route(async () => {
  const t0 = Date.now();
  const [node, scan] = await Promise.allSettled([
    grpc().getConsensusStatus().then((s: any) => ({ lastFinalizedBlockHeight: s.lastFinalizedBlockHeight, protocolVersion: s.protocolVersion })),
    ccdscan('{ blocks(first: 1) { nodes { blockHeight blockSlotTime } } }').then((d) => d.blocks.nodes[0]),
  ]);
  const show = (r: PromiseSettledResult<unknown>) => (r.status === 'fulfilled' ? { ok: true, ...(r.value as object) } : { ok: false, error: String((r.reason as Error)?.message ?? r.reason).slice(0, 200) });
  return { body: { network: 'Concordium testnet', grpc: show(node), ccdscan: { endpoint: CCDSCAN, ...show(scan) }, ms: Date.now() - t0 }, cache: 10 };
});
