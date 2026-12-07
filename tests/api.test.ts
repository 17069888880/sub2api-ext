import { test } from 'node:test';
import assert from 'node:assert/strict';
import { account, ORIGIN, setup } from './helpers.ts';

function withUsers() {
  const t = setup();
  t.gw.users = [
    { id: 1, email: 'boss@example.com', password: 'pw-admin', role: 'admin' },
    { id: 2, email: 'Member@Example.com', password: 'pw-member', role: 'user' },
    { id: 3, email: 'stranger@example.com', password: 'pw-x', role: 'user' },
    { id: 4, email: 'twofa@example.com', password: 'pw-2fa', role: 'admin', totp: '123456' },
    { id: 5, email: 'banned@example.com', password: 'pw-b', role: 'user', status: 'disabled' },
  ];
  t.gw.accounts = [
    account(10, { name: 'alpha-main', credentials: { email: 'alpha@gmail.com' } }),
    account(11, { name: 'beta', rate_limit_reset_at: new Date(Date.now() + 3600_000).toISOString() }),
    account(12, { name: 'gamma', credentials: {}, extra: {} }),
  ];
  t.gw.usage = { 10: { five_hour: { utilization: 12, resets_at: '2026-12-01T05:00:00Z' } } };
  t.gw.concurrency = { 10: 1 };
  return t;
}

test('admin login sets a hardened cookie and audits', async () => {
  const t = withUsers();
  const r = await t.login('boss@example.com', 'pw-admin');
  assert.equal(r.status, 200);
  assert.deepEqual(r.body, { user: { email: 'boss@example.com', role: 'admin', can_add_accounts: false } });
  const sc = r.res.headers.get('set-cookie')!;
  for (const part of ['ext_session=', 'HttpOnly', 'Secure', 'SameSite=Lax', 'Path=/', 'Max-Age=7200']) assert.ok(sc.includes(part), part);
  assert.equal(r.res.headers.get('cache-control'), 'no-store');
  assert.equal(r.res.headers.get('x-content-type-options'), 'nosniff');
  assert.ok(!JSON.stringify(r.body).includes('tok-'), 'no gateway token in body');
  assert.ok(!sc.includes('tok-'), 'no gateway token in cookie');
  const audit = t.sql.prepare('SELECT actor_email, action FROM audit_log').all();
  assert.deepEqual(audit.map((a) => ({ ...a })), [{ actor_email: 'boss@example.com', action: 'login' }]);
  const me = await t.call('GET', '/api/me', { cookie: r.cookie });
  assert.deepEqual(me.body, { user: { email: 'boss@example.com', role: 'admin', can_add_accounts: false } });
});

test('member login records gateway user id and last login', async () => {
  const t = withUsers();
  const id = t.addMember('member@example.com', [10]);
  const r = await t.login('member@example.com', 'pw-member');
  assert.equal(r.status, 200);
  assert.equal(r.body.user.role, 'member');
  const row = t.sql.prepare('SELECT gateway_user_id, last_login_at FROM members WHERE id = ?').get(id) as Record<string, number>;
  assert.equal(row.gateway_user_id, 2);
  assert.ok(row.last_login_at > 0);
});

test('unknown user, disabled member, wrong password, disabled gateway user', async () => {
  const t = withUsers();
  t.addMember('stranger2@example.com');
  const r1 = await t.login('stranger@example.com', 'pw-x');
  assert.equal(r1.status, 403);
  assert.match(r1.body.error, /权限/);
  assert.equal(r1.res.headers.get('set-cookie'), null);

  t.addMember('member@example.com', [], 0);
  assert.equal((await t.login('member@example.com', 'pw-member')).status, 403);

  const r2 = await t.login('boss@example.com', 'nope');
  assert.equal(r2.status, 401);
  assert.equal(r2.body.error, '邮箱或密码错误，请检查后重试。');

  const r3 = await t.login('banned@example.com', 'pw-b');
  assert.equal(r3.status, 403);
  assert.equal(r3.body.error, '账号已被禁用');

  assert.equal((await t.call('POST', '/api/login', { body: { email: '' } })).status, 400);
});

