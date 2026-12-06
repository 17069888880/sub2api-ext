// The account snapshot. It lives in D1, so every isolate can answer at once from the last known
// data; the gateway is only waited for on the very first load. Otherwise it is refreshed in the
// background in two stages (the list, then usage), each of which writes the row by itself.

import { mergeAccount, normalizeGroupIds, pickUsage, type Group, type MergedAccount, type Snapshot } from './accounts.ts';
import { GatewayError, type GatewayClient } from './gateway.ts';

const KEY = 'accounts';
const FRESH_MS = 30_000; // younger than this, no refresh is started
const LEASE_MS = 45_000; // a refresh that died without releasing blocks the next one this long
const REFRESH_TIMEOUT_MS = 20_000; // per gateway call; a background refresh has about 30 s in all
const COOLDOWN_MS = 15_000; // after a refresh could not get the list, the next one waits this long

export type WaitUntil = (p: Promise<unknown>) => void;

type Row = { snap: Snapshot; updatedAt: number; refreshStartedAt: number };
// at: the value this refresh put in refresh_started_at; every later write checks it is still there.
// seen: updated_at at that moment (0 = never loaded, or marked stale).
type Lease = { at: number; seen: number };

export class SnapshotStore {
  // Stage writes are read-modify-write, so within one refresh they run one after another.
  private writes: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly d1: D1Database,
    private readonly timeoutMs = REFRESH_TIMEOUT_MS,
  ) {}

  async read(): Promise<Row | null> {
    const r = await this.d1
      .prepare('SELECT body, updated_at, refresh_started_at FROM snapshots WHERE key = ?')
      .bind(KEY)
      .first<{ body: string; updated_at: number; refresh_started_at: number }>();
    const snap = r ? parse(r.body) : null;
    return r && snap ? { snap, updatedAt: r.updated_at, refreshStartedAt: r.refresh_started_at } : null;
  }

  // The next read starts a refresh. A refresh already running cannot undo this (see write()).
  async markStale(): Promise<void> {
    await this.d1.prepare('UPDATE snapshots SET updated_at = 0 WHERE key = ?').bind(KEY).run();
  }

  // This service just created an account on the gateway. Its row is put into the stored list so
  // the owner sees it at once, and the snapshot is marked stale so the next read asks the gateway
  // for the real state. A refresh running right now may write a list fetched before the account
  // existed; the stale mark survives that (see write()), so the following refresh brings it back.
  async accountAdded(added?: MergedAccount): Promise<void> {
    const row = added ? await this.read() : null;
    if (!row || !added || row.snap.accounts.some((a) => a.id === added.id)) return this.markStale();
    const snap: Snapshot = { ...row.snap, accounts: [...row.snap.accounts, added] };
    await this.d1.prepare('UPDATE snapshots SET body = ?, updated_at = 0 WHERE key = ?').bind(JSON.stringify(snap), KEY).run();
  }

  async get(gw: GatewayClient, now: () => number, waitUntil: WaitUntil): Promise<{ snap: Snapshot; refreshing: boolean }> {
    const row = await this.read();
    const t = now();
    if (row) {
      const leased = t - row.refreshStartedAt < LEASE_MS;
      // Fresh, but a held lease means a usage stage is still running: tell the page to ask again.
      if (t - row.updatedAt < FRESH_MS) return { snap: row.snap, refreshing: leased };
      const lease = leased ? null : await this.takeLease(t);
      if (lease) waitUntil(this.refresh(gw.withTimeout(this.timeoutMs), now, lease, row.snap));
      return { snap: row.snap, refreshing: true };
    }

    // Nothing stored yet: the list is waited for, usage follows in the background.
    const slow = gw.withTimeout(this.timeoutMs);
    const lease = await this.takeLease(t);
    // Another request is doing this first load right now: fetch a copy for this answer, store nothing.
    if (!lease) return { snap: await this.listStage(slow, now, null), refreshing: true };
    let snap: Snapshot;
    try {
      snap = await this.listStage(slow, now, lease);
    } catch (e) {
      await this.release(lease);
      throw e;
    }
    const ids = snap.accounts.map((a) => a.id);
    waitUntil(this.finish(lease, [this.usageStage(slow, now, lease, ids)]));
    return { snap, refreshing: true };
  }

  // Runs after the response was sent, with about 30 s to live. So usage for the accounts already
  // known is asked for alongside the list, and afterwards only for accounts the list added.
  private refresh(gw: GatewayClient, now: () => number, lease: Lease, prev: Snapshot): Promise<void> {
    const known = new Set(prev.accounts.map((a) => a.id));
    let listFailed = false;
    return this.finish(
      lease,
      [
        this.usageStage(gw, now, lease, [...known]),
        this.listStage(gw, now, lease).then(
          (snap) => {
            const added = snap.accounts.map((a) => a.id).filter((id) => !known.has(id));
            return this.usageStage(gw, now, lease, added);
          },
          (e) => {
            listFailed = true;
            throw e;
          },
        ),
      ],
      // Every viewer's page asks again every few seconds while a refresh is due. Without a pause
      // each of those reads would send a struggling gateway another round of calls.
      () => (listFailed ? now() - LEASE_MS + COOLDOWN_MS : 0),
    );
  }

  // Background work never rejects (nobody is left to tell) and always gives the lease back:
  // at once, or after the cool-down `leaseAfter` asks for.
  private async finish(lease: Lease, stages: Promise<unknown>[], leaseAfter: () => number = () => 0): Promise<void> {
    for (const r of await Promise.allSettled(stages)) {
      if (r.status === 'rejected') {
        console.error('account refresh failed', r.reason instanceof GatewayError ? r.reason.detail : r.reason);
      }
    }
    await this.release(lease, leaseAfter());
  }

  // List stage: list, concurrency and groups together, usage carried over by account id from the
  // stored row. Throws when the list cannot be had; nothing is written then, so the old snapshot stays.
  private async listStage(gw: GatewayClient, now: () => number, lease: Lease | null): Promise<Snapshot> {
    const [list, current, groups] = await Promise.all([gw.listAccounts(), gw.concurrency(), groupsIfAny(gw)]);
    const t = now();
    const build = (cur: Snapshot | null): Snapshot => {
      const usage = new Map(cur?.accounts.map((a) => [a.id, a.usage]));
      return {
        accounts: list.map((a) => ({ ...mergeAccount(a, undefined, current, t), usage: usage.get(a.id) ?? null })),
        // No answer about groups: the ones stored stay, so the names do not come and go with it.
        groups: groups ?? cur?.groups ?? [],
        updated_at: new Date(t).toISOString(),
        usage_updated_at: cur?.usage_updated_at ?? null,
      };
    };
    return lease ? this.write(lease, build, t) : build(null);
  }

  // Usage stage for the given accounts. Gateway trouble never throws here: accounts in a failed
  // chunk keep the usage they had, and when every chunk failed nothing is written at all.
  private async usageStage(gw: GatewayClient, now: () => number, lease: Lease, ids: number[]): Promise<void> {
    if (!ids.length) return;
    const { usage, failed } = await gw.usage(ids);
    const got = new Set(ids.filter((id) => !failed.has(id)));
    if (!got.size) return;
    await this.write(lease, (cur) =>
      cur && {
        ...cur,
        accounts: cur.accounts.map((a) => (got.has(a.id) ? { ...a, usage: pickUsage(usage.get(a.id)) } : a)),
        usage_updated_at: new Date(now()).toISOString(),
      },
    );
  }

  // A stage re-reads the row and replaces only its own part, so a list write keeps usage that
  // arrived meanwhile and a usage write keeps a newer list. The lease check stops a refresh that
  // outlived its lease from overwriting its successor's data.
  private write<T extends Snapshot | null>(lease: Lease, build: (cur: Snapshot | null) => T, listAt: number | null = null): Promise<T> {
    const run = this.writes.then(async () => {
      const snap = build((await this.read())?.snap ?? null);
      if (snap) {
        await this.d1
          .prepare(
            // updated_at moves only when it is still what this refresh started from: after a
            // markStale() in between, this list may predate the change that call announced.
            `UPDATE snapshots SET body = ?, updated_at = CASE WHEN updated_at = ? THEN COALESCE(?, updated_at) ELSE updated_at END
             WHERE key = ? AND refresh_started_at = ?`,
          )
          .bind(JSON.stringify(snap), lease.seen, listAt, KEY, lease.at)
          .run();
      }
      return snap;
    });
    this.writes = run.catch(() => {});
    return run;
  }

  // One statement, so of any number of simultaneous callers exactly one gets a row back. It also
  // creates the row, with an empty body, on the very first load.
  private async takeLease(t: number): Promise<Lease | null> {
    const row = await this.d1
      .prepare(
        `INSERT INTO snapshots (key, body, updated_at, refresh_started_at) VALUES (?, '', 0, ?)
         ON CONFLICT (key) DO UPDATE SET refresh_started_at = excluded.refresh_started_at
         WHERE snapshots.refresh_started_at <= ? RETURNING updated_at`,
      )
      .bind(KEY, t, t - LEASE_MS)
      .first<{ updated_at: number }>();
    return row ? { at: t, seen: row.updated_at } : null;
  }

  // Only the owner gives the lease back. If that fails it simply runs out after LEASE_MS.
  // `value` is what refresh_started_at becomes: 0 frees it at once, a past time lets it run out later.
  private async release(lease: Lease, value = 0): Promise<void> {
    try {
      await this.d1
        .prepare('UPDATE snapshots SET refresh_started_at = ? WHERE key = ? AND refresh_started_at = ?')
        .bind(Math.max(0, Math.min(value, lease.at)), KEY, lease.at)
        .run();
    } catch (e) {
      console.error('account refresh: lease not released', e);
    }
  }
}

// Groups are decorative: they only give the ids on the rows a name. A call that fails must not
// cost the list, so it answers null here (and says so in the log) instead of throwing.
async function groupsIfAny(gw: GatewayClient): Promise<Group[] | null> {
  try {
    return await gw.listGroups();
  } catch (e) {
    console.error('account refresh: groups not fetched', e instanceof GatewayError ? e.detail : e);
    return null;
  }
}

// '' (the placeholder a first lease creates) and anything unreadable count as no snapshot.
// A snapshot stored before accounts carried their groups has neither `groups` nor `group_ids`
// on its rows, and a row put in by accountAdded() has the ids as its maker had them: whatever
// is stored, every row read has a clean list.
function parse(body: string): Snapshot | null {
  try {
    const s = JSON.parse(body) as Partial<Snapshot> | null;
    if (!s || !Array.isArray(s.accounts) || typeof s.updated_at !== 'string') return null;
    return {
      accounts: s.accounts.map((a) => ({ ...a, group_ids: normalizeGroupIds(a.group_ids) })),
      groups: Array.isArray(s.groups) ? s.groups : [],
      updated_at: s.updated_at,
      usage_updated_at: s.usage_updated_at ?? null,
    };
  } catch {
    return null;
  }
}
