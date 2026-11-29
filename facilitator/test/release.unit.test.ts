// The committed ledger release (contracts/releases/tab-ledger-0.2.0) is the module the demo deploys.
// Checks it against its SHA256SUMS and that its embedded schema lets an explorer decode the events:
// on 0.1.0 CCDScan showed every event as raw bytes (genchi 27 Nov).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { getEmbeddedModuleSchema, parseRawModuleSchema } from '@concordium/web-sdk';
import { LEDGER_ERRORS, LEDGER_MODULES } from '../src/ledger.ts';

const dir = new URL('../../contracts/releases/tab-ledger-0.2.0/', import.meta.url);
const wasm = fs.readFileSync(new URL('tab-ledger.wasm.v1', dir));
const sums = Object.fromEntries(fs.readFileSync(new URL('SHA256SUMS', dir), 'utf8').trim().split('\n').map((l) => l.split(/\s+/).reverse()));

test('release module matches SHA256SUMS (the sha256 of the versioned module is its module reference)', () => {
  assert.equal(crypto.createHash('sha256').update(wasm).digest('hex'), sums['tab-ledger.wasm.v1']);
  assert.equal(crypto.createHash('sha256').update(fs.readFileSync(new URL('tab-ledger.wasm.v1.tar', dir))).digest('hex'), sums['tab-ledger.wasm.v1.tar']);
});

test('release schema: event type embedded, and every entrypoint the facilitator calls', async () => {
  const raw = await getEmbeddedModuleSchema({ version: 1, source: new Uint8Array(wasm.subarray(8)) } as any);
  assert.ok(raw, 'schema embedded');
  const contracts: any = (parseRawModuleSchema(raw!) as any).module.contracts;
  const c: any = contracts instanceof Map ? contracts.get('tab_ledger') : contracts.tab_ledger;
  assert.equal(c.event?.type, 'Enum', 'event schema present');
  assert.deepEqual(c.event.variants.map((v: any) => v.name), ['TabOpened', 'VoucherRecorded', 'SettlementRecorded', 'AgentDelinquent']);
  const opened = c.event.variants[0].fields.fields.map((f: any) => f.name);
  assert.deepEqual(opened, ['tab_id', 'agent_token', 'agent', 'owner', 'pay_to', 'limit']);
  const receive = c.receive instanceof Map ? [...c.receive.keys()] : Object.keys(c.receive);
  for (const e of ['openTab', 'recordVoucher', 'recordSettlement', 'markDelinquent', 'viewTab', 'viewAgent', 'viewLedger']) assert.ok(receive.includes(e), e);
});

test('release: the facilitator\'s error names are the contract\'s error enum, in order, and its module is known', async () => {
  const raw = await getEmbeddedModuleSchema({ version: 1, source: new Uint8Array(wasm.subarray(8)) } as any);
  const contracts: any = (parseRawModuleSchema(raw!) as any).module.contracts;
  const c: any = contracts instanceof Map ? contracts.get('tab_ledger') : contracts.tab_ledger;
  const open = c.receive instanceof Map ? c.receive.get('openTab') : c.receive.openTab;
  assert.deepEqual(open.error.variants.map((v: any) => v.name), [...LEDGER_ERRORS]);
  assert.equal(LEDGER_MODULES[sums['tab-ledger.wasm.v1']], '0.2.0', 'LEDGER_MODULES names this release');
});