test('2FA: 428 first, wrong code 428 again, then success', async () => {
  const t = withUsers();
  const r1 = await t.login('twofa@example.com', 'pw-2fa');
  assert.equal(r1.status, 428);
  assert.equal(r1.body.need_totp, true);
  assert.ok(!JSON.stringify(r1.body).includes('tmp-SECRET'), 'temp token never reaches the browser');

  const bad = await t.login('twofa@example.com', 'pw-2fa', { totp_code: '000000' });
  assert.equal(bad.status, 428);
  assert.equal(bad.body.error, '验证码错误，请重试');

  const fmt = await t.login('twofa@example.com', 'pw-2fa', { totp_code: '12' });
  assert.equal(fmt.status, 428);

  const ok = await t.login('twofa@example.com', 'pw-2fa', { totp_code: '123456' });
  assert.equal(ok.status, 200);
  assert.equal(ok.body.user.role, 'admin');
  const twofaCall = t.gw.calls.find((c) => c.path === '/api/v1/auth/login/2fa' && c.body && (c.body as { totp_code: string }).totp_code === '123456');
  assert.deepEqual(twofaCall!.body, { temp_token: 'tmp-SECRET-4', totp_code: '123456' });
});

test('failed logins are rate limited per client IP', async () => {
  const t = withUsers();
  const ip = { 'cf-connecting-ip': '198.51.100.7' };
  for (let i = 0; i < 10; i++) assert.equal((await t.login(`nobody${i}@example.com`, 'bad', {}, ip)).status, 401);
  const before = t.gw.count('/api/v1/auth/login');
  const blocked = await t.login('boss@example.com', 'pw-admin', {}, ip);
  assert.equal(blocked.status, 429);
  assert.match(blocked.body.error, /15 分钟/);
  assert.equal(t.gw.count('/api/v1/auth/login'), before, 'blocked attempts never reach the gateway');
  assert.equal((await t.login('boss@example.com', 'pw-admin', {}, { 'cf-connecting-ip': '203.0.113.9' })).status, 200);
});

test('member sees only assigned accounts, masked, without secrets', async () => {
  const t = withUsers();
  t.addMember('member@example.com', [10, 12, 999]);
  const { cookie } = await t.login('member@example.com', 'pw-member');
  await t.call('GET', '/api/accounts', { cookie }); // first load: the list at once, usage in the background
  await t.settle();
  const r = await t.call('GET', '/api/accounts', { cookie });
  assert.equal(r.status, 200);
  assert.deepEqual(r.body.accounts.map((a: { id: number }) => a.id), [10, 12]);
  const a10 = r.body.accounts[0];
  assert.equal(a10.name, 'al********');
  assert.equal(a10.email, 'al***@g***.com');
  assert.deepEqual(a10.capacity, { current: 1, max: 5 });
  assert.equal(a10.status, 'active');
  assert.deepEqual(a10.usage, { five_hour: { utilization: 12, resets_at: '2026-12-01T05:00:00Z' } });
  assert.equal(r.body.accounts[1].email, null);
  assert.equal(r.body.accounts[1].capacity.current, null);
  assert.equal(typeof r.body.updated_at, 'string');
  assert.equal(typeof r.body.usage_updated_at, 'string');
  assert.equal(r.body.refreshing, false);
  const text = JSON.stringify(r.body);
  for (const leak of ['alpha-main', 'alpha@gmail.com', 'test-admin-key', 'credentials', 'extra']) assert.ok(!text.includes(leak), leak);
  // The admin key goes only to the gateway.
  assert.ok(t.gw.calls.filter((c) => c.path.startsWith('/api/v1/admin/')).every((c) => c.headers.get('x-api-key') === 'test-admin-key'));
  assert.ok(t.gw.calls.filter((c) => c.path.startsWith('/api/v1/auth/')).every((c) => !c.headers.has('x-api-key')));
});

test('admin sees all accounts masked, and unmasked in the picker', async () => {
  const t = withUsers();
  const { cookie } = await t.login('boss@example.com', 'pw-admin');
  const r = await t.call('GET', '/api/accounts', { cookie });
  assert.equal(r.body.accounts.length, 3);
  assert.equal(r.body.accounts[1].status, 'rate_limited');
  assert.ok(r.body.accounts[1].status_until);
  assert.equal(r.body.accounts[0].name, 'al********');
  const p = await t.call('GET', '/api/admin/accounts', { cookie });
  assert.deepEqual(
    p.body.accounts[0],
    { id: 10, name: 'alpha-main', email: 'alpha@gmail.com', platform: 'anthropic', type: 'oauth', status: 'active', group_ids: [] },
    'the picker row, unmasked',
  );
  assert.deepEqual(Object.keys(p.body).sort(), ['accounts', 'groups', 'refreshing', 'updated_at'], 'keys of the picker answer');
  await t.settle();
});

