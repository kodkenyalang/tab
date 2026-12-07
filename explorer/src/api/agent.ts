// GET /api/agent?token=42[&account=<base58>][&ledger=i,s]  The facilitator's own registry check, run
// live: agentOf on CIS-8004 testnet decoded with the registry's embedded schema (GrpcRegistry), the
// binding rule (checkAgent) for an account, and the ledger's record of the token if it is a 0.2.0 ledger.
import { ContractAddress, Energy, Parameter, ReceiveName, ReturnValue } from '@concordium/web-sdk';
import { GrpcRegistry, checkAgent, encodeTokenIdU64, parseAgentRef } from '../../../facilitator/src/registry.ts';
import { BadRequest, REGISTRY, grpc, ledgerReader, ledgerVersion, route } from '../lib.ts';

const registry = new GrpcRegistry(grpc(), REGISTRY);

export default route(async (q) => {
  let token: bigint;
  try { token = parseAgentRef({ agentTokenId: q.get('token') ?? undefined, agentBadge: q.get('badge') ?? undefined }, `${REGISTRY.index},${REGISTRY.subindex}`); }
  catch (e) { throw new BadRequest((e as Error).message); }
  const agent = await registry.agent(token);
  const account = q.get('account');
  const out: any = { registry: `${REGISTRY.index},${REGISTRY.subindex}`, token, agent, check: account ? checkAgent(agent, account, token) : undefined };
  if (q.get('raw') === '1') {
    // Genchi: the bytes the contract returned, so anyone can compare them with the decoding above.
    const r = await grpc().invokeContract({ contract: ContractAddress.create(REGISTRY.index, REGISTRY.subindex), method: ReceiveName.fromString('CIS-8004.agentOf'), parameter: Parameter.fromBuffer(encodeTokenIdU64(token)), energy: Energy.create(100_000n) });
    out.raw = r.tag === 'success' && r.returnValue ? Buffer.from(ReturnValue.toBuffer(r.returnValue)).toString('hex') : { tag: r.tag, reason: (r as any).reason };
  }
  const ledger = q.get('ledger');
  if (ledger) {
    const v = await ledgerVersion(ledger);
    out.ledgerRecord = v.version === '0.2.0' ? await ledgerReader(ledger).viewAgent(token) : { error: `ledger ${ledger} is ${v.version ?? 'unknown'}; per-agent records start with 0.2.0` };
  }
  return { body: out };
});
