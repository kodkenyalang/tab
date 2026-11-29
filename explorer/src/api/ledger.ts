// GET /api/ledger?ledger=13057,0  Every tab on a tab-ledger instance, rebuilt from its on-chain
// events (CCDScan), decoded with the facilitator's own event codec. Works for 0.1.0 and 0.2.0.
import { decodeLedgerEvent, LEDGER_MODULES, parseLedgerAddress } from '../../../facilitator/src/ledger.ts';
import { TESTNET } from '../../../facilitator/src/networks.ts';
import { BadRequest, ccdscan, ledgerParam, route } from '../lib.ts';

export default route(async (q) => {
  const address = ledgerParam(q);
  const a = parseLedgerAddress(address);
  const take = Math.min(Number(q.get('take') ?? 200) || 200, 500);
  const d = await ccdscan(`{ contract(contractAddressIndex: ${a.index}, contractAddressSubIndex: ${a.subindex}) {
    creator { asString } transactionHash blockSlotTime snapshot { moduleReference contractName }
    contractEvents(skip: 0, take: ${take}) { totalCount items { transactionHash blockSlotTime event { __typename ... on ContractUpdated { receiveName eventsAsHex { nodes } } } } }
    contractRejectEvents(skip: 0, take: 1) { totalCount } } }`);
  const c = d.contract;
  if (!c) throw new BadRequest(`no contract ${address} on testnet`);
  const moduleRef = c.snapshot.moduleReference;
  const version = LEDGER_MODULES[moduleRef] ?? null;
  if (c.snapshot.contractName !== 'tab_ledger' || !version) {
    return { body: { ledger: address, moduleRef, contractName: c.snapshot.contractName, error: 'not a known tab-ledger module' }, status: 404 };
  }
  const tabs = new Map<string, any>();
  const events: any[] = [];
  for (const it of [...c.contractEvents.items].reverse()) {
    if (it.event.__typename !== 'ContractUpdated') continue;
    for (const hex of it.event.eventsAsHex.nodes) {
      let e;
      try { e = decodeLedgerEvent(Buffer.from(hex, 'hex'), version); } catch (err) { events.push({ tx: it.transactionHash, at: it.blockSlotTime, error: String((err as Error).message) }); continue; }
      events.push({ tx: it.transactionHash, at: it.blockSlotTime, ...e });
      const t = tabs.get(e.tabId) ?? { tabId: e.tabId, vouchers: 0, settled: 0n, explorer: [] as string[] };
      t.explorer.push(TESTNET.explorerTx(it.transactionHash));
      if (e.type === 'TabOpened') Object.assign(t, { openedAt: it.blockSlotTime, openTx: it.transactionHash, agent: e.agent, payTo: e.payTo, limit: e.limit, agentToken: e.agentToken, owner: e.owner });
      if (e.type === 'VoucherRecorded') Object.assign(t, { vouchers: t.vouchers + 1, seq: e.seq, cumulativeAmount: e.cumulativeAmount });
      if (e.type === 'SettlementRecorded') Object.assign(t, { settled: e.settledAmount, settlementTx: e.txHash });
      if (e.type === 'AgentDelinquent') Object.assign(t, { delinquent: { kind: e.kind, outstanding: e.outstanding, at: it.blockSlotTime, tx: it.transactionHash } });
      tabs.set(e.tabId, t);
    }
  }
  return {
    body: {
      ledger: address, network: TESTNET.caip2, version, moduleRef, creator: c.creator.asString, createdAt: c.blockSlotTime, initTx: c.transactionHash,
      eventCount: c.contractEvents.totalCount, rejectCount: c.contractRejectEvents.totalCount,
      tabs: [...tabs.values()].reverse(), events: events.reverse(),
      note: 'Only what is on chain: a tab settled in time writes nothing after openTab (D-024), so its vouchers and settlement are not here.',
    },
    cache: 30,
  };
});
