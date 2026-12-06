// The account snapshot in D1: what each read answers, and what a refresh may and may not write.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/app.ts';
import { GatewayClient } from '../src/gateway.ts';
import { SnapshotStore } from '../src/snapshot.ts';
import { account, ORIGIN, setup, type FakeGateway } from './helpers.ts';

const LIST = '/api/v1/admin/accounts'; // pathname of the list call; the usage call below starts with it too
const USAGE = '/api/v1/admin/accounts/usage/batch';
const listCalls = (gw: FakeGateway) => gw.count(LIST + '?');
const usageCalls = (gw: FakeGateway) => gw.calls.filter((c) => c.path === USAGE).map((c) => (c.body as { account_ids: number[] }).account_ids);
const u = (pct: number) => ({ five_hour: { utilization: pct, resets_at: '2026-12-01T05:00:00Z' } });
const iso = (ms: number) => new Date(ms).toISOString();
type Row = { id: number; name: string; capacity: { max: number }; usage: { five_hour: { utilization: number } } | null; group_ids: number[] };
const pct = (a: Row) => a.usage?.five_hour.utilization ?? null;
const GROUPS = '/api/v1/admin/groups/all';
const group = (id: number, name: string, platform = 'anthropic') => ({ id, name, platform, status: 'active', description: '' });

// An admin, two accounts with usage, and a clock the test moves by hand.
async function start(opts: { refreshTimeoutMs?: number } = {}) {
  const clock = { now: Date.parse('2026-12-01T00:00:00Z') };
  const t = setup({ now: () => clock.now, ...opts });
  t.gw.users = [{ id: 1, email: 'boss@example.com', password: 'pw', role: 'admin' }];
  t.gw.accounts = [account(1), account(2)];
  t.gw.usage = { 1: u(10), 2: u(20) };
  const { cookie } = await t.login('boss@example.com', 'pw');
  const get = (path = '/api/accounts') => t.call('GET', path, { cookie });
  const row = () => {
    const r = t.sql.prepare('SELECT body, updated_at, refresh_started_at FROM snapshots').get();
    return r ? ({ ...r } as { body: string; updated_at: number; refresh_started_at: number }) : null;
  };
  const stored = () =>
    JSON.parse(row()!.body) as { accounts: Row[]; groups: { id: number; name: string; platform: string }[]; updated_at: string; usage_updated_at: string | null };
  // Reads issued straight at the store all reach D1 before any of them goes on, which HTTP calls
  // (each verifying a session first) cannot guarantee: this is how a true race is staged.
  const background: Promise<unknown>[] = [];
  const client = new GatewayClient(t.env.GATEWAY_BASE_URL, t.env.GATEWAY_ADMIN_KEY, t.gw.fetch);
  const read = () => new SnapshotStore(t.env.DB).get(client, () => clock.now, (p) => void background.push(p));
  return { ...t, clock, cookie, get, row, stored, read, background };
}

// Same, with the first load done: a complete snapshot is stored and no lease is held.
async function warm(opts: { refreshTimeoutMs?: number } = {}) {
  const s = await start(opts);
  await s.get();
  await s.settle();
  return s;
}

// Holds gateway calls to the matching paths back until the returned function is called.
function gate(gw: FakeGateway, match: (path: string) => boolean) {
  let open!: () => void;
  const opened = new Promise<void>((r) => (open = r));
  gw.hold = (path) => (match(path) ? opened : undefined);
  return open;
}

// Background work that a test cannot await directly (the refresh as a whole is still held back).
async function until(cond: () => boolean) {
  for (let i = 0; i < 1000 && !cond(); i++) await new Promise((r) => setImmediate(r));
  assert.ok(cond(), 'condition reached');
}

