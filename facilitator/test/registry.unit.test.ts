// Registry check (D-026): pure rules, reference parsing, the schema-JSON mapping and the cache.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  CachedRegistry, agentFromSchemaJson, checkAgent, encodeTokenIdU64, parseAgentRef, tokenIdFromHex, type Registry, type RegistryAgent,
} from '../src/registry.ts';

const fx = JSON.parse(fs.readFileSync(new URL('./fixtures.testnet.json', import.meta.url), 'utf8'));
const rec = (over: Partial<RegistryAgent> = {}): RegistryAgent => ({ tokenId: 42n, owner: fx.agent, agentWallet: null, status: 'Active', ...over });

test('checkAgent: active and bound as owner or as agentWallet; otherwise the reason says which rule failed', () => {
  assert.deepEqual(checkAgent(rec(), fx.agent, 42n), { ok: true, owner: fx.agent, binding: 'owner' });
  assert.deepEqual(checkAgent(rec({ owner: fx.sponsor, agentWallet: fx.agent }), fx.agent, 42n), { ok: true, owner: fx.sponsor, binding: 'agent_wallet' });
  const no = (r: ReturnType<typeof checkAgent>) => (r.ok ? null : r.reason);
  assert.equal(no(checkAgent(null, fx.agent, 42n)), 'agent_not_registered');
  assert.equal(no(checkAgent(rec({ status: 'Revoked' }), fx.agent, 42n)), 'agent_revoked');
  assert.equal(no(checkAgent(rec({ owner: fx.sponsor, agentWallet: fx.seller }), fx.agent, 42n)), 'agent_not_bound');
});

test('parseAgentRef: decimal token id within u64, or a badge on the configured registry', () => {
  assert.equal(parseAgentRef({ agentTokenId: '42' }, '12802,0'), 42n);
  for (const bad of ['', '042', '-1', '1.5', '18446744073709551616', 42]) assert.throws(() => parseAgentRef({ agentTokenId: bad as any }, '12802,0'));
  assert.equal(parseAgentRef({ agentBadge: 'JyP9UgNRAN9MhhXHfGpp3' }, '12802,0'), 42n);
  // The example badge in the Concordium docs: mainnet registry 10082,0, token 484.
  assert.equal(parseAgentRef({ agentBadge: 'Mf22soLh1NuZYFgBK8iSs' }, '10082,0'), 484n);
  assert.throws(() => parseAgentRef({ agentBadge: 'Mf22soLh1NuZYFgBK8iSs' }, '12802,0'), /10082,0/);
  assert.throws(() => parseAgentRef({ agentBadge: 'notabadge' }, '12802,0'), /token address/);
});

test('token ids are TokenIdU64: 8 bytes little-endian, length-prefixed in a parameter', () => {
  assert.equal(tokenIdFromHex('2a00000000000000'), 42n);
  assert.throws(() => tokenIdFromHex('2a'));
  assert.equal(encodeTokenIdU64(42n).toString('hex'), '08' + '2a00000000000000');
});

test('agentFromSchemaJson: Option<AgentView> and a bare AgentView, as seen on the live contract and in the standard', () => {
  const view = { owner_account: fx.sponsor, agent_uri: { Some: ['https://x'] }, metadata_hash: { None: [] }, agent_wallet: { Some: [fx.agent] }, status: { Active: [] } };
  assert.deepEqual(agentFromSchemaJson({ Some: [view] }, 42n), { tokenId: 42n, owner: fx.sponsor, agentWallet: fx.agent, status: 'Active' });
  assert.deepEqual(agentFromSchemaJson(view, 42n), { tokenId: 42n, owner: fx.sponsor, agentWallet: fx.agent, status: 'Active' });
  assert.equal(agentFromSchemaJson({ None: [] }, 42n), null);
  assert.equal(agentFromSchemaJson({ ...view, status: { Revoked: [] }, agent_wallet: { None: [] } }, 42n)!.status, 'Revoked');
  assert.equal(agentFromSchemaJson({ ...view, agent_wallet: { Some: [`ccd:4221332d34e1694168c2a0c0b3fd0f27:${fx.agent}`] } }, 42n)!.agentWallet, fx.agent, 'CAIP-10 wallet');
  assert.equal(agentFromSchemaJson({ ...view, agent_wallet: { Some: ['0x52908400098527886E0F7030069857D2E4169EE7'] } }, 42n)!.agentWallet, null, 'an Ethereum wallet is not a Concordium account');
  assert.throws(() => agentFromSchemaJson({ ...view, status: { Paused: [] } }, 42n), /status/);
  assert.throws(() => agentFromSchemaJson({ ...view, owner_account: 'nope' }, 42n), /owner/);
  assert.throws(() => agentFromSchemaJson('weird', 42n));
});