// Accounts 10 and 12 share group 5, 10 is also in group 2, 11 is alone in group 7, 13 is in no
// group (the gateway then leaves the field out), and no account is in group 8.
function withGroups() {
  const t = withUsers();
  t.gw.accounts = [
    account(10, { name: 'alpha-main', group_ids: [5, 2] }),
    account(11, { name: 'beta', group_ids: [7] }),
    account(12, { name: 'gamma', group_ids: [5] }),
    account(13, { name: 'delta' }),
  ];
  t.gw.groups = [
    { id: 2, name: 'zeta-team', platform: 'anthropic', status: 'active', rate_multiplier: 1 },
    { id: 5, name: 'alpha-pool', platform: 'anthropic', status: 'active', rate_multiplier: 1 },
    { id: 7, name: 'other-openai', platform: 'openai', status: 'active', rate_multiplier: 2 },
    { id: 8, name: 'nobody-in-here', platform: 'gemini', status: 'active', rate_multiplier: 1 },
  ];
  return t;
}
type Grouped = { id: number; group_ids: number[] };
const groupIds = (rows: Grouped[]) => rows.map((a) => [a.id, a.group_ids]);

test('groups: a member is told only about the groups their own accounts are in', async () => {
  const t = withGroups();
  t.addMember('member@example.com', [10, 13, 999]);
  t.addMember('stranger@example.com', [12]);
  const m = await t.login('member@example.com', 'pw-member');
  const r = await t.call('GET', '/api/accounts', { cookie: m.cookie });
  assert.equal(r.status, 200, 'member list');
  assert.deepEqual(groupIds(r.body.accounts), [[10, [2, 5]], [13, []]], 'each row says which groups it is in');
  assert.deepEqual(r.body.groups, [{ id: 5, name: 'alpha-pool' }, { id: 2, name: 'zeta-team' }], 'the groups of those rows, by name, id and name only');
  const text = JSON.stringify(r.body);
  for (const hidden of ['other-openai', 'nobody-in-here']) assert.ok(!text.includes(hidden), `${hidden} is no group of this member`);
  await t.settle();

  // Account 12 shares group 5 with account 10, which is also in group 2: that one is not this member's.
  const s = await t.login('stranger@example.com', 'pw-x');
  const other = await t.call('GET', '/api/accounts', { cookie: s.cookie });
  assert.deepEqual(groupIds(other.body.accounts), [[12, [5]]], 'the other member has account 12 only');
  assert.deepEqual(other.body.groups, [{ id: 5, name: 'alpha-pool' }], 'group 2 belongs to an account of somebody else');

  // Accounts in no group, or none at all in the list: no groups.
  const admin = await t.login('boss@example.com', 'pw-admin');
  const assign = (id: number, account_ids: number[]) => t.call('PUT', `/api/admin/members/${id}/accounts`, { cookie: admin.cookie, body: { account_ids } });
  const members = (await t.call('GET', '/api/admin/members', { cookie: admin.cookie })).body.members as { id: number; email: string }[];
  const id = members.find((x) => x.email === 'stranger@example.com')!.id;
  for (const [ids, rows] of [[[13], [[13, []]]], [[999], []]] as const) {
    assert.equal((await assign(id, [...ids])).status, 200, `assign ${ids}`);
    const none = await t.call('GET', '/api/accounts', { cookie: s.cookie });
    assert.deepEqual(groupIds(none.body.accounts), rows, `rows when ${ids} is assigned`);
    assert.deepEqual(none.body.groups, [], `no groups when ${ids} is assigned`);
  }
});

test('groups: an admin gets the groups that occur in the list, in both account routes', async () => {
  const t = withGroups();
  const { cookie } = await t.login('boss@example.com', 'pw-admin');
  const occurring = [{ id: 5, name: 'alpha-pool' }, { id: 7, name: 'other-openai' }, { id: 2, name: 'zeta-team' }];
  const all = [[10, [2, 5]], [11, [7]], [12, [5]], [13, []]];
  const r = await t.call('GET', '/api/accounts', { cookie });
  assert.deepEqual(groupIds(r.body.accounts), all, 'rows of the account list');
  assert.deepEqual(r.body.groups, occurring, 'a group without accounts is left out');
  const p = await t.call('GET', '/api/admin/accounts', { cookie });
  assert.deepEqual(groupIds(p.body.accounts), all, 'rows of the picker');
  assert.deepEqual(p.body.groups, occurring, 'the picker names the same groups');
  await t.settle();
  assert.equal(t.gw.count('/api/v1/admin/groups/all'), 1, 'asked for once, with the list');
});