test('first load: the list is waited for, usage arrives in the background', async () => {
  const s = await start();
  const open = gate(s.gw, (p) => p === USAGE);
  const first = await s.get();
  assert.equal(first.status, 200);
  assert.deepEqual(first.body.accounts.map((a: Row) => [a.id, a.usage]), [[1, null], [2, null]]);
  assert.equal(first.body.updated_at, iso(s.clock.now));
  assert.equal(first.body.usage_updated_at, null);
  assert.equal(first.body.refreshing, true);
  assert.equal(s.row()!.refresh_started_at, s.clock.now, 'the lease is held while usage is on its way');

  // The row is fresh by now, but the usage stage still runs: the page is told to ask again.
  const during = await s.get();
  assert.equal(during.body.refreshing, true);
  assert.equal(during.body.accounts[0].usage, null);
  assert.equal(listCalls(s.gw), 1);

  open();
  await s.settle();
  const after = await s.get();
  assert.deepEqual(after.body.accounts.map(pct), [10, 20]);
  assert.equal(after.body.usage_updated_at, iso(s.clock.now));
  assert.equal(after.body.refreshing, false);
  assert.equal(s.row()!.refresh_started_at, 0, 'lease released');
  assert.equal(listCalls(s.gw), 1);
  assert.deepEqual(usageCalls(s.gw), [[1, 2]]);
});

test('first load raced by two requests: both are answered, one of them stores', async () => {
  const s = await start();
  const [a, b] = await Promise.all([s.read(), s.read()]);
  assert.deepEqual([a.snap.accounts.length, b.snap.accounts.length], [2, 2]);
  assert.deepEqual([a.refreshing, b.refreshing], [true, true]);
  assert.equal(listCalls(s.gw), 2, 'the one without the lease fetched its own copy');
  assert.equal(s.background.length, 1, 'only the lease holder goes on to the usage stage');
  await Promise.all(s.background);
  assert.deepEqual(s.stored().accounts.map(pct), [10, 20]);
  assert.equal(s.row()!.refresh_started_at, 0);
  assert.deepEqual(usageCalls(s.gw), [[1, 2]]);
});

test('fresh hit: for 30 s both routes answer from the stored row, in any isolate, without gateway calls', async () => {
  const s = await warm();
  const calls = s.gw.calls.length;
  s.clock.now += 29_000;
  s.gw.accounts = [account(1, { name: 'renamed' })]; // not looked at until the row is stale
  const r = await s.get();
  const p = await s.get('/api/admin/accounts');
  assert.deepEqual(Object.keys(r.body).sort(), ['accounts', 'groups', 'refreshing', 'updated_at', 'usage_updated_at'], 'keys of the answer');
  assert.equal(r.body.refreshing, false);
  assert.equal(p.body.refreshing, false);
  assert.equal(r.body.updated_at, iso(s.clock.now - 29_000));
  assert.equal(p.body.updated_at, r.body.updated_at);
  assert.deepEqual(p.body.accounts.map((a: Row) => a.name), ['account-1', 'account-2']);

  // Another isolate (a second app on the same database) starts warm too.
  const other = createApp({ fetch: s.gw.fetch, now: () => s.clock.now });
  const res = await other(new Request(ORIGIN + '/api/accounts', { headers: { cookie: s.cookie } }), s.env);
  assert.equal(res.status, 200);
  assert.deepEqual(((await res.json()) as { accounts: Row[] }).accounts.map(pct), [10, 20]);
  assert.equal(s.gw.calls.length, calls);
});

test('stale hit: the old snapshot is answered at once and refreshed in the background', async () => {
  const s = await warm();
  const t0 = s.clock.now;
  s.clock.now += 31_000;
  s.gw.accounts = [account(1, { name: 'renamed' }), account(2), account(3)];
  s.gw.usage = { 1: u(11), 2: u(22), 3: u(33) };
  const open = gate(s.gw, (p) => p === LIST); // the gateway has not answered the list yet
  const stale = await s.get();
  assert.equal(stale.status, 200);
  assert.equal(stale.body.refreshing, true);
  assert.equal(stale.body.updated_at, iso(t0));
  assert.deepEqual(stale.body.accounts.map((a: Row) => [a.id, a.name, pct(a)]), [[1, 'ac*******', 10], [2, 'ac*******', 20]]);
  assert.deepEqual(usageCalls(s.gw), [[1, 2], [1, 2]], 'usage for the known accounts is asked for alongside the list');

  open();
  await s.settle();
  const fresh = await s.get();
  assert.equal(fresh.body.refreshing, false);
  assert.equal(fresh.body.updated_at, iso(s.clock.now));
  assert.equal(fresh.body.usage_updated_at, iso(s.clock.now));
  assert.deepEqual(fresh.body.accounts.map((a: Row) => [a.id, a.name, pct(a)]), [[1, 're*****', 11], [2, 'ac*******', 22], [3, 'ac*******', 33]]);
  assert.deepEqual(usageCalls(s.gw), [[1, 2], [1, 2], [3]], 'afterwards only for the account the list added');
  assert.equal(listCalls(s.gw), 2);
  assert.equal(s.row()!.refresh_started_at, 0);
});

