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