test('CachedRegistry: one read per token within the TTL; errors are not cached', async () => {
  let t = 0, reads = 0, fail = false;
  const inner: Registry = { address: '12802,0', agent: async () => { reads++; if (fail) throw new Error('down'); return rec(); } };
  const c = new CachedRegistry(inner, 1000, () => t);
  await c.agent(42n); await c.agent(42n);
  assert.equal(reads, 1);
  t = 1000; fail = true;
  await assert.rejects(c.agent(42n));
  fail = false;
  await c.agent(42n);
  assert.equal(reads, 3);
});

// ---------------------------------------------------------------- genchi 27 Nov: pinned to the live registry
// The agentOf return type below is written from the schema embedded in the testnet CIS-8004 module
// (fixtures.registry.testnet.json, read from CCDScan). The SDK renders it back to the same display,
// so it is the registry's type; then bytes in that type go through the SDK's own decoder into ours.
import { Parameter, deserializeTypeValue, displayTypeSchemaTemplate, serializeSchemaType, serializeTypeValue, type SchemaType } from '@concordium/web-sdk';
const reg = JSON.parse(fs.readFileSync(new URL('./fixtures.registry.testnet.json', import.meta.url), 'utf8'));
const U32 = 'U32' as const;
const opt = (item: SchemaType): SchemaType => ({ type: 'Enum', variants: [{ name: 'None', fields: { type: 'None' } }, { name: 'Some', fields: { type: 'Unnamed', fields: [item] } }] });
const str: SchemaType = { type: 'String', sizeLength: U32 };
const bytes: SchemaType = { type: 'List', sizeLength: U32, item: { type: 'U8' } };
const named = (fields: [string, SchemaType][]): SchemaType => ({ type: 'Struct', fields: { type: 'Named', fields: fields.map(([name, field]) => ({ name, field })) } });
const AGENT_VIEW = named([
  ['token_id', { type: 'ByteList', sizeLength: 'U8' }],
  ['owner_account', { type: 'AccountAddress' }],
  ['agent_uri', opt(str)],
  ['metadata_hash', opt({ type: 'Array', size: 32, item: { type: 'U8' } })],
  ['external_reference', opt(named([['contract_address', { type: 'ContractAddress' }], ['kind', { type: 'Enum', variants: [{ name: 'Cis8', fields: { type: 'Unnamed', fields: [named([['key_type', str], ['namespace', str], ['public_key', bytes]])] } }] }]]))],
  ['on_chain_metadata', { type: 'List', sizeLength: U32, item: named([['key', str], ['value', bytes]]) }],
  ['agent_wallet', opt({ type: 'AccountAddress' })],
  ['status', { type: 'Enum', variants: [{ name: 'Active', fields: { type: 'None' } }, { name: 'Revoked', fields: { type: 'None' } }] }],
  ['registered_at', { type: 'Timestamp' }],
  ['revoked_at', opt({ type: 'Timestamp' })],
  ['revocation_reason', opt(str)],
]);
const RETURN = opt(AGENT_VIEW);
const sortKeys = (x: any): any => (Array.isArray(x) ? x.map(sortKeys) : x && typeof x === 'object' ? Object.fromEntries(Object.keys(x).sort().map((k) => [k, sortKeys(x[k])])) : x);

test('genchi: our model of agentOf\'s return type renders exactly as the live registry module\'s schema', () => {
  const ours = JSON.parse(displayTypeSchemaTemplate(serializeSchemaType(RETURN) as any));
  assert.deepEqual(sortKeys(ours), sortKeys(reg.agentOfReturnDisplay));
});