test('lease: simultaneous stale reads start one refresh; a dead refresh blocks the next for 45 s', async () => {
  const s = await warm();
  s.clock.now += 31_000;
  const rs = await Promise.all([s.read(), s.read(), s.read()]);
  assert.deepEqual(rs.map((r) => r.refreshing), [true, true, true]);
  assert.equal(s.background.length, 1, 'three stale reads, one refresh');
  await Promise.all(s.background);
  assert.equal(listCalls(s.gw), 2, 'the first load plus exactly one refresh');
  assert.equal(s.gw.count('/api/v1/admin/ops/concurrency'), 2);
  assert.equal(s.row()!.refresh_started_at, 0);

  // While a refresh is under way, further stale reads are answered and start nothing.
  s.clock.now += 31_000;
  const open = gate(s.gw, (p) => p === LIST);
  for (const path of ['/api/accounts', '/api/admin/accounts', '/api/accounts']) {
    const r = await s.get(path);
    assert.deepEqual([r.status, r.body.refreshing], [200, true]);
  }
  open();
  await s.settle();
  assert.equal(listCalls(s.gw), 3);

  // A refresh that died without releasing: nobody starts another until its lease has run out.
  s.clock.now += 31_000;
  s.sql.prepare('UPDATE snapshots SET refresh_started_at = ?').run(s.clock.now - 44_000);
  assert.equal((await s.get()).body.refreshing, true);
  await s.settle();
  assert.equal(listCalls(s.gw), 3);
  s.clock.now += 1_000;
  assert.equal((await s.get()).body.refreshing, true);
  await s.settle();
  assert.equal(listCalls(s.gw), 4);
  assert.equal((await s.get()).body.refreshing, false);
});

test('usage: accounts in a failed chunk keep what they had; when all fail usage_updated_at stays', async () => {
  const s = await start();
  s.gw.accounts = Array.from({ length: 150 }, (_, i) => account(i + 1)); // chunks 1-100 and 101-150
  s.gw.usage = { 1: u(10), 2: u(20), 150: u(30) };
  const refresh = async () => {
    await s.get();
    await s.settle();
    const { body } = await s.get(); // fresh again: answered from the row
    const of = (id: number) => pct(body.accounts.find((a: Row) => a.id === id));
    return { usageAt: body.usage_updated_at, listAt: body.updated_at, of };
  };
  await refresh();

  s.clock.now += 31_000;
  s.gw.usage = { 1: u(11), 150: u(31) };
  s.gw.failUsage = (ids) => ids.includes(1);
  let v = await refresh();
  assert.deepEqual([v.of(1), v.of(2), v.of(150)], [10, 20, 31], 'the failed chunk is carried over, the other one is new');
  assert.equal(v.usageAt, iso(s.clock.now));

  // The chunk works again: account 2 has no usage at the gateway any more, and that is taken over too.
  s.clock.now += 31_000;
  s.gw.failUsage = false;
  v = await refresh();
  assert.deepEqual([v.of(1), v.of(2), v.of(150)], [11, null, 31]);
  const lastUsage = s.clock.now;

  s.clock.now += 31_000;
  s.gw.usage = { 1: u(99), 150: u(99) };
  s.gw.failUsage = true;
  v = await refresh();
  assert.deepEqual([v.of(1), v.of(2), v.of(150)], [11, null, 31]);
  assert.equal(v.usageAt, iso(lastUsage), 'unchanged when every chunk failed');
  assert.equal(v.listAt, iso(s.clock.now), 'the list is not held up by usage');
});

