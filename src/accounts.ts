// Turning gateway accounts into the rows the browser sees: status derivation, masking, merge, cache.

import type { GatewayAccount, GatewayClient, GatewayUsage } from './gateway.ts';

export type Status = 'active' | 'error' | 'rate_limited' | 'overloaded' | 'paused' | 'temp_unschedulable' | 'disabled';
export type Window = { utilization: number | null; resets_at: string | null };
export type Usage = { five_hour?: Window; seven_day?: Window; seven_day_sonnet?: Window; thirty_day?: Window };

// Unmasked merged row; kept only in Worker memory.
export type MergedAccount = {
  id: number;
  name: string;
  email: string | null;
  platform: string;
  type: string;
  capacity: { current: number | null; max: number };
  status: Status;
  status_until: string | null;
  schedulable: boolean;
  usage: Usage | null;
};

export type AccountRow = MergedAccount;
export type AdminAccountRow = Pick<MergedAccount, 'id' | 'name' | 'email' | 'platform' | 'type' | 'status'>;

// Grapheme clusters, so an emoji or accented letter counts as one character and is never split.
const segmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
const chars = (s: string) => Array.from(segmenter.segment(s), (x) => x.segment);

// Contract: keep the first 2 characters, star the rest at the same length. For names of 1-2
// characters that would reveal the whole name, so only the first of two is kept, and a single one is starred.
export function maskName(name: string): string {
  const c = chars(name);
  const keep = c.length > 2 ? 2 : c.length - 1;
  return c.slice(0, Math.max(0, keep)).join('') + '*'.repeat(c.length - Math.max(0, keep));
}

// "ab***@gmail.com". The "***" is fixed so the local part's length is hidden; a local part of
// 1-2 characters keeps only its first character so it is never shown in full.
export function maskEmail(email: string | null | undefined): string | null {
  const e = (email ?? '').trim();
  if (!e) return null;
  const at = e.lastIndexOf('@');
  const local = at >= 0 ? e.slice(0, at) : e;
  const domain = at >= 0 ? e.slice(at) : '';
  const c = chars(local);
  const keep = c.length > 2 ? 2 : Math.max(0, c.length - 1);
  return c.slice(0, keep).join('') + '***' + domain;
}

function future(ts: string | null | undefined, now: number): boolean {
  if (!ts) return false;
  const t = Date.parse(ts);
  return Number.isFinite(t) && t > now;
}

export function deriveStatus(a: GatewayAccount, now: number): { status: Status; until: string | null } {
  if (a.status === 'error') return { status: 'error', until: null };
  if (a.status !== 'active') return { status: 'disabled', until: null };
  if (future(a.temp_unschedulable_until, now)) return { status: 'temp_unschedulable', until: a.temp_unschedulable_until! };
  if (future(a.rate_limit_reset_at, now)) return { status: 'rate_limited', until: a.rate_limit_reset_at! };
  if (future(a.overload_until, now)) return { status: 'overloaded', until: a.overload_until! };
  if (a.schedulable === false) return { status: 'paused', until: null };
  return { status: 'active', until: null };
}

const WINDOWS = ['five_hour', 'seven_day', 'seven_day_sonnet', 'thirty_day'] as const;

function pickUsage(u: GatewayUsage | undefined): Usage | null {
  if (!u) return null;
  const out: Usage = {};
  for (const k of WINDOWS) {
    const w = u[k] as { utilization?: unknown; utilization_unknown?: boolean; resets_at?: unknown } | null | undefined;
    if (!w || typeof w !== 'object') continue;
    out[k] = {
      utilization: !w.utilization_unknown && typeof w.utilization === 'number' ? w.utilization : null,
      resets_at: typeof w.resets_at === 'string' ? w.resets_at : null,
    };
  }
  return Object.keys(out).length ? out : null;
}

export function mergeAccount(
  a: GatewayAccount,
  usage: GatewayUsage | undefined,
  current: Map<number, number> | null,
  now: number,
): MergedAccount {
  const { status, until } = deriveStatus(a, now);
  const email = a.credentials?.email || a.extra?.email || null;
  return {
    id: a.id,
    name: String(a.name ?? ''),
    email: typeof email === 'string' ? email : null,
    platform: String(a.platform ?? ''),
    type: String(a.type ?? ''),
    capacity: { current: current?.get(a.id) ?? null, max: Number(a.concurrency) || 0 },
    status,
    status_until: until,
    schedulable: a.schedulable !== false,
    usage: pickUsage(usage),
  };
}

export const toMemberRow = (a: MergedAccount): AccountRow => ({ ...a, name: maskName(a.name), email: maskEmail(a.email) });
export const toAdminRow = (a: MergedAccount): AdminAccountRow => ({
  id: a.id,
  name: a.name,
  email: a.email,
  platform: a.platform,
  type: a.type,
  status: a.status,
});

export type Snapshot = { accounts: MergedAccount[]; updated_at: string };

// One merged snapshot per isolate for 30 s; concurrent requests share one in-flight fetch so
// a burst of viewers costs the gateway one round of calls (its limit is 240 requests/min per key).
export class AccountCache {
  private value: { at: number; snap: Snapshot } | null = null;
  private inflight: Promise<Snapshot> | null = null;

  constructor(private readonly ttlMs = 30_000) {}

  get(gw: GatewayClient, now: () => number): Promise<Snapshot> {
    if (this.value && now() - this.value.at < this.ttlMs) return Promise.resolve(this.value.snap);
    if (!this.inflight) {
      this.inflight = load(gw, now)
        .then((snap) => {
          this.value = { at: now(), snap };
          return snap;
        })
        .finally(() => {
          this.inflight = null;
        });
    }
    return this.inflight;
  }
}

async function load(gw: GatewayClient, now: () => number): Promise<Snapshot> {
  const [list, current] = await Promise.all([gw.listAccounts(), gw.concurrency()]);
  const usage = await gw.usage(list.map((a) => a.id));
  const t = now();
  return {
    accounts: list.map((a) => mergeAccount(a, usage.get(a.id), current, t)),
    updated_at: new Date(t).toISOString(),
  };
}
