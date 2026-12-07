// Durable tab state (D-022). One SQLite file, built into Node (node:sqlite), no extra dependency.
//
// The store is a cache of what the chain and the agent's signatures already prove (AGENT.md §4):
// the tab terms are on the ledger (openTab), the debt is the latest signed voucher, and a settlement
// is a transaction hash anyone can look up. Losing the file loses convenience, not truth, as long as
// the seller keeps the latest voucher (D-008).
//
// Every state change is one row write inside a transaction, and every change is also appended to
// `events`, so the history of a tab can be read back as text.
import { DatabaseSync } from 'node:sqlite';
import type { DunningState } from './dunning.ts';
import type { WireVoucher } from './voucher.ts';

export type TabStatus =
  /** Written before openTab is sent; becomes `open` once the ledger has the tab. */
  | 'opening'
  /** Taking vouchers until the due date. */
  | 'open'
  /** An agent-signed settlement has been accepted; no new vouchers. */
  | 'settling'
  | 'settled'
  | 'delinquent'
  /** openTab never reached the chain. Terminal. */
  | 'failed'
  /**
   * A late settlement of a delinquent tab finalized; the facilitator still has to record it on the
   * ledger (recordSettlement), which clears the agent's unpaid delinquent debt there.
   */
  | 'recording'
  /** The debt moved to a new tab, acknowledged by an agent-signed voucher on that tab (D-028). Terminal. */
  | 'rolled_over'
  /**
   * The settlement transaction was not found by its hash, but the agent's nonce has moved past the
   * transaction's nonce, so something was sent. Held for a person to look at; the tab is neither
   * reopened nor marked settled (D-030).
   */
  | 'held';

export type SettlementRecord = {
  /** Amount the agent's transfer pays, atomic units, decimal string. */
  amount: string;
  /** The agent-signed x402 exact payload, kept so a restart can resume without the agent. */
  payload: unknown;
  /** Set just before the transaction is sent (write-ahead), so a crash cannot lose it. */
  txHash: string | null;
  submittedAt: number | null;
  /** The transaction's account nonce (sender sequence number), for the D-030 check. */
  txNonce?: number | null;
  /** Unix seconds after which the signed transaction can no longer be included. */
  txExpiry: number | null;
  state: 'prepared' | 'submitted' | 'finalized' | 'failed';
  /** A payment after delinquency: the dunning record is history, and the ledger gets recordSettlement. */
  late?: boolean;
  error?: string;
};

export type TabRecord = {
  tabId: string;
  status: TabStatus;
  network: string;
  ledger: string;
  /** CIS-8004 token id of the agent, decimal string (D-026). */
  agentToken: string;
  /** How the agent account is tied to the token: it is the token's agentWallet, or its owner (D-017). */
  binding: 'agent_wallet' | 'owner';
  agent: string;
  /** The registry owner of the agent token, read from the registry at open; its identity backs the tab. */
  owner: string;
  payTo: string;
  asset: string;
  /** Atomic units, decimal string. */
  limit: string;
  /** Unix seconds, as written to the ledger. */
  dueAt: number;
  graceSeconds: number;
  /** Vouchers must not expire before this (unix seconds), so the latest one can still be recorded at delinquency. */
  minVoucherExpiry: number;
  openTx: string | null;
  latest: WireVoucher | null;
  /** Total settled by finalized transfers, atomic units, decimal string. */
  settled: string;
  settlement: SettlementRecord | null;
  dunning: DunningState;
  /** Where settlement requests are POSTed (D-022), or null. Given by the caller at open; not authenticated. */
  notifyUrl: string | null;
  /** Debt carried in from an earlier tab (D-028): the first voucher on this tab already includes it. */
  carried: { fromTab: string; amount: string } | null;
  /** Set on a rolled-over tab: the tab its debt moved to. */
  rolledInto: string | null;
  /** On-chain writes made at delinquency, in order. */
  ledgerWrites: { entrypoint: string; txHash: string }[];
  createdAt: number;
  updatedAt: number;
};

export type TabEvent = { tabId: string; at: number; type: string; data: unknown };

/** In-flight voucher state of one tab (D-036). Wire vouchers; price as a decimal string; times unix ms. */
export type Inflight = {
  reserved: { voucher: WireVoucher; price: string; until: number }[];
  covered: { seq: number; text: string; until: number }[];
};

const json = (x: unknown) => JSON.stringify(x, (_, v) => (typeof v === 'bigint' ? v.toString() : v));

export class TabStore {
  private readonly db: DatabaseSync;