test('admin endpoints reject members and anonymous callers', async () => {
  const t = withUsers();
  t.addMember('member@example.com', [10]);
  const { cookie } = await t.login('member@example.com', 'pw-member');
  for (const [m, p, body] of [
    ['GET', '/api/admin/members'],
    ['POST', '/api/admin/members', { email: 'x@y.z' }],
    ['PUT', '/api/admin/members/1', { enabled: false }],
    ['DELETE', '/api/admin/members/1'],
    ['PUT', '/api/admin/members/1/accounts', { account_ids: [1] }],
    ['GET', '/api/admin/accounts'],
  ] as const) {
    assert.equal((await t.call(m, p, { cookie, body })).status, 403, `${m} ${p}`);
    assert.equal((await t.call(m, p, { body })).status, 401, `anon ${m} ${p}`);
  }
});

test('disabling a member takes effect on the next request', async () => {
  const t = withUsers();
  const id = t.addMember('member@example.com', [10]);
  const { cookie } = await t.login('member@example.com', 'pw-member');
  assert.equal((await t.call('GET', '/api/me', { cookie })).status, 200);
  t.sql.prepare('UPDATE members SET enabled = 0 WHERE id = ?').run(id);
  const r = await t.call('GET', '/api/accounts', { cookie });
  assert.equal(r.status, 401);
  assert.ok(r.res.headers.get('set-cookie')!.includes('Max-Age=0'));
  assert.equal((await t.call('GET', '/api/me', { cookie })).status, 401);
});

test('member management CRUD and assignment', async () => {
  const t = withUsers();
  const { cookie } = await t.login('boss@example.com', 'pw-admin');
  const c = await t.call('POST', '/api/admin/members', { cookie, body: { email: ' New@Example.com ', note: 'hi' } });
  assert.equal(c.status, 200);
  assert.deepEqual(c.body.member, {
    id: c.body.member.id,
    email: 'new@example.com',
    note: 'hi',
    enabled: true,
    bound: false,
    last_login_at: null,
    account_ids: [],
    can_add_accounts: false,
    add_template_account_id: null,
    add_concurrency: 4,
    authorized_account_ids: [],
  });
  const id = c.body.member.id;
  assert.equal((await t.call('POST', '/api/admin/members', { cookie, body: { email: 'NEW@example.com' } })).status, 409);
  assert.equal((await t.call('POST', '/api/admin/members', { cookie, body: { email: 'not-an-email' } })).status, 400);

  const u = await t.call('PUT', `/api/admin/members/${id}`, { cookie, body: { enabled: false } });
  assert.equal(u.body.member.enabled, false);
  assert.equal(u.body.member.note, 'hi');
  assert.equal((await t.call('PUT', `/api/admin/members/${id}`, { cookie, body: { enabled: 'no' } })).status, 400);

  const a = await t.call('PUT', `/api/admin/members/${id}/accounts`, { cookie, body: { account_ids: [12, 10, 12] } });
  assert.deepEqual(a.body.member.account_ids, [10, 12]);
  const a2 = await t.call('PUT', `/api/admin/members/${id}/accounts`, { cookie, body: { account_ids: [11] } });
  assert.deepEqual(a2.body.member.account_ids, [11]);
  assert.equal((await t.call('PUT', `/api/admin/members/${id}/accounts`, { cookie, body: { account_ids: [-1] } })).status, 400);

  const list = await t.call('GET', '/api/admin/members', { cookie });
  assert.deepEqual(list.body.members.map((m: { id: number; account_ids: number[] }) => [m.id, m.account_ids]), [[id, [11]]]);

  assert.deepEqual((await t.call('DELETE', `/api/admin/members/${id}`, { cookie })).body, { ok: true });
  assert.equal((await t.call('DELETE', `/api/admin/members/${id}`, { cookie })).status, 404);
  assert.equal((await t.call('PUT', `/api/admin/members/999`, { cookie, body: { note: 'x' } })).status, 404);
  assert.equal(t.sql.prepare('SELECT COUNT(*) AS n FROM member_accounts').get()!.n, 0);
  const actions = t.sql.prepare('SELECT action FROM audit_log ORDER BY id').all().map((r) => r.action);
  assert.deepEqual(actions, ['login', 'member.create', 'member.update', 'accounts.assign', 'accounts.assign', 'member.delete']);
});

