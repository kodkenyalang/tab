// GET /api/tab?ledger=13057,0&id=<32 hex>  One tab as the contract holds it right now (viewTab, gRPC).
import { decodeViewTabV1 } from '../../../facilitator/src/ledger.ts';
import { BadRequest, ledgerParam, ledgerReader, ledgerVersion, route } from '../lib.ts';
import { Parameter, ReceiveName, ReturnValue, ContractAddress, Energy } from '@concordium/web-sdk';
import { grpc } from '../lib.ts';
import { parseLedgerAddress } from '../../../facilitator/src/ledger.ts';

export default route(async (q) => {
  const ledger = ledgerParam(q);
  const id = q.get('id') ?? '';
  if (!/^[0-9a-f]{32}$/.test(id)) throw new BadRequest('id must be 32 lowercase hex chars');
  const v = await ledgerVersion(ledger);
  if (!v.version) return { status: 404, body: { ledger, moduleRef: v.moduleRef, error: 'not a known tab-ledger module' } };
  if (v.version === '0.2.0') return { body: { ledger, version: v.version, tab: await ledgerReader(ledger).viewTab(id) } };
  const a = parseLedgerAddress(ledger);
  const r = await grpc().invokeContract({ contract: ContractAddress.create(a.index, a.subindex), method: ReceiveName.fromString('tab_ledger.viewTab'), parameter: Parameter.fromBuffer(Buffer.from(id, 'hex')), energy: Energy.create(30000n) });
  if (r.tag !== 'success' || !r.returnValue) throw new Error('viewTab failed');
  return { body: { ledger, version: v.version, tab: decodeViewTabV1(Buffer.from(ReturnValue.toBuffer(r.returnValue))) } };
});