test('list failure: the old snapshot stays and keeps being served', async () => {
  const s = await warm();
  const t0 = s.clock.now;
  const before = s.row()!;

  // The whole gateway is down: nothing in the row changes.
  s.clock.now += 31_000;
  s.gw.down = true;
  const r = await s.get();
  assert.equal(r.status, 200);
  assert.equal(r.body.refreshing, true);
  assert.deepEqual(r.body.accounts.map((a: Row) => [a.id, pct(a)]), [[1, 10], [2, 20]]);
  await s.settle();
  assert.deepEqual({ ...s.row()!, refresh_started_at: 0 }, before, 'row untouched');

  // The lease is kept for a short cool-down, so reads in the next seconds do not ask the gateway again.
  const tried = listCalls(s.gw);
  s.clock.now += 14_000;
  assert.equal((await s.get()).body.refreshing, true);
  await s.settle();
  assert.equal(listCalls(s.gw), tried, 'no new attempt during the cool-down');
  s.clock.now += 1_000;

  // Only the list call fails: the list part stays as it was, usage still moves on.
  s.gw.down = false;
  s.gw.failAccounts = true;
  s.gw.usage = { 1: u(11), 2: u(22) };
  const again = await s.get();
  assert.equal(again.status, 200);
  assert.equal(again.body.updated_at, iso(t0));
  await s.settle();
  assert.equal(s.row()!.updated_at, t0);
  assert.equal(s.stored().updated_at, iso(t0));
  assert.deepEqual(s.stored().accounts.map((a) => [a.id, a.name, pct(a)]), [[1, 'account-1', 11], [2, 'account-2', 22]]);
  assert.equal(listCalls(s.gw), 3, 'each stale read outside a cool-down tried once');

  // The gateway is back: once the cool-down is over the next read refreshes as usual.
  s.clock.now += 15_000;
  s.gw.failAccounts = false;
  s.gw.accounts = [account(1)];
  assert.equal((await s.get()).body.accounts.length, 2);
  await s.settle();
  const fresh = await s.get();
  assert.deepEqual([fresh.body.accounts.length, fresh.body.refreshing, fresh.body.updated_at], [1, false, iso(s.clock.now)]);
});

test('slow gateway: a stored snapshot is answered at once though every call outlasts the timeout', async () => {
  const s = await warm({ refreshTimeoutMs: 40 });
  const before = s.row()!;
  s.clock.now += 31_000;
  s.gw.delayMs = 400;
  const started = Date.now();
  const r = await s.get();
  const took = Date.now() - started;
  assert.equal(r.status, 200);
  assert.equal(r.body.refreshing, true);
  assert.deepEqual(r.body.accounts.map(pct), [10, 20]);
  assert.ok(took < 400, `answered in ${took} ms, without waiting for the gateway`);
  await s.settle(); // the refresh gives up when its calls time out
  assert.deepEqual({ ...s.row()!, refresh_started_at: 0 }, before, 'row untouched');
  assert.ok(s.row()!.refresh_started_at > 0, 'lease kept for the cool-down');
  assert.equal((await s.get()).status, 200);
  await s.settle();
});

test('slow gateway without a snapshot: 502 as before, and the lease is given back', async () => {
  const s = await start({ refreshTimeoutMs: 40 });
  s.gw.delayMs = 400;
  const r = await s.get();
  assert.equal(r.status, 502);
  assert.equal(r.body.error, '暂时无法获取账号数据，请稍后重试。');
  assert.equal(s.row()!.refresh_started_at, 0);
  s.gw.delayMs = 0;
  const ok = await s.get();
  assert.deepEqual([ok.status, ok.body.accounts.length, ok.body.refreshing], [200, 2, true]);
  await s.settle();
});