test('cross-origin writes are rejected', async () => {
  const t = withUsers();
  const evil = await t.login('boss@example.com', 'pw-admin', {}, { origin: 'https://evil.test' });
  assert.equal(evil.status, 403);
  assert.equal(t.gw.count('/api/v1/auth/login'), 0);
  const { cookie } = await t.login('boss@example.com', 'pw-admin', {}, { origin: ORIGIN });
  const r = await t.call('POST', '/api/admin/members', { cookie, body: { email: 'a@b.c' }, headers: { origin: 'http://localhost:8795' } });
  assert.equal(r.status, 403);
  assert.equal(r.body.error, '请求来源无效，请刷新页面后重试');
  // GETs are not origin-checked.
  assert.equal((await t.call('GET', '/api/me', { cookie, headers: { origin: 'https://evil.test' } })).status, 200);
});

test('gateway failures become a plain 502', async () => {
  const t = withUsers();
  const { cookie } = await t.login('boss@example.com', 'pw-admin');
  t.gw.failAccounts = true;
  const r = await t.call('GET', '/api/accounts', { cookie });
  assert.equal(r.status, 502);
  assert.equal(r.body.error, '暂时无法获取账号数据，请稍后重试。');
  t.gw.down = true;
  const l = await t.login('boss@example.com', 'pw-admin');
  assert.equal(l.status, 502);
  assert.equal(l.body.error, '暂时无法连接网关，请稍后重试。');
});

test('optional concurrency and usage failures degrade instead of failing', async () => {
  const t = withUsers();
  t.gw.concurrency = 'fail';
  const { cookie } = await t.login('boss@example.com', 'pw-admin');
  const r = await t.call('GET', '/api/accounts', { cookie });
  assert.equal(r.status, 200);
  assert.ok(r.body.accounts.every((a: { capacity: { current: unknown } }) => a.capacity.current === null));
  await t.settle();
});

test('paginates at 100 and batches usage in chunks of 100', async () => {
  const t = withUsers();
  t.gw.accounts = Array.from({ length: 250 }, (_, i) => account(i + 1));
  const { cookie } = await t.login('boss@example.com', 'pw-admin');
  const r = await t.call('GET', '/api/admin/accounts', { cookie });
  assert.equal(r.body.accounts.length, 250);
  await t.settle(); // usage is fetched after the answer
  const pages = t.gw.calls.filter((c) => c.path.startsWith('/api/v1/admin/accounts?')).map((c) => c.path);
  assert.deepEqual(pages.sort(), [1, 2, 3].map((p) => `/api/v1/admin/accounts?page=${p}&page_size=100`));
  const batches = t.gw.calls.filter((c) => c.path === '/api/v1/admin/accounts/usage/batch');
  assert.deepEqual(batches.map((b) => (b.body as { account_ids: number[] }).account_ids.length).sort(), [100, 100, 50]);
  assert.ok(batches.every((b) => (b.body as { force: boolean }).force === false));
});

test('logout clears the cookie; unknown routes are 404', async () => {
  const t = withUsers();
  const r = await t.call('POST', '/api/logout');
  assert.deepEqual(r.body, { ok: true });
  assert.ok(r.res.headers.get('set-cookie')!.includes('Max-Age=0'));
  assert.equal((await t.call('GET', '/api/nope')).status, 404);
  assert.equal((await t.call('GET', '/api/login')).status, 405);
});

test('a hanging gateway times out into a 502', async () => {
  const hang = (_: string, init?: RequestInit) =>
    new Promise<Response>((_, reject) => init?.signal?.addEventListener('abort', () => reject(init.signal!.reason)));
  const t = setup({ fetch: hang, timeoutMs: 50 });
  const r = await t.login('a@b.c', 'pw');
  assert.equal(r.status, 502);
  assert.equal(r.body.error, '暂时无法连接网关，请稍后重试。');
});