  /** `path` is a file, or ':memory:' for tests. */
  constructor(path: string) {
    this.db = new DatabaseSync(path);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = FULL;
      CREATE TABLE IF NOT EXISTS tabs (
        tab_id TEXT PRIMARY KEY,
        open_key TEXT UNIQUE,
        status TEXT NOT NULL,
        record TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        tab_id TEXT NOT NULL,
        at INTEGER NOT NULL,
        type TEXT NOT NULL,
        data TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS events_tab ON events(tab_id);
      -- Vouchers in flight between /verify and /settle (D-036): survives a restart.
      CREATE TABLE IF NOT EXISTS inflight (
        tab_id TEXT PRIMARY KEY,
        data TEXT NOT NULL
      );
      -- Rate-limit hits (D-034): a rolling window per key, survives a restart.
      CREATE TABLE IF NOT EXISTS hits (
        key TEXT NOT NULL,
        at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS hits_key ON hits(key, at);
    `);
  }

  /** Insert a new tab. Returns false if a tab with this id or this open key already exists. */
  insert(rec: TabRecord, openKey: string | null, event: Omit<TabEvent, 'tabId'>): boolean {
    try {
      this.tx(() => {
        this.db.prepare('INSERT INTO tabs (tab_id, open_key, status, record) VALUES (?, ?, ?, ?)').run(rec.tabId, openKey, rec.status, json(rec));
        this.log({ ...event, tabId: rec.tabId });
      });
      return true;
    } catch (e) {
      if (/UNIQUE constraint/.test(String((e as Error).message))) return false;
      throw e;
    }
  }

  /** Replace a tab's record and append the event that caused it, atomically. */
  save(rec: TabRecord, event: Omit<TabEvent, 'tabId'>): void {
    this.tx(() => {
      const r = this.db.prepare('UPDATE tabs SET status = ?, record = ? WHERE tab_id = ?').run(rec.status, json(rec), rec.tabId);
      if (Number(r.changes) !== 1) throw new Error(`no tab ${rec.tabId}`);
      this.log({ ...event, tabId: rec.tabId });
    });
  }

  get(tabId: string): TabRecord | null {
    const row = this.db.prepare('SELECT record FROM tabs WHERE tab_id = ?').get(tabId) as { record: string } | undefined;
    return row ? JSON.parse(row.record) : null;
  }

  byOpenKey(openKey: string): TabRecord | null {
    const row = this.db.prepare('SELECT record FROM tabs WHERE open_key = ?').get(openKey) as { record: string } | undefined;
    return row ? JSON.parse(row.record) : null;
  }

  withStatus(...statuses: TabStatus[]): TabRecord[] {
    const q = `SELECT record FROM tabs WHERE status IN (${statuses.map(() => '?').join(',')}) ORDER BY tab_id`;
    return (this.db.prepare(q).all(...statuses) as { record: string }[]).map((r) => JSON.parse(r.record));
  }

  events(tabId: string): TabEvent[] {
    return (this.db.prepare('SELECT tab_id, at, type, data FROM events WHERE tab_id = ? ORDER BY id').all(tabId) as any[])
      .map((r) => ({ tabId: r.tab_id, at: r.at, type: r.type, data: JSON.parse(r.data) }));
  }

  /** Vouchers reserved by /verify and not yet stored, and reserved ones overtaken by a later store. */
  inflight(tabId: string): Inflight {
    const row = this.db.prepare('SELECT data FROM inflight WHERE tab_id = ?').get(tabId) as { data: string } | undefined;
    return row ? JSON.parse(row.data) : { reserved: [], covered: [] };
  }

  setInflight(tabId: string, data: Inflight): void {
    if (!data.reserved.length && !data.covered.length) this.db.prepare('DELETE FROM inflight WHERE tab_id = ?').run(tabId);
    else this.db.prepare('INSERT INTO inflight (tab_id, data) VALUES (?, ?) ON CONFLICT(tab_id) DO UPDATE SET data = excluded.data').run(tabId, json(data));
  }

  /**
   * One hit for `key` if fewer than `max` landed in the last `windowMs`: returns 0. Otherwise returns
   * the seconds until the next hit is allowed. Atomic, and kept across restarts (D-034).
   */
  rateTake(key: string, now: number, max: number, windowMs: number): number {
    let wait = 0;
    this.tx(() => {
      this.db.prepare('DELETE FROM hits WHERE key = ? AND at <= ?').run(key, now - windowMs);
      const rows = this.db.prepare('SELECT at FROM hits WHERE key = ? ORDER BY at').all(key) as { at: number }[];
      if (rows.length >= max) { wait = Math.ceil((rows[0].at + windowMs - now) / 1000); return; }
      this.db.prepare('INSERT INTO hits (key, at) VALUES (?, ?)').run(key, now);
    });
    return wait;
  }

  close(): void { this.db.close(); }

  private log(e: TabEvent): void {
    this.db.prepare('INSERT INTO events (tab_id, at, type, data) VALUES (?, ?, ?, ?)').run(e.tabId, e.at, e.type, json(e.data ?? null));
  }

  private tx(fn: () => void): void {
    this.db.exec('BEGIN IMMEDIATE');
    try { fn(); this.db.exec('COMMIT'); } catch (e) { this.db.exec('ROLLBACK'); throw e; }
  }
}