test('stages replace only their own part, whichever arrives first', async () => {
  // Usage first, the list later: the list write keeps the usage that arrived meanwhile.
  const a = await warm();
  a.clock.now += 31_000;
  a.gw.accounts = [account(1, { concurrency: 9 }), account(2)];
  a.gw.usage = { 1: u(11), 2: u(22) };
  let open = gate(a.gw, (p) => p === LIST);
  await a.get();
  await until(() => a.stored().usage_updated_at === iso(a.clock.now));
  let mid = await a.get();
  assert.deepEqual(mid.body.accounts.map((x: Row) => [x.capacity.max, pct(x)]), [[5, 11], [5, 22]], 'old list, new usage');
  assert.equal(mid.body.refreshing, true);
  open();
  await a.settle();
  let end = await a.get();
  assert.deepEqual(end.body.accounts.map((x: Row) => [x.capacity.max, pct(x)]), [[9, 11], [5, 22]]);
  assert.equal(end.body.refreshing, false);

  // The list first, usage later: the usage write keeps the newer list.
  const b = await warm();
  b.clock.now += 31_000;
  b.gw.accounts = [account(1, { concurrency: 9 }), account(2)];
  b.gw.usage = { 1: u(11), 2: u(22) };
  open = gate(b.gw, (p) => p === USAGE);
  await b.get();
  await until(() => b.row()!.updated_at === b.clock.now);
  mid = await b.get();
  assert.deepEqual(mid.body.accounts.map((x: Row) => [x.capacity.max, pct(x)]), [[9, 10], [5, 20]], 'new list, usage carried over');
  assert.equal(mid.body.refreshing, true, 'fresh, but the usage stage still holds the lease');
  open();
  await b.settle();
  end = await b.get();
  assert.deepEqual(end.body.accounts.map((x: Row) => [x.capacity.max, pct(x)]), [[9, 11], [5, 22]]);
  assert.equal(end.body.refreshing, false);
});

test('a refresh that outlived its lease writes nothing and leaves its successor the lease', async () => {
  const s = await warm();
  s.clock.now += 31_000;
  s.gw.accounts = [account(1, { name: 'too-late' })];
  s.gw.usage = { 1: u(99) };
  const open = gate(s.gw, (p) => p.startsWith(LIST));
  await s.get();
  // 46 s on, another refresh has taken the lease over.
  const successor = s.clock.now + 46_000;
  s.sql.prepare('UPDATE snapshots SET refresh_started_at = ?').run(successor);
  const before = s.row()!;
  open();
  await s.settle();
  assert.deepEqual(s.row(), before);
  assert.equal(s.row()!.refresh_started_at, successor);
});

test('markStale: the next read refreshes, and a refresh already under way cannot hide it', async () => {
  const s = await warm();
  const store = new SnapshotStore(s.env.DB);
  await store.markStale();
  assert.equal((await store.read())!.updatedAt, 0);
  assert.equal((await s.get()).body.refreshing, true, 'stale although younger than 30 s');
  await s.settle();
  assert.equal(listCalls(s.gw), 2);
  assert.equal((await s.get()).body.refreshing, false);

  // Marked while a refresh is fetching the list: that list may predate the change, so the row
  // stays stale and the read after it refreshes once more.
  s.clock.now += 31_000;
  const open = gate(s.gw, (p) => p === LIST);
  await s.get();
  await store.markStale();
  open();
  await s.settle();
  assert.equal(s.row()!.updated_at, 0);
  assert.equal(s.stored().updated_at, iso(s.clock.now), 'the list itself was still stored');
  assert.equal((await s.get()).body.refreshing, true);
  await s.settle();
  assert.equal(listCalls(s.gw), 4);
  assert.equal((await s.get()).body.refreshing, false);
});

test('a member with nothing assigned gets the same shape without gateway or snapshot work', async () => {
  const s = await start();
  s.gw.users.push({ id: 2, email: 'm@example.com', password: 'pw', role: 'user' });
  s.addMember('m@example.com');
  const m = await s.login('m@example.com', 'pw');
  const r = await s.call('GET', '/api/accounts', { cookie: m.cookie });
  assert.deepEqual(r.body, { accounts: [], groups: [], updated_at: iso(s.clock.now), usage_updated_at: null, refreshing: false }, 'the same shape, empty');
  assert.equal(s.gw.count('/api/v1/admin/'), 0);
  assert.equal(s.row(), null);
});