test('member cookie lasts 12 h, admin cookie 2 h', async () => {
  const t = withUsers();
  t.addMember('member@example.com', [10]);
  const m = await t.login('member@example.com', 'pw-member');
  assert.ok(m.res.headers.get('set-cookie')!.includes('Max-Age=43200'));
  const rows = t.sql.prepare('SELECT role, expires_at - created_at AS ttl FROM sessions').all().map((r) => ({ ...r }));
  assert.deepEqual(rows, [{ role: 'member', ttl: 43200_000 }]);
});

test('member is bound to the first gateway user and checked on every request', async () => {
  const t = withUsers();
  const id = t.addMember('member@example.com', [10]);
  const first = await t.login('member@example.com', 'pw-member');
  assert.equal(first.status, 200);
  const bound = () => (t.sql.prepare('SELECT gateway_user_id FROM members WHERE id = ?').get(id) as { gateway_user_id: number | null }).gateway_user_id;
  assert.equal(bound(), 2);

  // The email now belongs to a different gateway user (e.g. deleted and re-registered).
  t.gw.users = t.gw.users.map((u) => (u.id === 2 ? { ...u, id: 22 } : u));
  const second = await t.login('member@example.com', 'pw-member');
  assert.equal(second.status, 403);
  assert.equal(bound(), 2, 'binding is not overwritten');
  const denied = t.sql.prepare("SELECT detail FROM audit_log WHERE action = 'login.denied'").all();
  assert.equal(denied.length, 1);
  assert.match(String(denied[0].detail), /binding_mismatch/);

  // An existing session whose uid no longer matches the binding is rejected.
  t.sql.prepare('UPDATE members SET gateway_user_id = 99 WHERE id = ?').run(id);
  assert.equal((await t.call('GET', '/api/me', { cookie: first.cookie })).status, 401);

  // Admin resets the binding; the next login binds the new gateway user.
  const admin = await t.login('boss@example.com', 'pw-admin');
  const before = await t.call('GET', '/api/admin/members', { cookie: admin.cookie });
  assert.equal(before.body.members[0].bound, true);
  const reset = await t.call('PUT', `/api/admin/members/${id}`, { cookie: admin.cookie, body: { reset_binding: true } });
  assert.equal(reset.status, 200);
  assert.equal(reset.body.member.bound, false);
  assert.equal((await t.call('PUT', `/api/admin/members/${id}`, { cookie: admin.cookie, body: { reset_binding: 'yes' } })).status, 400);
  const third = await t.login('member@example.com', 'pw-member');
  assert.equal(third.status, 200);
  assert.equal(bound(), 22);
});

test('parallel failed logins cannot exceed the limit', async () => {
  const t = withUsers();
  t.gw.delayMs = 20;
  const ip = { 'cf-connecting-ip': '198.51.100.20' };
  const results = await Promise.all(Array.from({ length: 25 }, (_, i) => t.login(`p${i}@example.com`, 'bad', {}, ip)));
  const statuses = results.map((r) => r.status);
  assert.equal(statuses.filter((s) => s === 401).length, 10);
  assert.equal(statuses.filter((s) => s === 429).length, 15);
  assert.equal(t.gw.count('/api/v1/auth/login'), 10);
});

test('failed logins are limited per email across addresses, and IPv6 per /64', async () => {
  const t = withUsers();
  for (let i = 0; i < 10; i++) {
    assert.equal((await t.login('Boss@Example.com ', 'bad', {}, { 'cf-connecting-ip': `203.0.113.${i}` })).status, 401);
  }
  const blocked = await t.login('boss@example.com', 'pw-admin', {}, { 'cf-connecting-ip': '192.0.2.200' });
  assert.equal(blocked.status, 429);

  const t6 = withUsers();
  for (let i = 0; i < 10; i++) {
    await t6.login(`v6-${i}@example.com`, 'bad', {}, { 'cf-connecting-ip': `2001:db8:aa:bb::${i + 1}` });
  }
  assert.equal((await t6.login('boss@example.com', 'pw-admin', {}, { 'cf-connecting-ip': '2001:db8:aa:bb:ffff::1' })).status, 429);
  assert.equal((await t6.login('boss@example.com', 'pw-admin', {}, { 'cf-connecting-ip': '2001:db8:aa:cc::1' })).status, 200);
});

