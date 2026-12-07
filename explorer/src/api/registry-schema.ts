// GET /api/registry-schema  The CIS-8004 registry's own schema for agentOf, read from the module on
// chain (getModuleSource + embedded schema), with the fields in their real order. Genchi for D-031:
// the display CCDScan shows sorts fields by name; a contract reading agentOf needs the byte order.
import { ContractAddress, getEmbeddedModuleSchema, parseRawModuleSchema } from '@concordium/web-sdk';
import { REGISTRY, grpc, route } from '../lib.ts';

export default route(async () => {
  const info: any = await grpc().getInstanceInfo(ContractAddress.create(REGISTRY.index, REGISTRY.subindex));
  const source = await grpc().getModuleSource(info.sourceModule);
  const raw = await getEmbeddedModuleSchema(source);
  if (!raw) throw new Error('no embedded schema');
  const parsed: any = parseRawModuleSchema(raw);
  const contracts = parsed.module.contracts;
  const c = contracts instanceof Map ? contracts.get('CIS-8004') : contracts['CIS-8004'];
  const recv = c.receive instanceof Map ? c.receive.get('agentOf') : c.receive.agentOf;
  const plain = (x: unknown) => JSON.parse(JSON.stringify(x, (_, v) => (v instanceof Map ? Object.fromEntries(v) : typeof v === 'bigint' ? v.toString() : v)));
  return { body: { registry: `${REGISTRY.index},${REGISTRY.subindex}`, schemaVersion: parsed.version, agentOf: plain(recv), schemaHex: Buffer.from(raw.buffer as ArrayBuffer).toString('hex') }, cache: 3600 };
});