test('groups: stored with the list; a groups call that fails keeps the stored ones and never fails the stage', async () => {
  const s = await start();
  s.gw.accounts = [account(1, { group_ids: [3] }), account(2, { group_ids: [4, 3] })];
  s.gw.groups = [group(3, 'three'), group(4, 'four', 'openai'), group(5, 'empty')];
  const ids = (rows: Row[]) => rows.map((a) => [a.id, a.group_ids]);
  const first = await s.get();
  assert.deepEqual(ids(first.body.accounts), [[1, [3]], [2, [3, 4]]], 'the first answer carries the group ids');
  assert.deepEqual(first.body.groups, [{ id: 4, name: 'four' }, { id: 3, name: 'three' }], 'and names the groups that occur, by name');
  await s.settle();
  const all = [{ id: 3, name: 'three', platform: 'anthropic' }, { id: 4, name: 'four', platform: 'openai' }, { id: 5, name: 'empty', platform: 'anthropic' }];
  assert.deepEqual(s.stored().groups, all, 'every group is stored, with its platform and nothing else');
  assert.equal(s.gw.count(GROUPS), 1, 'one groups call per list stage');

  // The groups call fails while the list has changed: the list is taken over, the names stay.
  s.clock.now += 31_000;
  s.gw.failGroups = true;
  s.gw.groups = [group(3, 'renamed')];
  s.gw.accounts = [account(1, { group_ids: [4] }), account(2, { group_ids: [4, 3] }), account(3, { group_ids: [5] })];
  await s.get();
  await s.settle();
  const kept = await s.get();
  assert.equal(kept.body.refreshing, false, 'the refresh counted as done');
  assert.equal(kept.body.updated_at, iso(s.clock.now), 'the list stage wrote its list');
  assert.deepEqual(ids(kept.body.accounts), [[1, [4]], [2, [3, 4]], [3, [5]]], 'the new list');
  assert.deepEqual(kept.body.groups, [{ id: 5, name: 'empty' }, { id: 4, name: 'four' }, { id: 3, name: 'three' }], 'the names stored before');
  assert.deepEqual(s.stored().groups, all, 'stored groups untouched');
  assert.equal(s.row()!.refresh_started_at, 0, 'no cool-down: nothing the page needs has failed');
  assert.equal(s.gw.count(GROUPS), 2, 'it was asked for');

  // It answers again: what it says replaces what was stored. A group that is gone leaves its id on the rows, without a name.
  s.clock.now += 31_000;
  s.gw.failGroups = false;
  await s.get();
  await s.settle();
  const renamed = await s.get();
  assert.deepEqual(ids(renamed.body.accounts), [[1, [4]], [2, [3, 4]], [3, [5]]], 'rows unchanged');
  assert.deepEqual(renamed.body.groups, [{ id: 3, name: 'renamed' }], 'only the group the gateway still has');

  // An empty list is an answer too, not a failure.
  s.clock.now += 31_000;
  s.gw.groups = [];
  await s.get();
  await s.settle();
  assert.deepEqual(s.stored().groups, [], 'no groups on the gateway any more');
  assert.deepEqual((await s.get()).body.groups, [], 'and none in the answer');
});

test('groups: without any stored, a failing or hanging groups call still gives the list, with no names', async () => {
  const s = await start({ refreshTimeoutMs: 40 });
  s.gw.accounts = [account(1, { group_ids: [3] })];
  s.gw.groups = [group(3, 'three')];
  s.gw.failGroups = true;
  const failed = await s.get();
  assert.deepEqual([failed.status, failed.body.accounts[0].group_ids, failed.body.groups], [200, [3], []], 'first load with a failing groups call');
  await s.settle();
  assert.deepEqual(s.stored().groups, [], 'nothing to keep, nothing stored');
  assert.deepEqual((await s.get()).body.accounts.map(pct), [10], 'usage arrived as usual');

  // A groups call that never answers is given up on at the timeout; the list is stored all the same.
  const h = await start({ refreshTimeoutMs: 40 });
  h.gw.accounts = [account(1, { group_ids: [3] })];
  h.gw.hangPath = GROUPS;
  const hung = await h.get();
  assert.deepEqual([hung.status, hung.body.accounts.length, hung.body.groups], [200, 1, []], 'first load with a hanging groups call');
  await h.settle();
  assert.equal(h.row()!.updated_at, h.clock.now, 'the list was stored');
});