test('disabled-user, no-access and 2FA-prompt answers count as failures; success does not', async () => {
  const t = withUsers();
  const ip = { 'cf-connecting-ip': '198.51.100.30' };
  for (let i = 0; i < 3; i++) assert.equal((await t.login('banned@example.com', 'pw-b', {}, ip)).status, 403);
  for (let i = 0; i < 3; i++) assert.equal((await t.login('stranger@example.com', 'pw-x', {}, ip)).status, 403);
  for (let i = 0; i < 3; i++) assert.equal((await t.login('twofa@example.com', 'pw-2fa', {}, ip)).status, 428);
  for (let i = 0; i < 5; i++) assert.equal((await t.login('boss@example.com', 'pw-admin', {}, ip)).status, 200);
  assert.equal((await t.login('boss@example.com', 'bad', {}, ip)).status, 401); // 10th counted attempt
  assert.equal((await t.login('boss@example.com', 'pw-admin', {}, ip)).status, 429);
  const t2 = withUsers();
  t2.gw.down = true;
  for (let i = 0; i < 12; i++) assert.equal((await t2.login('boss@example.com', 'pw-admin', {}, ip)).status, 502);
  t2.gw.down = false;
  assert.equal((await t2.login('boss@example.com', 'pw-admin', {}, ip)).status, 200, 'outages are not counted');
});

test('logout and member changes revoke sessions server-side', async () => {
  const t = withUsers();
  const admin = await t.login('boss@example.com', 'pw-admin');
  assert.equal((await t.call('POST', '/api/logout', { cookie: admin.cookie })).status, 200);
  assert.equal((await t.call('GET', '/api/me', { cookie: admin.cookie })).status, 401, 'old cookie is dead after logout');

  const boss = await t.login('boss@example.com', 'pw-admin');
  const id = t.addMember('member@example.com', [10]);
  const m1 = await t.login('member@example.com', 'pw-member');
  await t.call('PUT', `/api/admin/members/${id}`, { cookie: boss.cookie, body: { enabled: false } });
  await t.call('PUT', `/api/admin/members/${id}`, { cookie: boss.cookie, body: { enabled: true } });
  assert.equal((await t.call('GET', '/api/me', { cookie: m1.cookie })).status, 401, 're-enabling does not revive revoked sessions');

  const m2 = await t.login('member@example.com', 'pw-member');
  assert.equal((await t.call('GET', '/api/me', { cookie: m2.cookie })).status, 200);
  await t.call('DELETE', `/api/admin/members/${id}`, { cookie: boss.cookie });
  t.addMember('member@example.com', [10]);
  assert.equal((await t.call('GET', '/api/me', { cookie: m2.cookie })).status, 401, 'deleting revokes even if the email is re-added');
  assert.equal((await t.call('GET', '/api/me', { cookie: boss.cookie })).status, 200, 'admin session unaffected');
});

test('expired session rows are pruned on login', async () => {
  let now = Date.now();
  const t = setup({ now: () => now });
  t.gw.users = [{ id: 1, email: 'boss@example.com', password: 'pw', role: 'admin' }];
  const a = await t.login('boss@example.com', 'pw');
  now += 3 * 3600_000;
  assert.equal((await t.call('GET', '/api/me', { cookie: a.cookie })).status, 401);
  await t.login('boss@example.com', 'pw');
  assert.equal(t.sql.prepare('SELECT COUNT(*) AS n FROM sessions').get()!.n, 1);
});

