// Turning gateway accounts into the rows the browser sees: status derivation, masking, merge.

import type { GatewayAccount, GatewayUsage } from './gateway.ts';

export type Status = 'active' | 'error' | 'rate_limited' | 'overloaded' | 'paused' | 'temp_unschedulable' | 'disabled';
export type Window = { utilization: number | null; resets_at: string | null };
export type Usage = { five_hour?: Window; seven_day?: Window; seven_day_sonnet?: Window; seven_day_fable?: Window; thirty_day?: Window };

// Unmasked merged row. It stays on the server (Worker memory and the D1 snapshot); the browser only gets masked rows.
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
  group_ids: number[]; // the gateway groups the account is in: positive integers, each once, ascending
};

export type AccountRow = MergedAccount;
export type AdminAccountRow = Pick<MergedAccount, 'id' | 'name' | 'email' | 'platform' | 'type' | 'status' | 'group_ids'>;

// A gateway group as the snapshot keeps it, and as an answer names it (the browser needs no platform).
export type Group = { id: number; name: string; platform: string };
export type GroupRow = Pick<Group, 'id' | 'name'>;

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

// "ab***@g***.com". The "***" is fixed so the local part's length is hidden; a local part of
// 1-2 characters keeps only its first character so it is never shown in full.
export function maskEmail(email: string | null | undefined): string | null {
  const e = (email ?? '').trim();
  if (!e) return null;
  const at = e.lastIndexOf('@');
  const local = at >= 0 ? e.slice(0, at) : e;
  const domain = at >= 0 ? e.slice(at) : '';
  const c = chars(local);
  const keep = c.length > 2 ? 2 : Math.max(0, c.length - 1);
  return c.slice(0, keep).join('') + '***' + maskDomain(domain);
}

// "@gmail.com" becomes "@g***.com": the first character of the name and the last label stay, so
// a row is still recognisable to its owner without giving the provider or company away in full.
// A domain without a dot keeps only its first character.
function maskDomain(domain: string): string {
  if (!domain) return '';
  const host = domain.slice(1);
  const dot = host.lastIndexOf('.');
  const name = dot > 0 ? host.slice(0, dot) : host;
  const tail = dot > 0 ? host.slice(dot) : '';
  return '@' + chars(name).slice(0, 1).join('') + '***' + tail;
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

// The windows passed on, in display order. seven_day_fable is the Fable model's own 7-day window.
const WINDOWS = ['five_hour', 'seven_day', 'seven_day_sonnet', 'seven_day_fable', 'thirty_day'] as const;

export function pickUsage(u: GatewayUsage | undefined): Usage | null {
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

// The gateway leaves `group_ids` out for an account in no group, and what it sends is not
// trusted to be clean. Rows always carry a list a filter can rely on.
export function normalizeGroupIds(raw: unknown): number[] {
  if (!Array.isArray(raw)) return [];
  const ids = raw.filter((x): x is number => Number.isSafeInteger(x) && x > 0);
  return [...new Set(ids)].sort((a, b) => a - b);
}

// The groups an answer names: only those at least one of its rows is in, so a member never
// learns of a group none of their accounts belong to. By name, as the filter lists them; plain
// string order (then id), which does not depend on the locale data of the runtime.
export function groupsOf(rows: Pick<MergedAccount, 'group_ids'>[], groups: Group[]): GroupRow[] {
  const used = new Set(rows.flatMap((a) => a.group_ids));
  return groups
    .filter((g) => used.has(g.id))
    .map((g) => ({ id: g.id, name: g.name }))
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : a.id - b.id));
}

export function mergeAccount(
  a: GatewayAccount,
  usage: GatewayUsage | undefined,
  current: Map<number, number> | null,
  now: number,
): MergedAccount {
  const { status, until } = deriveStatus(a, now);
  const email = a.credentials?.email || a.extra?.email || a.extra?.email_address || a.credentials?.email_address || null;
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
    group_ids: normalizeGroupIds(a.group_ids),
  };
}

// A stored row keeps the status it had when it was fetched. Once the time a temporary state was
// due to end has passed, showing it as still limited (with a recovery time in the past) would be wrong.
export function settled(a: MergedAccount, now: number): MergedAccount {
  if (!a.status_until || future(a.status_until, now)) return a;
  return { ...a, status: a.schedulable ? 'active' : 'paused', status_until: null };
}

export const toMemberRow = (a: MergedAccount): AccountRow => ({ ...a, name: maskName(a.name), email: maskEmail(a.email) });
// The same row with name and email in full: for an admin who switched masking off (see GET /api/accounts).
export const toRevealedRow = (a: MergedAccount): AccountRow => ({ ...a });
export const toAdminRow = (a: MergedAccount): AdminAccountRow => ({
  id: a.id,
  name: a.name,
  email: a.email,
  platform: a.platform,
  type: a.type,
  status: a.status,
  group_ids: a.group_ids,
});

// What the D1 snapshot stores (see snapshot.ts). updated_at: when the list was fetched;
// usage_updated_at: when usage last arrived, null until it first does. groups: every group the
// gateway had when it was last asked successfully, whether an account is in it or not.
export type Snapshot = { accounts: MergedAccount[]; groups: Group[]; updated_at: string; usage_updated_at: string | null };
