// Push channel for settlement requests (D-022). The facilitator POSTs a small JSON event to the
// URL the caller gave when the tab was opened. Delivery is best effort: a failure is logged on the
// tab and never blocks the schedule. A delivered webhook does not count as contact from the agent,
// because the URL is not authenticated; only a signed voucher or settlement payload counts.
//
// The URL comes from whoever opens the tab, so it must not let them make the facilitator call its
// own network (SSRF, found 30 Nov): only https, and never to a loopback, private, link-local or
// otherwise internal address, checked on the URL and again on every address DNS returns, inside
// the socket's own lookup so the name cannot be re-pointed between check and connect. Loopback http
// is allowed only when the operator turns it on for a local demo (TAB_ALLOW_LOOPBACK_WEBHOOKS=1).
import dns from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';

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

const internal = new net.BlockList();
for (const [a, p] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24],
  ['192.0.2.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
] as const) internal.addSubnet(a, p, 'ipv4');
for (const [a, p] of [['::', 128], ['::1', 128], ['fc00::', 7], ['fe80::', 10], ['ff00::', 8], ['64:ff9b::', 96], ['2001:db8::', 32]] as const) internal.addSubnet(a, p, 'ipv6');
const loopback = new net.BlockList();
loopback.addSubnet('127.0.0.0', 8, 'ipv4');
loopback.addAddress('::1', 'ipv6');

/** True for addresses a webhook must never reach: loopback, private, link-local, CGNAT, reserved, multicast. */
export function isInternalAddress(ip: string): boolean {
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip);
  if (mapped) return isInternalAddress(mapped[1]);
  const v = net.isIP(ip);
  if (!v) return true; // not an address: refuse
  return internal.check(ip, v === 4 ? 'ipv4' : 'ipv6');
}
const isLoopback = (ip: string) => { const v = net.isIP(ip); return v !== 0 && loopback.check(ip, v === 4 ? 'ipv4' : 'ipv6'); };

export type NotifyPolicy = { allowLoopback?: boolean };

/**
 * A notify URL: https to a public host, or http on 127.0.0.1 / ::1 when loopback is allowed (local
 * demos). No credentials, at most 512 characters. Returns the normalised URL or throws.
 */
export function checkNotifyUrl(raw: unknown, policy: NotifyPolicy = {}): string {
  if (typeof raw !== 'string' || raw.length > 512) throw new Error('notifyUrl must be a URL of at most 512 characters');
  let u: URL;
  try { u = new URL(raw); } catch { throw new Error('notifyUrl is not a URL'); }
  if (u.username || u.password) throw new Error('notifyUrl must not carry credentials');
  const host = u.hostname.replace(/^\[|\]$/g, '');
  const ipLiteral = net.isIP(host) !== 0;
  const loop = host === 'localhost' || (ipLiteral && isLoopback(host));
  if (loop) {
    if (!policy.allowLoopback) throw new Error('notifyUrl must not point at this host (loopback webhooks are off)');
    if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('notifyUrl must be http or https');
    return u.toString();
  }
  if (u.protocol !== 'https:') throw new Error('notifyUrl must be https');
  if (ipLiteral && isInternalAddress(host)) throw new Error('notifyUrl must not point at a private or internal address');
  if (/(^|\.)(localhost|local|internal|localdomain)$/i.test(host)) throw new Error('notifyUrl must not point at an internal name');
  return u.toString();
}

type Lookup = (host: string) => Promise<{ address: string; family: number }[]>;
const systemLookup: Lookup = (host) => dns.promises.lookup(host, { all: true, verbatim: true });

/** POST with a timeout and no redirects; refuses to connect to an internal address whatever DNS says. */
export class HttpNotifier implements Notifier {
  private readonly timeoutMs: number;
  private readonly policy: NotifyPolicy;
  private readonly lookup: Lookup;
  constructor(timeoutMs = 5000, policy: NotifyPolicy = {}, lookup: Lookup = systemLookup) {
    this.timeoutMs = timeoutMs; this.policy = policy; this.lookup = lookup;
  }

  async notify(url: string, event: TabDueEvent): Promise<NotifyResult> {
    let u: URL;
    try { u = new URL(checkNotifyUrl(url, this.policy)); } catch (e) { return { delivered: false, error: `refused: ${(e as Error).message}` }; }
    const host = u.hostname.replace(/^\[|\]$/g, '');
    const loopAllowed = !!this.policy.allowLoopback && (host === 'localhost' || isLoopback(host));
    // Resolved and checked here, then the socket connects to exactly this address.
    let addr: { address: string; family: number };
    try {
      const all = net.isIP(host) ? [{ address: host, family: net.isIP(host) }] : await this.lookup(host);
      const bad = all.find((a) => isInternalAddress(a.address) && !(loopAllowed && isLoopback(a.address)));
      if (!all.length || bad) return { delivered: false, error: `refused: ${host} resolves to an internal address${bad ? ` (${bad.address})` : ''}` };
      addr = all[0];
    } catch (e) { return { delivered: false, error: `dns: ${(e as Error).message}` }; }
    const body = JSON.stringify(event);
    const mod = u.protocol === 'https:' ? https : http;
    return new Promise<NotifyResult>((resolve) => {
      const req = mod.request(u, {
        method: 'POST', timeout: this.timeoutMs,
        headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body), 'user-agent': 'tab-facilitator' },
        lookup: (_h: string, o: { all?: boolean } | undefined, cb: (err: Error | null, address: any, family?: number) => void) =>
          (o?.all ? cb(null, [{ address: addr.address, family: addr.family }]) : cb(null, addr.address, addr.family)),
      } as https.RequestOptions, (res) => {
        res.resume();
        resolve({ delivered: (res.statusCode ?? 0) >= 200 && (res.statusCode ?? 0) < 300, status: res.statusCode });
      });
      req.on('timeout', () => req.destroy(new Error('timeout')));
      req.on('error', (e) => resolve({ delivered: false, error: String(e.message) }));
      req.end(body);
    });
  }
}