test('genchi: values in the registry\'s type, decoded by the SDK, map to the right RegistryAgent', () => {
  const schema = serializeSchemaType(RETURN);
  const rt = (value: unknown) => deserializeTypeValue(Parameter.toBuffer(serializeTypeValue(value, schema as any)) as any, schema as any);
  for (const [label, live] of Object.entries<any>(reg.liveRecords)) {
    const value = { Some: [{
      token_id: Buffer.alloc(8, 0).fill(0).toString('hex'), owner_account: live.owner_account,
      agent_uri: live.agent_uri ? { Some: [live.agent_uri] } : { None: [] }, metadata_hash: { None: [] }, external_reference: { None: [] },
      on_chain_metadata: [], agent_wallet: live.agent_wallet ? { Some: [live.agent_wallet] } : { None: [] },
      status: { [live.status]: [] }, registered_at: live.registered_at.replace(/\.\d+\+00:00$/, 'Z'), revoked_at: { None: [] }, revocation_reason: { None: [] },
    }] };
    const got = agentFromSchemaJson(rt(value), BigInt(live.token_id_u64));
    assert.deepEqual(got, { tokenId: BigInt(live.token_id_u64), owner: live.owner_account, agentWallet: live.agent_wallet ?? null, status: live.status }, label);
  }
  assert.equal(agentFromSchemaJson(rt({ None: [] }), 999999999n), null, 'an unknown token is None on the live contract');
});

test('genchi: checkAgent on live testnet records', () => {
  const r = (k: string) => { const l = reg.liveRecords[k]; return { tokenId: BigInt(l.token_id_u64), owner: l.owner_account, agentWallet: l.agent_wallet ?? null, status: l.status }; };
  const sep = reg.liveRecords.separate_wallet;
  assert.deepEqual(checkAgent(r('separate_wallet'), sep.agent_wallet, BigInt(sep.token_id_u64)), { ok: true, owner: sep.owner_account, binding: 'agent_wallet' });
  assert.equal(checkAgent(r('separate_wallet'), sep.owner_account, BigInt(sep.token_id_u64)).ok, true, 'the owner may also sign (binding: owner)');
  assert.equal((checkAgent(r('revoked'), reg.liveRecords.revoked.owner_account, 11n) as any).reason, 'agent_revoked');
  assert.deepEqual(checkAgent(r('no_wallet'), reg.liveRecords.no_wallet.owner_account, 53n).ok, true);
});

test('genchi: the TokenIdU64 parameter encoding matches a live Registered event (token 1545)', () => {
  const raw = Buffer.from(reg.registeredEvent.rawHex, 'hex');
  assert.equal(raw[0], 0xf0);
  assert.equal(raw.subarray(1, 10).toString('hex'), encodeTokenIdU64(1545n).toString('hex'));
});

// ---------------------------------------------------------------- genchi 29 Nov: live bytes
// The exact bytes agentOf returned on testnet, and the registry module's own schema, both read live
// over gRPC by the deployed explorer. Decoded here through the same path GrpcRegistry uses.
import { ContractName, EntrypointName, deserializeReceiveReturnValue } from '@concordium/web-sdk';
const live = JSON.parse(fs.readFileSync(new URL('./fixtures.registry-live.testnet.json', import.meta.url), 'utf8'));
test('live: agentOf bytes from testnet decode, with the registry\'s own schema, to the records GrpcRegistry returned', () => {
  const schema = Buffer.from(live.schemaHex, 'hex');
  for (const [token, r] of Object.entries<any>(live.records)) {
    const bytes = Buffer.from(r.raw, 'hex');
    const decoded = deserializeReceiveReturnValue(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.length) as ArrayBuffer, schema.buffer.slice(schema.byteOffset, schema.byteOffset + schema.length) as ArrayBuffer, ContractName.fromString('CIS-8004'), EntrypointName.fromString('agentOf'));
    const got = agentFromSchemaJson(decoded, BigInt(token));
    const want = r.expected ? { tokenId: BigInt(token), owner: r.expected.owner, agentWallet: r.expected.agentWallet, status: r.expected.status } : null;
    assert.deepEqual(got, want, `token ${token}`);
  }
  assert.deepEqual(live.agentOfFieldOrder.slice(0, 7), ['token_id', 'owner_account', 'agent_uri', 'metadata_hash', 'external_reference', 'agent_wallet', 'status']);
});
