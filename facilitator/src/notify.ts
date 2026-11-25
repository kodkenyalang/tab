// Push channel for settlement requests (D-022). The facilitator POSTs a small JSON event to the
// URL the caller gave when the tab was opened. Delivery is best effort: a failure is logged on the
// tab and never blocks the schedule. A delivered webhook does not count as contact from the agent,
// because the URL is not authenticated; only a signed voucher or settlement payload counts.

export type TabDueEvent = {
  type: 'tab_due';
  tabId: string;
  attempt: number;
  /** Atomic units owed now, decimal string. */
  outstanding: string;
  asset: string;
  /** Unix seconds. */
  dueAt: number;
  /** Unix seconds: after this, delinquency is recorded on chain. */
  graceEndsAt: number;
  /** Where to fetch the transfer to sign. */
  settlementPath: string;
};

export type NotifyResult = { delivered: boolean; status?: number; error?: string };

export interface Notifier {
  notify(url: string, event: TabDueEvent): Promise<NotifyResult>;
}

/**
 * A notify URL must be https, or http on the loopback address (local demos). No credentials in the
 * URL, at most 512 characters. Returns the normalised URL or throws.
 */
export function checkNotifyUrl(raw: unknown): string {
  if (typeof raw !== 'string' || raw.length > 512) throw new Error('notifyUrl must be a URL of at most 512 characters');
  let u: URL;
  try { u = new URL(raw); } catch { throw new Error('notifyUrl is not a URL'); }
  if (u.username || u.password) throw new Error('notifyUrl must not carry credentials');
  const loopback = u.hostname === '127.0.0.1' || u.hostname === 'localhost' || u.hostname === '[::1]';
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && loopback)) throw new Error('notifyUrl must be https (http only on 127.0.0.1)');
  return u.toString();
}

/** POST with a timeout and no redirects. */
export class HttpNotifier implements Notifier {
  private readonly timeoutMs: number;
  constructor(timeoutMs = 5000) { this.timeoutMs = timeoutMs; }
  async notify(url: string, event: TabDueEvent): Promise<NotifyResult> {
    try {
      const r = await fetch(url, {
        method: 'POST', headers: { 'content-type': 'application/json', 'user-agent': 'tab-facilitator' },
        body: JSON.stringify(event), redirect: 'manual', signal: AbortSignal.timeout(this.timeoutMs),
      });
      await r.body?.cancel();
      return { delivered: r.status >= 200 && r.status < 300, status: r.status };
    } catch (e) {
      return { delivered: false, error: String((e as Error).message ?? e) };
    }
  }
}