test('robustness: bad ids, bad encoding, oversized bodies, account caps', async () => {
  const t = withUsers();
  const { cookie } = await t.login('boss@example.com', 'pw-admin');
  const id = t.addMember('member@example.com');
  for (const bad of ['%E0%A4%A', '01', '1e3', '0x1', '1.0', '-1', '99999999999999999999']) {
    assert.equal((await t.call('PUT', `/api/admin/members/${bad}`, { cookie, body: { note: 'x' } })).status, 404, bad);
  }
  assert.equal((await t.call('DELETE', '/api/admin/members/%ZZ', { cookie })).status, 404);

  const big = await t.call('POST', '/api/admin/members', { cookie, body: { email: 'a@b.c', note: 'x'.repeat(17000) } });
  assert.equal(big.status, 413);
  assert.equal(big.body.error, '提交的内容过大');
  // No content-length (streamed body): the read itself is capped.
  const chunk = new TextEncoder().encode('x'.repeat(4096));
  let sent = 0;
  const stream = new ReadableStream({
    pull(c) {
      if (sent++ < 10) c.enqueue(chunk);
      else c.close();
    },
  });
  const res = await t.handle(
    new Request(ORIGIN + '/api/login', { method: 'POST', body: stream, duplex: 'half' } as RequestInit),
    t.env,
  );
  assert.equal(res.status, 413);
  assert.ok(sent < 10, 'stopped reading early');

  const many = Array.from({ length: 1000 }, (_, i) => i + 1);
  const ok = await t.call('PUT', `/api/admin/members/${id}/accounts`, { cookie, body: { account_ids: [...many, 1, 2] } });
  assert.equal(ok.status, 200);
  assert.equal(ok.body.member.account_ids.length, 1000);
  const tooMany = await t.call('PUT', `/api/admin/members/${id}/accounts`, { cookie, body: { account_ids: [...many, 1001] } });
  assert.equal(tooMany.status, 400);
  assert.equal(t.sql.prepare('SELECT COUNT(*) AS n FROM member_accounts').get()!.n, 1000);
});

test('reveal=1 gives an admin full names and emails; a member stays masked whatever they send', async () => {
  const t = withUsers();
  t.addMember('member@example.com', [10]);
  const admin = await t.login('boss@example.com', 'pw-admin');
  await t.call('GET', '/api/accounts', { cookie: admin.cookie });
  await t.settle();

  const masked = await t.call('GET', '/api/accounts', { cookie: admin.cookie });
  assert.deepEqual([masked.body.accounts[0].name, masked.body.accounts[0].email], ['al********', 'al***@g***.com'], 'masked by default, for an admin too');
  const full = await t.call('GET', '/api/accounts?reveal=1', { cookie: admin.cookie });
  assert.equal(full.status, 200, 'reveal answers');
  assert.deepEqual([full.body.accounts[0].name, full.body.accounts[0].email], ['alpha-main', 'alpha@gmail.com'], 'in full for the admin');
  assert.deepEqual(Object.keys(full.body.accounts[0]).sort(), Object.keys(masked.body.accounts[0]).sort(), 'same row shape either way');
  for (const other of ['reveal=0', 'reveal=true', 'reveal=', 'show=1']) {
    const r = await t.call('GET', `/api/accounts?${other}`, { cookie: admin.cookie });
    assert.equal(r.body.accounts[0].name, 'al********', `${other} does not reveal`);
  }

  const member = await t.login('member@example.com', 'pw-member');
  const m = await t.call('GET', '/api/accounts?reveal=1', { cookie: member.cookie });
  assert.equal(m.status, 200, 'the member is answered');
  assert.deepEqual(m.body.accounts.map((a: { name: string; email: string }) => [a.name, a.email]), [['al********', 'al***@g***.com']], 'a member is never shown the full values');
  assert.ok(!JSON.stringify(m.body).includes('alpha'), 'nothing unmasked anywhere in the member answer');
});

test('the Fable 7-day window is passed on with the other usage windows, in display order', async () => {
  const t = withUsers();
  t.gw.usage = {
    10: {
      thirty_day: { utilization: 5, resets_at: '2026-12-20T00:00:00Z' },
      seven_day_fable: { utilization: 61, resets_at: '2026-12-05T00:00:00Z' },
      seven_day_sonnet: { utilization: 30, resets_at: '2026-12-05T00:00:00Z' },
      five_hour: { utilization: 12, resets_at: '2026-12-01T05:00:00Z' },
      seven_day: { utilization: 40, resets_at: '2026-12-05T00:00:00Z' },
      gemini_pro_daily: { utilization: 1 },
    },
  };
  const admin = await t.login('boss@example.com', 'pw-admin');
  await t.call('GET', '/api/accounts', { cookie: admin.cookie });
  await t.settle();
  const r = await t.call('GET', '/api/accounts', { cookie: admin.cookie });
  const usage = r.body.accounts.find((a: { id: number }) => a.id === 10).usage;
  assert.deepEqual(Object.keys(usage), ['five_hour', 'seven_day', 'seven_day_sonnet', 'seven_day_fable', 'thirty_day'], 'the five windows, ordered for display');
  assert.deepEqual(usage.seven_day_fable, { utilization: 61, resets_at: '2026-12-05T00:00:00Z' }, 'the Fable window as the gateway reported it');
});