test('groups: the gateway\'s list is read leniently, malformed items are skipped', async () => {
  const s = await start();
  const client = new GatewayClient(s.env.GATEWAY_BASE_URL, s.env.GATEWAY_ADMIN_KEY, s.gw.fetch);
  s.gw.groups = [
    group(5, 'five'),
    null,
    'six',
    [7, 'seven'],
    { id: 0, name: 'zero' },
    { id: -1, name: 'negative' },
    { id: 1.5, name: 'fraction' },
    { id: '8', name: 'id as text' },
    { id: 9 },
    { id: 10, name: 42 },
    { id: 11, name: '  ' },
    { id: 5, name: 'five again' },
    { id: 12, name: 'no platform' },
    { id: 13, name: 'odd platform', platform: 7 },
  ];
  assert.deepEqual(
    await client.listGroups(),
    [{ id: 5, name: 'five', platform: 'anthropic' }, { id: 12, name: 'no platform', platform: '' }, { id: 13, name: 'odd platform', platform: '' }],
    'only items with a positive integer id and a name, each id once',
  );
  assert.equal(s.gw.calls.at(-1)!.headers.get('x-api-key'), s.env.GATEWAY_ADMIN_KEY, 'asked for with the admin key');

  // Anything but a list is a failure, like a refusal: the caller keeps what it had.
  s.gw.groups = { items: [group(5, 'five')] } as never;
  await assert.rejects(client.listGroups(), /groups\/all: not a list/, 'an answer that is not a list');
  s.gw.failGroups = true;
  await assert.rejects(client.listGroups(), /groups\/all: status 503/, 'an error answer');
});

test('a snapshot stored before accounts carried groups still reads, and the next refresh fills them in', async () => {
  const s = await warm();
  // The body as the previous version wrote it: no `groups`, rows without `group_ids`.
  const now = s.stored();
  const legacy = { accounts: now.accounts.map(({ group_ids: _, ...a }) => a), updated_at: now.updated_at, usage_updated_at: now.usage_updated_at };
  s.sql.prepare('UPDATE snapshots SET body = ?').run(JSON.stringify(legacy));
  assert.ok(!s.row()!.body.includes('group'), 'the stored body knows nothing about groups');
  const calls = s.gw.calls.length;

  for (const path of ['/api/accounts', '/api/admin/accounts']) {
    const r = await s.get(path);
    assert.equal(r.status, 200, `${path} answers from the old body`);
    assert.deepEqual(r.body.accounts.map((a: Row) => [a.id, a.group_ids]), [[1, []], [2, []]], `${path}: rows read as being in no group`);
    assert.deepEqual(r.body.groups, [], `${path}: no groups`);
    assert.equal(r.body.refreshing, false, `${path}: the row is still fresh`);
  }
  assert.deepEqual((await s.get()).body.accounts.map(pct), [10, 20], 'the rest of the old rows is as it was');
  assert.equal(s.gw.calls.length, calls, 'all of it without asking the gateway');

  // Stale: answered from the old body at once, then replaced by a list that has the groups.
  s.clock.now += 31_000;
  s.gw.accounts = [account(1, { group_ids: [3] }), account(2)];
  s.gw.groups = [group(3, 'three')];
  const open = gate(s.gw, (p) => p === LIST);
  const stale = await s.get();
  assert.deepEqual([stale.status, stale.body.refreshing, stale.body.groups], [200, true, []], 'the old body is served while the refresh runs');
  // Usage arrives first and is written over the old body: that write must cope with it too.
  await until(() => s.stored().usage_updated_at === iso(s.clock.now));
  assert.deepEqual(s.stored().groups, [], 'a usage write over the old body stores it in the new form');
  open();
  await s.settle();
  const fresh = await s.get();
  assert.deepEqual(fresh.body.accounts.map((a: Row) => [a.id, a.group_ids, pct(a)]), [[1, [3], 10], [2, [], 20]], 'group ids arrived, usage was carried over');
  assert.deepEqual(fresh.body.groups, [{ id: 3, name: 'three' }], 'and so did the names');
  assert.equal(fresh.body.refreshing, false, 'refresh done');
});
