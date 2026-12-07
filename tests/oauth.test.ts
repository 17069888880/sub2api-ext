import { test } from 'node:test';
import assert from 'node:assert/strict';
import { account, FakeGateway, FULL_KEY, OAUTH_KEY, READ_KEY } from './helpers.ts';
import { buildAccountPayload, isSameClaudeAccount } from '../src/oauth.ts';
import {
  CODE,
  FINISH,
  FLOW_TTL,
  GW_ACCOUNTS,
  GW_DUP_LIST,
  GW_EXCHANGE,
  GW_LINK,
  HOUR,
  MSG_BAD_CODE,
  MSG_CREATE_FAILED,
  MSG_DUPLICATE,
  MSG_REGENERATE,
  MSG_STILL_RUNNING,
  NEW_EMAIL,
  SETTINGS_IN_CREDENTIALS,
  SETTINGS_IN_EXTRA,
  START,
  notes,
  tokens,
  world,
} from './oauth-world.ts';

// The fixtures (the gateway's accounts, the template, a member who may add accounts) are in
// oauth-world.ts. What a slow or failing gateway does to finish is in oauth-recovery.test.ts.

test('without GATEWAY_OAUTH_KEY the feature is off for everyone', async () => {
  const t = world({ oauth: false });
  const m = await t.member();
  const admin = await t.login('boss@example.com', 'pw-admin');
  assert.equal(admin.body.user.can_add_accounts, false);
  for (const cookie of [admin.cookie, m.cookie]) {
    assert.equal((await t.call('GET', '/api/me', { cookie })).body.user.can_add_accounts, false);
    const s = await t.start(cookie, { template_account_id: 10 });
    assert.equal(s.status, 503);
    assert.equal(s.body.error, '添加账号功能尚未开启，请联系管理员。');
    assert.equal((await t.finish(cookie, { flow_id: 'x', code: CODE })).status, 503);
  }
  // Choosing a template needs the gateway, so it is refused too; switching off still works.
  assert.equal((await t.call('PUT', `/api/admin/members/${m.id}`, { cookie: admin.cookie, body: { add_template_account_id: 13 } })).status, 503);
  const off = await t.call('PUT', `/api/admin/members/${m.id}`, { cookie: admin.cookie, body: { can_add_accounts: false, add_template_account_id: 10 } });
  assert.equal(off.status, 200);
  assert.equal(off.body.member.can_add_accounts, false);
  assert.ok(t.gw.calls.every((c) => c.headers.get('x-api-key') !== OAUTH_KEY && !c.path.includes('generate-auth-url')));
  assert.equal(t.rows('SELECT COUNT(*) AS n FROM oauth_flows')[0].n, 0);
});

test('who may start and finish: anonymous, admin, allowed member, member without permission, disabled member', async () => {
  const t = world();
  // Anonymous.
  assert.equal((await t.start(undefined, { template_account_id: 10 })).status, 401);
  assert.equal((await t.finish(undefined, { flow_id: 'x', code: CODE })).status, 401);

  // Admin: always, with a template of their choice.
  const adminLogin = await t.login('boss@example.com', 'pw-admin');
  assert.equal(adminLogin.body.user.can_add_accounts, true);
  assert.deepEqual((await t.call('GET', '/api/me', { cookie: adminLogin.cookie })).body, {
    user: { email: 'boss@example.com', role: 'admin', can_add_accounts: true },
  });
  const a = await t.start(adminLogin.cookie, { template_account_id: 10 });
  assert.equal(a.status, 200);
  assert.equal((await t.finish(adminLogin.cookie, { flow_id: a.body.flow_id, code: CODE })).status, 200);

  // Allowed member.
  t.gw.oauthCodes['code-2'] = tokens('uuid-2', 'second@claude.test', 2);
  const id = t.addMember('member@example.com');
  t.allow(id, 10);
  const memberLogin = await t.login('member@example.com', 'pw-member');
  assert.equal(memberLogin.body.user.can_add_accounts, true);
  const cookie = memberLogin.cookie;
  assert.equal((await t.call('GET', '/api/me', { cookie })).body.user.can_add_accounts, true);
  const s = await t.start(cookie);
  assert.equal(s.status, 200);
  assert.equal((await t.finish(cookie, { flow_id: s.body.flow_id, code: 'code-2' })).status, 200);

  // Member without the permission (never given, or permission without a template).
  const otherId = t.addMember('other@example.com');
  const other = (await t.login('other@example.com', 'pw-other')).cookie;
  for (const prepare of [() => {}, () => t.sql.prepare('UPDATE members SET can_add_accounts = 1 WHERE id = ?').run(otherId)]) {
    prepare();
    assert.equal((await t.call('GET', '/api/me', { cookie: other })).body.user.can_add_accounts, false);
    const refused = await t.start(other, { template_account_id: 10 });
    assert.equal(refused.status, 403);
    assert.equal(refused.body.error, '您没有添加账号的权限，请联系管理员。');
  }
  t.sql.prepare('UPDATE members SET can_add_accounts = 0 WHERE id = ?').run(otherId);
  assert.equal((await t.finish(other, { flow_id: s.body.flow_id, code: CODE })).status, 403);

  // Permission withdrawn between start and finish: refused, and the code is never sent anywhere.
  const pending = await t.start(cookie);
  const exchangesBefore = t.gwCalls('POST', GW_EXCHANGE).length;
  const admin = adminLogin.cookie;
  assert.equal((await t.call('PUT', `/api/admin/members/${id}`, { cookie: admin, body: { can_add_accounts: false } })).status, 200);
  assert.equal((await t.call('GET', '/api/me', { cookie })).body.user.can_add_accounts, false);
  assert.equal((await t.finish(cookie, { flow_id: pending.body.flow_id, code: CODE })).status, 403);
  assert.equal((await t.start(cookie)).status, 403);
  assert.equal(t.gwCalls('POST', GW_EXCHANGE).length, exchangesBefore);

  // Disabled member: the session itself is gone.
  t.allow(id, 10);
  assert.equal((await t.call('PUT', `/api/admin/members/${id}`, { cookie: admin, body: { enabled: false } })).status, 200);
  for (const r of [await t.start(cookie), await t.finish(cookie, { flow_id: pending.body.flow_id, code: CODE })]) {
    assert.equal(r.status, 401);
    assert.ok(r.res.headers.get('set-cookie')!.includes('Max-Age=0'));
  }
  assert.equal(t.gwCalls('POST', GW_EXCHANGE).length, exchangesBefore);
});

test('an allowed member adds an account: settings come from the template and the account is linked as theirs', async () => {
  const t = world();
  const m = await t.member('member@example.com', 'pw-member', 10, [13]);
  // Fill the 30 s cache first: the new account must show up regardless.
  const before = await t.call('GET', '/api/accounts', { cookie: m.cookie });
  assert.deepEqual(before.body.accounts.map((a: any) => [a.id, a.origin]), [[13, 'assigned']]);

  // A member cannot choose the template (that part of the body is ignored), but names the proxy.
  const s = await t.start(m.cookie, { template_account_id: 13, proxy: 'socks5://px-user:px-pw-SECRET@Proxy.Example.net:1080' });
  assert.equal(s.status, 200);
  assert.deepEqual(Object.keys(s.body).sort(), ['auth_url', 'expires_at', 'flow_id']);
  assert.equal(s.body.auth_url, 'https://claude.ai/oauth/authorize?code=true&client_id=test&state=state-1');
  // The gateway did not have that proxy and gave the new one the id 500. The template's own (7) plays no part.
  assert.deepEqual(t.gwCalls('POST', GW_LINK).map((c) => c.body), [{ proxy_id: 500 }]);
  const pending = t.flow(s.body.flow_id);
  assert.deepEqual(
    { uid: pending.uid, email: pending.email, member_id: pending.member_id, session: pending.gateway_session_id, template: pending.template_account_id, proxy: pending.proxy_id, state: pending.state },
    { uid: 2, email: 'member@example.com', member_id: m.id, session: 'gw-session-SECRET-1', template: 10, proxy: 500, state: 'pending' },
  );
  assert.equal(pending.expires_at, pending.created_at + FLOW_TTL);
  assert.equal(s.body.expires_at, pending.expires_at);

  const f = await t.finish(m.cookie, { flow_id: s.body.flow_id, code: `  ${CODE}\n` });
  assert.equal(f.status, 200);
  assert.deepEqual(f.body, { account: { id: 1000, name: 'Ne' + '*'.repeat(NEW_EMAIL.length - 2), email: 'Ne***@c***.test' } });

  // The three gateway steps, through the same proxy.
  assert.deepEqual(t.gwCalls('POST', GW_EXCHANGE).map((c) => c.body), [{ session_id: 'gw-session-SECRET-1', code: CODE, proxy_id: 500 }]);
  const creates = t.gwCalls('POST', GW_ACCOUNTS);
  assert.equal(creates.length, 1);
  assert.match(creates[0].headers.get('idempotency-key')!, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.deepEqual(creates[0].body, {
    name: NEW_EMAIL,
    notes: notes('member@example.com', s.body.flow_id),
    platform: 'anthropic',
    type: 'oauth',
    credentials: { ...SETTINGS_IN_CREDENTIALS, ...tokens('uuid-new', NEW_EMAIL) },
    extra: { ...SETTINGS_IN_EXTRA, org_uuid: 'org-new', account_uuid: 'uuid-new', email_address: NEW_EMAIL },
    group_ids: [2, 5],
    concurrency: 4, // the member's own number (the default), not the template's 3
    priority: 20,
    rate_multiplier: 1.5,
    load_factor: 4,
    proxy_id: 500,
  });
  assert.ok(t.gw.calls.every((c) => (c.body as { proxy_id?: number } | undefined)?.proxy_id !== 7), 'the proxy of the template is never sent');

  // Each key is used for its own calls only.
  for (const c of t.gw.calls.filter((c) => c.path.startsWith('/api/v1/admin/'))) {
    const oauthCall = c.method === 'POST' ? c.path !== '/api/v1/admin/accounts/usage/batch' : /accounts\/\d+$|platform=anthropic|proxies\/all$/.test(c.path);
    assert.equal(c.headers.get('x-api-key'), oauthCall ? OAUTH_KEY : READ_KEY, `${c.method} ${c.path}`);
  }
  assert.deepEqual(t.gwCalls('GET', GW_DUP_LIST).length, 1);
  assert.equal(t.gwCalls('GET', '/api/v1/admin/accounts/10').length, 2, 'template read at start and again at finish');

  // D1: the link, the flow, the audit trail.
  assert.deepEqual(t.rows('SELECT member_id, account_id, source FROM member_accounts ORDER BY account_id'), [
    { member_id: m.id, account_id: 13, source: 'assigned' },
    { member_id: m.id, account_id: 1000, source: 'authorized' },
  ]);
  const done = t.flow(s.body.flow_id);
  assert.deepEqual([done.state, done.account_id], ['done', 1000]);
  assert.deepEqual(t.audits('oauth.start'), [
    { actor: 'member@example.com', flow_id: s.body.flow_id, member_id: m.id, template_account_id: 10, proxy: 'socks5://proxy.example.net:1080', proxy_id: 500 },
  ]);
  assert.deepEqual(t.audits('oauth.finish'), [{ actor: 'member@example.com', flow_id: s.body.flow_id, member_id: m.id, account_id: 1000 }]);
  assert.deepEqual(t.audits('oauth.failed'), []);

  // Visible at once in the member's own list, marked as theirs; never with anything secret.
  const after = await t.call('GET', '/api/accounts', { cookie: m.cookie });
  assert.deepEqual(after.body.accounts.map((a: any) => [a.id, a.origin]), [[13, 'assigned'], [1000, 'authorized']]);
  assert.equal(after.body.accounts[1].name, 'Ne' + '*'.repeat(NEW_EMAIL.length - 2));
  assert.ok(!JSON.stringify(after.body).includes('SECRET'));

  const admin = await t.admin();
  const members = await t.call('GET', '/api/admin/members', { cookie: admin });
  assert.deepEqual(
    members.body.members.map((x: any) => [x.account_ids, x.authorized_account_ids, x.can_add_accounts, x.add_template_account_id]),
    [[[13, 1000], [1000], true, 10]],
  );
  const all = await t.call('GET', '/api/accounts', { cookie: admin });
  assert.ok(all.body.accounts.length === 5 && all.body.accounts.every((a: any) => a.origin === 'assigned'), 'admin rows are always "assigned"');
});

test('an admin adds an account with a template of their choice; nothing is linked', async () => {
  const t = world();
  const admin = await t.admin();
  assert.equal((await t.start(admin, {})).status, 400);
  assert.equal((await t.start(admin, {})).body.error, '请先选择参照账号');
  assert.equal((await t.start(admin, { template_account_id: null })).status, 400);
  for (const bad of ['10', 0, -1, 1.5, [10]]) assert.equal((await t.start(admin, { template_account_id: bad })).status, 400, JSON.stringify(bad));
  assert.equal(t.gw.calls.filter((c) => c.headers.get('x-api-key') === OAUTH_KEY).length, 0);

  // Template 13 has no proxy and no settings: nothing is invented for the new account.
  const s = await t.start(admin, { template_account_id: 13 });
  assert.equal(s.status, 200);
  assert.deepEqual(t.gwCalls('POST', GW_LINK).map((c) => c.body), [{}]);
  const f = await t.finish(admin, { flow_id: s.body.flow_id, code: CODE, name: '  团队共享 3 号  ' });
  assert.equal(f.status, 200);
  assert.deepEqual(f.body, { account: { id: 1000, name: '团队******', email: 'Ne***@c***.test' } });
  assert.deepEqual(t.gwCalls('POST', GW_EXCHANGE)[0].body, { session_id: 'gw-session-SECRET-1', code: CODE });
  assert.deepEqual(t.gwCalls('POST', GW_ACCOUNTS)[0].body, {
    name: '团队共享 3 号',
    notes: notes('boss@example.com', s.body.flow_id),
    platform: 'anthropic',
    type: 'oauth',
    credentials: tokens('uuid-new', NEW_EMAIL),
    extra: { org_uuid: 'org-new', account_uuid: 'uuid-new', email_address: NEW_EMAIL },
    group_ids: [9],
    concurrency: 4, // the default when the admin names none; the template's is 5
  });
  assert.equal(t.rows('SELECT COUNT(*) AS n FROM member_accounts')[0].n, 0);
  assert.deepEqual([t.flow(s.body.flow_id).member_id, t.flow(s.body.flow_id).state, t.flow(s.body.flow_id).account_id], [null, 'done', 1000]);
  assert.deepEqual(t.audits('oauth.finish'), [{ actor: 'boss@example.com', flow_id: s.body.flow_id, member_id: null, account_id: 1000 }]);
});

test('finish input: code and name limits, default names; a rejected request does not use up the flow', async () => {
  const t = world();
  const m = await t.member();
  const s = await t.start(m.cookie);
  const flow_id = s.body.flow_id;
  for (const [body, message] of [
    [{ code: CODE }, '请求格式无效'],
    [{ flow_id: 7, code: CODE }, '请求格式无效'],
    [{ flow_id }, '请输入有效的授权码'],
    [{ flow_id, code: '   ' }, '请输入有效的授权码'],
    [{ flow_id, code: 12345 }, '请输入有效的授权码'],
    [{ flow_id, code: 'x'.repeat(2049) }, '请输入有效的授权码'],
    [{ flow_id, code: CODE, name: 'n'.repeat(65) }, '账号名称不能超过 64 个字符'],
    [{ flow_id, code: CODE, name: 5 }, '请求格式无效'],
  ] as const) {
    const r = await t.finish(m.cookie, body);
    assert.equal(r.status, 400, JSON.stringify(body).slice(0, 60));
    assert.equal(r.body.error, message);
  }
  assert.equal(t.flow(flow_id).state, 'pending');
  assert.equal(t.gwCalls('POST', GW_EXCHANGE).length, 0);

  // A code of exactly 2048 characters and a name of exactly 64 pass; padding is trimmed first.
  const longCode = 'c'.repeat(2048);
  t.gw.oauthCodes[longCode] = tokens(null, null, 2); // a token answer without any identity
  const named = await t.finish(m.cookie, { flow_id, code: ` ${longCode} `, name: ` ${'n'.repeat(64)} ` });
  assert.equal(named.status, 200);
  assert.equal(t.gwCalls('POST', GW_ACCOUNTS)[0].body && (t.gwCalls('POST', GW_ACCOUNTS)[0].body as any).name, 'n'.repeat(64));
  assert.equal(named.body.account.email, null);

  // No name given and no email in the token answer: "claude-" plus the start of the flow id.
  t.gw.oauthCodes['code-3'] = tokens(null, null, 3);
  const s2 = await t.start(m.cookie);
  const fallback = await t.finish(m.cookie, { flow_id: s2.body.flow_id, code: 'code-3', name: '   ' });
  assert.equal(fallback.status, 200);
  const sent = t.gwCalls('POST', GW_ACCOUNTS)[1].body as any;
  assert.equal(sent.name, `claude-${s2.body.flow_id.slice(0, 8)}`);
  assert.match(sent.name, /^claude-[0-9a-f]{8}$/);
  assert.deepEqual(sent.extra, { ...SETTINGS_IN_EXTRA, org_uuid: 'org-new' });
});

test('a flow can only be finished by the session user who started it', async () => {
  const t = world();
  const a = await t.member('member@example.com', 'pw-member');
  const b = await t.member('other@example.com', 'pw-other');
  const admin = await t.admin();
  t.gw.users.push({ id: 4, email: 'boss2@example.com', password: 'pw-admin2', role: 'admin' });
  const admin2 = (await t.login('boss2@example.com', 'pw-admin2')).cookie;
  const mine = await t.start(a.cookie);
  const adminFlow = await t.start(admin, { template_account_id: 10 });

  const attempts = [
    await t.finish(b.cookie, { flow_id: mine.body.flow_id, code: CODE }),
    await t.finish(admin, { flow_id: mine.body.flow_id, code: CODE }),
    await t.finish(a.cookie, { flow_id: adminFlow.body.flow_id, code: CODE }),
    await t.finish(admin2, { flow_id: adminFlow.body.flow_id, code: CODE }), // not even another admin
    await t.finish(a.cookie, { flow_id: crypto.randomUUID(), code: CODE }),
  ];
  for (const r of attempts) {
    assert.equal(r.status, 400);
    assert.equal(r.body.error, MSG_REGENERATE);
  }
  assert.equal(t.gwCalls('POST', GW_EXCHANGE).length, 0, 'the code went nowhere');
  assert.deepEqual([t.flow(mine.body.flow_id).state, t.flow(adminFlow.body.flow_id).state], ['pending', 'pending']);

  // Same gateway user, but the member row was deleted and created again: the old flow is not theirs any more.
  await t.call('DELETE', `/api/admin/members/${b.id}`, { cookie: admin });
  const bFlowOwner = await t.member('other@example.com', 'pw-other');
  const stale = t.sql.prepare("UPDATE oauth_flows SET uid = 3, member_id = ? WHERE id = ?");
  stale.run(b.id, adminFlow.body.flow_id); // as if b had started it before being deleted
  assert.equal((await t.finish(bFlowOwner.cookie, { flow_id: adminFlow.body.flow_id, code: CODE })).status, 400);

  const ok = await t.finish(a.cookie, { flow_id: mine.body.flow_id, code: CODE });
  assert.equal(ok.status, 200);
  assert.deepEqual(t.rows('SELECT member_id, source FROM member_accounts'), [{ member_id: a.id, source: 'authorized' }]);
});

test('a double submit runs once', async () => {
  const t = world();
  const m = await t.member();
  const s = await t.start(m.cookie);
  t.gw.delayMs = 15;
  const results = await Promise.all(Array.from({ length: 4 }, () => t.finish(m.cookie, { flow_id: s.body.flow_id, code: CODE })));
  assert.deepEqual(results.map((r) => r.status).sort(), [200, 409, 409, 409]);
  // The ones that came second are told the first is still at work. Nothing ended for them.
  for (const r of results.filter((r) => r.status === 409)) assert.deepEqual(r.body, { error: MSG_STILL_RUNNING });
  assert.equal(t.gwCalls('POST', GW_EXCHANGE).length, 1);
  assert.equal(t.gwCalls('POST', GW_ACCOUNTS).length, 1);
  assert.equal(t.gw.accounts.length, 5);
  assert.equal(t.rows("SELECT COUNT(*) AS n FROM member_accounts WHERE source = 'authorized'")[0].n, 1);
  // A later repeat is a success too: same account, and nothing is done a second time.
  t.gw.delayMs = 0;
  const calls = t.gw.calls.length;
  const again = await t.finish(m.cookie, { flow_id: s.body.flow_id, code: CODE });
  assert.equal(again.status, 200);
  assert.equal(again.body.account.id, results.find((r) => r.status === 200)!.body.account.id);
  assert.equal(t.gw.calls.length, calls);
  assert.equal(t.audits('oauth.finish').length, 1);
});

test('once a slot is reserved or a flow is claimed, the rest of the work is handed to waitUntil', async () => {
  const t = world();
  const m = await t.member();
  // A start: from the reservation on (so the slot is given back even when the client goes away).
  const s = await t.start(m.cookie);
  assert.equal(t.waited.length, 1);
  // Nothing to protect in a finish before the claim: refused input, unknown flow.
  assert.equal((await t.finish(m.cookie, { flow_id: s.body.flow_id, code: '' })).status, 400);
  assert.equal((await t.finish(m.cookie, { flow_id: 'unknown', code: CODE })).status, 400);
  assert.equal(t.waited.length, 1);
  // One promise per claimed flow, whether it ends well or not; it never rejects.
  assert.equal((await t.finish(m.cookie, { flow_id: s.body.flow_id, code: 'wrong' })).status, 400);
  const s2 = await t.start(m.cookie);
  assert.equal((await t.finish(m.cookie, { flow_id: s2.body.flow_id, code: CODE })).status, 200);
  assert.equal(t.waited.length, 4);
  // A start that fails hands its work over as well, and that work gives the slot back.
  t.allow(m.id, 99);
  assert.equal((await t.start(m.cookie)).status, 409);
  assert.equal(t.waited.length, 5);
  assert.deepEqual(await Promise.all(t.waited), [undefined, undefined, undefined, undefined, undefined]);
  assert.equal(t.rows("SELECT COUNT(*) AS n FROM oauth_flows WHERE gateway_session_id = ''")[0].n, 0);
});

test('a link is good for 25 minutes', async () => {
  let now = Date.parse('2026-12-01T00:00:00Z');
  const t = world({ now: () => now });
  const m = await t.member();
  const s = await t.start(m.cookie);
  assert.equal(s.body.expires_at, now + FLOW_TTL);
  now += FLOW_TTL;
  const late = await t.finish(m.cookie, { flow_id: s.body.flow_id, code: CODE });
  assert.equal(late.status, 400);
  assert.equal(late.body.error, MSG_REGENERATE);
  assert.equal(t.gwCalls('POST', GW_EXCHANGE).length, 0);

  const s2 = await t.start(m.cookie);
  now += FLOW_TTL - 1;
  assert.equal((await t.finish(m.cookie, { flow_id: s2.body.flow_id, code: CODE })).status, 200);
});

test('at most 10 links per user per rolling hour; only issued links count', async () => {
  const t0 = Date.parse('2026-12-01T00:00:00Z');
  let now = t0;
  const t = world({ now: () => now });
  const m = await t.member('member@example.com', 'pw-member', 99); // template 99 does not exist yet
  for (let i = 0; i < 12; i++) assert.equal((await t.start(m.cookie)).status, 409);
  t.allow(m.id, 10);
  for (let i = 0; i < 10; i++) {
    assert.equal((await t.start(m.cookie)).status, 200, `start ${i + 1}`);
    now += 60_000;
  }
  const gatewayCalls = t.gw.calls.length;
  const blocked = await t.start(m.cookie);
  assert.equal(blocked.status, 429);
  assert.equal(blocked.body.error, '生成授权链接的次数过多，请 1 小时后再试。');
  assert.equal(t.gw.calls.length, gatewayCalls, 'a blocked start does not reach the gateway');
  assert.equal(t.rows('SELECT COUNT(*) AS n FROM oauth_flows')[0].n, 10, 'and leaves no row behind');
  assert.equal(t.audits('oauth.start').length, 10);

  // Per user: the admin is not affected.
  assert.equal((await t.start(await t.admin(), { template_account_id: 10 })).status, 200);

  // Rolling: the first link was issued at t0, so one slot frees an hour later.
  now = t0 + HOUR - 1;
  assert.equal((await t.start(m.cookie)).status, 429);
  now = t0 + HOUR;
  assert.equal((await t.start(m.cookie)).status, 200);
  assert.equal((await t.start(m.cookie)).status, 429);
});

test('parallel starts cannot exceed the hourly limit', async () => {
  const t = world();
  const m = await t.member();
  t.gw.delayMs = 10;
  const results = await Promise.all(Array.from({ length: 16 }, () => t.start(m.cookie)));
  assert.equal(results.filter((r) => r.status === 200).length, 10);
  assert.equal(results.filter((r) => r.status === 429).length, 6);
  assert.equal(t.gwCalls('POST', GW_LINK).length, 10);
  assert.deepEqual(t.rows('SELECT state, COUNT(*) AS n FROM oauth_flows GROUP BY state'), [{ state: 'pending', n: 10 }]);
  assert.equal(new Set(results.filter((r) => r.status === 200).map((r) => r.body.flow_id)).size, 10);
});

test('a member can add at most 50 accounts', async () => {
  const t = world();
  const m = await t.member();
  const pending = await t.start(m.cookie);
  const insert = t.sql.prepare("INSERT INTO member_accounts (member_id, account_id, created_at, source) VALUES (?, ?, 0, 'authorized')");
  for (let i = 0; i < 49; i++) insert.run(m.id, 5000 + i);
  assert.equal((await t.start(m.cookie)).status, 200, '49 so far');
  insert.run(m.id, 5049);
  const full = await t.start(m.cookie);
  assert.equal(full.status, 409);
  assert.equal(full.body.error, '每个成员最多添加 50 个账号，如需更多请联系管理员。');
  // A link made before the limit was reached cannot be used to go over it.
  assert.equal((await t.finish(m.cookie, { flow_id: pending.body.flow_id, code: CODE })).status, 409);
  assert.equal(t.gwCalls('POST', GW_EXCHANGE).length, 0);
  // Assigned accounts do not count.
  t.sql.prepare("UPDATE member_accounts SET source = 'assigned' WHERE account_id = 5049").run();
  assert.equal((await t.finish(m.cookie, { flow_id: pending.body.flow_id, code: CODE })).status, 200);
});

test('a Claude account that is already on the gateway is refused', async () => {
  const cases: { name: string; existing: Record<string, unknown>; uuid?: string | null; duplicate: boolean }[] = [
    { name: 'same account_uuid in extra', existing: { extra: { account_uuid: 'UUID-new', email_address: 'old-address@claude.test' } }, duplicate: true },
    { name: 'same account_uuid in credentials', existing: { credentials: { account_uuid: 'uuid-new' }, extra: {} }, duplicate: true },
    { name: 'no uuid on the existing account, same email in another case', existing: { extra: { email_address: 'NEW.person@Claude.Test' } }, duplicate: true },
    { name: 'no uuid in the token answer, same email in credentials', existing: { credentials: { email_address: NEW_EMAIL }, extra: { account_uuid: 'uuid-x' } }, uuid: null, duplicate: true },
    { name: 'different uuid, same email', existing: { extra: { account_uuid: 'uuid-other', email_address: NEW_EMAIL } }, duplicate: false },
    { name: 'same email on another platform', existing: { platform: 'openai', extra: { email_address: NEW_EMAIL } }, duplicate: false },
    { name: 'nothing to compare', existing: { extra: {} }, duplicate: false },
  ];
  for (const c of cases) {
    const t = world();
    t.gw.accounts.push(account(20, { name: 'existing', ...c.existing }));
    if (c.uuid === null) t.gw.oauthCodes[CODE] = tokens(null, NEW_EMAIL);
    const m = await t.member();
    const s = await t.start(m.cookie);
    const f = await t.finish(m.cookie, { flow_id: s.body.flow_id, code: CODE });
    assert.deepEqual(t.gwCalls('GET', GW_DUP_LIST).map((x) => x.headers.get('x-api-key')), [OAUTH_KEY], c.name);
    if (!c.duplicate) {
      assert.equal(f.status, 200, c.name);
      continue;
    }
    assert.equal(f.status, 409, c.name);
    assert.deepEqual(f.body, { error: MSG_DUPLICATE, flow_ended: true });
    assert.equal(t.gwCalls('POST', GW_ACCOUNTS).length, 0, c.name);
    assert.equal(t.flow(s.body.flow_id).state, 'failed');
    assert.equal(t.rows('SELECT COUNT(*) AS n FROM member_accounts')[0].n, 0);
    assert.deepEqual(t.audits('oauth.failed'), [{ actor: 'member@example.com', flow_id: s.body.flow_id, member_id: m.id, reason: 'duplicate_account' }]);
  }

  // More than one page of Anthropic accounts: all of them are compared.
  const big = world();
  for (let i = 0; i < 230; i++) big.gw.accounts.push(account(100 + i, { extra: i === 229 ? { account_uuid: 'uuid-new' } : {} }));
  const bm = await big.member();
  const bs = await big.start(bm.cookie);
  assert.equal((await big.finish(bm.cookie, { flow_id: bs.body.flow_id, code: CODE })).status, 409);
  assert.equal(big.gw.calls.filter((c) => c.path.includes('platform=anthropic')).length, 3);
});

test('exchange failures end the flow: refused code 400, unreachable gateway 502', async () => {
  const t = world({ oauthTimeoutMs: 60 });
  const m = await t.member();

  const s1 = await t.start(m.cookie);
  const bad = await t.finish(m.cookie, { flow_id: s1.body.flow_id, code: 'wrong-code-SECRET' });
  assert.equal(bad.status, 400);
  assert.deepEqual(bad.body, { error: MSG_BAD_CODE, flow_ended: true });
  assert.equal(t.flow(s1.body.flow_id).state, 'failed');
  const again = await t.finish(m.cookie, { flow_id: s1.body.flow_id, code: CODE });
  assert.equal(again.status, 400);
  assert.deepEqual(again.body, { error: MSG_REGENERATE, flow_ended: true });
  assert.equal(t.gwCalls('POST', GW_EXCHANGE).length, 1);

  const s2 = await t.start(m.cookie);
  t.gw.failPath = GW_EXCHANGE;
  const down = await t.finish(m.cookie, { flow_id: s2.body.flow_id, code: CODE });
  assert.equal(down.status, 502);
  assert.deepEqual(down.body, { error: '暂时无法连接网关，请重新生成授权链接后再试。', flow_ended: true });
  assert.equal(t.flow(s2.body.flow_id).state, 'failed');
  t.gw.failPath = null;

  const s3 = await t.start(m.cookie);
  t.gw.hangPath = GW_EXCHANGE;
  const timedOut = await t.finish(m.cookie, { flow_id: s3.body.flow_id, code: CODE });
  assert.equal(timedOut.status, 502);
  assert.equal(t.flow(s3.body.flow_id).state, 'failed');
  t.gw.hangPath = null;

  // A "success" without tokens is not a success.
  t.gw.oauthCodes['empty'] = { token_type: 'Bearer' };
  const s4 = await t.start(m.cookie);
  assert.equal((await t.finish(m.cookie, { flow_id: s4.body.flow_id, code: 'empty' })).status, 400);

  assert.deepEqual(
    t.audits('oauth.failed').map(({ actor, ...d }) => d),
    [
      { flow_id: s1.body.flow_id, member_id: m.id, reason: 'exchange_rejected', gateway_status: 400, gateway_reason: 'OAUTH_EXCHANGE_FAILED' },
      { flow_id: s2.body.flow_id, member_id: m.id, reason: 'exchange_unreachable' },
      { flow_id: s3.body.flow_id, member_id: m.id, reason: 'exchange_unreachable' },
      { flow_id: s4.body.flow_id, member_id: m.id, reason: 'exchange_rejected', gateway_status: 200 },
    ],
  );
  assert.equal(t.gwCalls('POST', GW_ACCOUNTS).length, 0);
  assert.equal(t.rows('SELECT COUNT(*) AS n FROM member_accounts')[0].n, 0);
});

test('the template must exist and be an Anthropic OAuth account, at start and again at finish', async () => {
  const t = world();
  const admin = await t.admin();
  const m = await t.member('member@example.com', 'pw-member', 99);
  for (const templateId of [99, 11, 12]) {
    t.allow(m.id, templateId);
    const asMember = await t.start(m.cookie);
    assert.equal(asMember.status, 409, `member, template ${templateId}`);
    assert.equal(asMember.body.error, '参照账号已不可用，请联系管理员重新设置。');
    const asAdmin = await t.start(admin, { template_account_id: templateId });
    assert.equal(asAdmin.status, 409, `admin, template ${templateId}`);
    assert.equal(asAdmin.body.error, '参照账号已不可用，请换一个参照账号。');
  }
  assert.equal(t.gwCalls('POST', GW_LINK).length, 0);
  assert.equal(t.rows('SELECT COUNT(*) AS n FROM oauth_flows')[0].n, 0);
  assert.deepEqual(t.audits('oauth.start'), []);

  // The gateway being unreachable is not the template's fault.
  t.allow(m.id, 10);
  t.gw.failPath = '/api/v1/admin/accounts/10';
  const down = await t.start(m.cookie);
  assert.equal(down.status, 502);
  assert.equal(down.body.error, '暂时无法生成授权链接，请稍后重试。');
  t.gw.failPath = GW_LINK;
  assert.equal((await t.start(m.cookie)).status, 502);
  t.gw.failPath = null;
  // A link that is not https is not handed to the browser.
  t.gw.authUrl = () => 'javascript:alert(1)';
  assert.equal((await t.start(m.cookie)).status, 502);
  t.gw.authUrl = (n) => `https://claude.ai/oauth/authorize?state=${n}`;
  assert.equal(t.rows('SELECT COUNT(*) AS n FROM oauth_flows')[0].n, 0);

  // Template removed, or turned into something else, between start and finish.
  const changes: ((gw: FakeGateway) => void)[] = [(gw) => gw.accounts.shift(), (gw) => (gw.accounts[0].type = 'setup-token'), (gw) => (gw.accounts[0].platform = 'openai')];
  for (const change of changes) {
    const w = world();
    const member = await w.member();
    const s = await w.start(member.cookie);
    assert.equal(s.status, 200);
    change(w.gw);
    const f = await w.finish(member.cookie, { flow_id: s.body.flow_id, code: CODE });
    assert.equal(f.status, 409);
    assert.equal(f.body.error, '参照账号已不可用，请联系管理员重新设置。');
    assert.equal(w.flow(s.body.flow_id).state, 'failed');
    assert.deepEqual(w.audits('oauth.failed'), [
      { actor: 'member@example.com', flow_id: s.body.flow_id, member_id: member.id, reason: 'template_unusable', template_account_id: 10 },
    ]);
    assert.equal(w.gwCalls('POST', GW_ACCOUNTS).length, 0);
    assert.equal(w.rows('SELECT COUNT(*) AS n FROM member_accounts')[0].n, 0);
  }
});

test('create is retried once with the same Idempotency-Key after a network error or a 5xx', async () => {
  const run = async (script: (number | 'network' | 'lost')[]) => {
    const t = world();
    const m = await t.member();
    const s = await t.start(m.cookie);
    t.gw.createScript = [...script];
    const f = await t.finish(m.cookie, { flow_id: s.body.flow_id, code: CODE });
    const creates = t.gwCalls('POST', GW_ACCOUNTS);
    return { t, m, s, f, creates, keys: creates.map((c) => c.headers.get('idempotency-key')) };
  };

  for (const script of [[500], [503], ['network'], ['lost']] as const) {
    const r = await run([...script]);
    assert.equal(r.f.status, 200, String(script));
    assert.equal(r.creates.length, 2, String(script));
    assert.equal(r.keys[0], r.keys[1]);
    assert.ok(r.keys[0]);
    assert.deepEqual(r.creates[0].body, r.creates[1].body);
    assert.equal(r.t.gw.accounts.filter((a) => (a.id as number) >= 1000).length, 1, 'exactly one account on the gateway');
    assert.equal(r.f.body.account.id, 1000);
    assert.deepEqual(r.t.rows("SELECT account_id FROM member_accounts WHERE source = 'authorized'"), [{ account_id: 1000 }]);
  }

  // Two failures: given up, nothing linked.
  for (const [script, reason, detail] of [
    [['network', 'network'], 'create_unreachable', {}],
    [[500, 502], 'create_rejected', { gateway_status: 502, gateway_reason: 'SCRIPTED_FAILURE' }],
    [['network', 500], 'create_rejected', { gateway_status: 500, gateway_reason: 'SCRIPTED_FAILURE' }],
  ] as const) {
    const r = await run([...script]);
    assert.equal(r.f.status, 502, String(script));
    assert.deepEqual(r.f.body, { error: MSG_CREATE_FAILED, flow_ended: true });
    assert.equal(r.creates.length, 2);
    assert.equal(r.keys[0], r.keys[1]);
    assert.equal(r.t.flow(r.s.body.flow_id).state, 'failed');
    assert.equal(r.t.rows('SELECT COUNT(*) AS n FROM member_accounts')[0].n, 0);
    assert.deepEqual(r.t.audits('oauth.failed'), [{ actor: 'member@example.com', flow_id: r.s.body.flow_id, member_id: r.m.id, reason, ...detail }]);
  }

  // A 4xx is an answer, not an accident: no retry.
  const refused = await run([422]);
  assert.equal(refused.f.status, 502);
  assert.equal(refused.creates.length, 1);
  assert.equal(refused.t.flow(refused.s.body.flow_id).state, 'failed');

  // Each flow gets its own key.
  const two = world();
  const m = await two.member();
  two.gw.oauthCodes['code-2'] = tokens('uuid-2', 'two@claude.test', 2);
  for (const code of [CODE, 'code-2']) {
    const s = await two.start(m.cookie);
    assert.equal((await two.finish(m.cookie, { flow_id: s.body.flow_id, code })).status, 200);
  }
  const keys = two.gwCalls('POST', GW_ACCOUNTS).map((c) => c.headers.get('idempotency-key'));
  assert.equal(new Set(keys).size, 2);
});

test('replacing a member\'s account set keeps the source of the rows that stay', async () => {
  const t = world();
  const admin = await t.admin();
  const m = await t.member('member@example.com', 'pw-member', 10, [11, 13]);
  const s = await t.start(m.cookie);
  assert.equal((await t.finish(m.cookie, { flow_id: s.body.flow_id, code: CODE })).status, 200);
  t.sql.prepare('UPDATE member_accounts SET created_at = 111 WHERE member_id = ?').run(m.id);
  const links = () => t.rows('SELECT account_id, source, created_at = 111 AS kept FROM member_accounts WHERE member_id = ? ORDER BY account_id', m.id);
  const put = (account_ids: number[]) => t.call('PUT', `/api/admin/members/${m.id}/accounts`, { cookie: admin, body: { account_ids } });

  const r1 = await put([1000, 12, 13]);
  assert.equal(r1.status, 200);
  assert.deepEqual(r1.body.member.account_ids, [12, 13, 1000]);
  assert.deepEqual(r1.body.member.authorized_account_ids, [1000]);
  assert.deepEqual(links(), [
    { account_id: 12, source: 'assigned', kept: 0 },
    { account_id: 13, source: 'assigned', kept: 1 },
    { account_id: 1000, source: 'authorized', kept: 1 },
  ]);
  const mine = await t.call('GET', '/api/accounts', { cookie: m.cookie });
  assert.deepEqual(mine.body.accounts.map((a: any) => [a.id, a.origin]), [[12, 'assigned'], [13, 'assigned'], [1000, 'authorized']]);

  // Taken out of the set, the link is gone; put back by the admin, it is an assignment.
  assert.deepEqual((await put([13])).body.member.authorized_account_ids, []);
  assert.deepEqual(links(), [{ account_id: 13, source: 'assigned', kept: 1 }]);
  assert.deepEqual((await put([13, 1000])).body.member.authorized_account_ids, []);
  assert.deepEqual(links().map((l) => [l.account_id, l.source]), [[13, 'assigned'], [1000, 'assigned']]);
  assert.deepEqual((await put([])).body.member.account_ids, []);
  assert.deepEqual(links(), []);

  // Other members are untouched, and a large set still fits D1's parameter limit.
  const other = t.addMember('other@example.com', [13]);
  const many = Array.from({ length: 1000 }, (_, i) => i + 1);
  assert.equal((await put(many)).body.member.account_ids.length, 1000);
  assert.equal((await put(many.slice(500))).body.member.account_ids.length, 500);
  assert.deepEqual(t.rows('SELECT account_id FROM member_accounts WHERE member_id = ?', other), [{ account_id: 13 }]);
});

test('member settings: the permission needs a template, and a new template is checked against the gateway', async () => {
  const t = world();
  const admin = await t.admin();
  const id = t.addMember('member@example.com');
  const put = (body: unknown) => t.call('PUT', `/api/admin/members/${id}`, { cookie: admin, body });
  const reads = () => t.gw.calls.filter((c) => /\/accounts\/\d+$/.test(c.path)).length;

  const noTemplate = await put({ can_add_accounts: true });
  assert.equal(noTemplate.status, 400);
  assert.equal(noTemplate.body.error, '请先选择参照账号');
  assert.equal((await put({ can_add_accounts: true, add_template_account_id: null })).status, 400);
  for (const bad of [{ can_add_accounts: 'yes' }, { can_add_accounts: 1 }, { add_template_account_id: '10' }, { add_template_account_id: 0 }, { add_template_account_id: 1.5 }]) {
    assert.equal((await put(bad)).status, 400, JSON.stringify(bad));
  }
  assert.equal(reads(), 0);

  // Unsuitable templates: missing, another platform, not OAuth.
  for (const templateId of [99, 11, 12]) {
    const r = await put({ can_add_accounts: true, add_template_account_id: templateId });
    assert.equal(r.status, 400, `template ${templateId}`);
    assert.equal(r.body.error, '该账号不能作为参照账号，请选择一个 Anthropic OAuth 账号。');
  }
  assert.deepEqual(t.rows('SELECT can_add_accounts, add_template_account_id FROM members'), [{ can_add_accounts: 0, add_template_account_id: null }]);

  // Both in one request.
  const on = await put({ can_add_accounts: true, add_template_account_id: 10 });
  assert.equal(on.status, 200);
  assert.deepEqual(
    [on.body.member.can_add_accounts, on.body.member.add_template_account_id, on.body.member.authorized_account_ids],
    [true, 10, []],
  );
  assert.ok(t.gw.calls.filter((c) => /\/accounts\/\d+$/.test(c.path)).every((c) => c.headers.get('x-api-key') === OAUTH_KEY));

  // The other fields keep working and leave these alone; an unchanged template is not read again.
  const n = reads();
  assert.equal((await put({ note: 'hello' })).body.member.can_add_accounts, true);
  assert.equal((await put({ can_add_accounts: true, add_template_account_id: 10 })).status, 200);
  assert.equal(reads(), n);

  // Clearing the template while the permission is on is refused; together with switching off it is fine.
  assert.equal((await put({ add_template_account_id: null })).status, 400);
  const off = await put({ can_add_accounts: false, add_template_account_id: null });
  assert.deepEqual([off.body.member.can_add_accounts, off.body.member.add_template_account_id], [false, null]);

  // Template first, permission later ("already stored").
  assert.equal((await put({ add_template_account_id: 13 })).body.member.can_add_accounts, false);
  assert.equal((await put({ can_add_accounts: true })).body.member.add_template_account_id, 13);

  // Switching off works even while the gateway is unreachable.
  t.gw.down = true;
  assert.equal((await put({ can_add_accounts: false, add_template_account_id: 13 })).body.member.can_add_accounts, false);
  assert.equal((await put({ add_template_account_id: 10 })).status, 502);
  t.gw.down = false;

  const details = t.audits('member.update');
  assert.deepEqual(details[0], { actor: 'boss@example.com', id, can_add_accounts: true, add_template_account_id: 10 });
  assert.deepEqual(details.at(-1), { actor: 'boss@example.com', id, can_add_accounts: false, add_template_account_id: 13 });
});

test('flow rows older than 7 days are deleted when a new one is inserted', async () => {
  let now = Date.parse('2026-12-01T00:00:00Z');
  const t = world({ now: () => now });
  const admin = await t.admin();
  const old = await t.start(admin, { template_account_id: 10 });
  now += 7 * 24 * HOUR - 1000;
  const mid = await t.start(await t.admin(), { template_account_id: 10 });
  assert.equal(t.rows('SELECT COUNT(*) AS n FROM oauth_flows')[0].n, 2);
  now += 2000;
  const fresh = await t.start(await t.admin(), { template_account_id: 10 });
  assert.deepEqual(t.rows('SELECT id FROM oauth_flows ORDER BY created_at').map((r) => r.id), [mid.body.flow_id, fresh.body.flow_id]);
  assert.equal(t.flow(old.body.flow_id), undefined);
});

test('tokens, the code and the gateway session id never reach the browser, the audit log or the Worker log', async () => {
  const logged: string[] = [];
  const original = { error: console.error, warn: console.warn, log: console.log };
  const capture = (...args: unknown[]) => void logged.push(args.map((a) => (a instanceof Error ? `${a.stack}` : typeof a === 'string' ? a : JSON.stringify(a))).join(' '));
  console.error = console.warn = console.log = capture;
  const seen: string[] = [];
  try {
    const t = world({ oauthTimeoutMs: 60 });
    const call: typeof t.call = async (method, path, init) => {
      const r = await t.call(method, path, init);
      seen.push(JSON.stringify(r.body), JSON.stringify([...r.res.headers]));
      return r;
    };
    const post = (path: string, cookie: string, body: unknown) => call('POST', path, { cookie, body });
    const m = await t.member('member@example.com', 'pw-member', 10, [13]);
    const admin = await t.admin();
    // Every account gets a proxy with a password. The gateway also has proxies of others, whose
    // passwords the Worker reads when it looks for an identical one.
    const PROXY = 'socks5://scan-user:proxy-pw-SECRET@proxy.example.net:1080';
    t.gw.proxies = [{ id: 41, name: 'someone else', protocol: 'http', host: 'elsewhere.example.net', port: 3128, username: 'other-user', password: 'other-proxy-pw-SECRET', status: 'active' }];
    const begin = async (cookie = m.cookie) => (await post(START, cookie, { template_account_id: 10, proxy: PROXY })).body.flow_id as string;
    t.gw.oauthCodes['code-SECRET-2'] = tokens('uuid-2', 'two@claude.test', 2);
    t.gw.oauthCodes['code-SECRET-3'] = tokens('uuid-3', 'three@claude.test', 3);
    t.gw.oauthCodes['code-SECRET-4'] = tokens('uuid-4', 'four@claude.test', 4);

    // Success for a member and for an admin, and the same flow submitted once more.
    const first = await begin();
    assert.equal((await post(FINISH, m.cookie, { flow_id: first, code: CODE, name: 'mine' })).status, 200);
    assert.equal((await post(FINISH, m.cookie, { flow_id: first, code: CODE })).status, 200);
    assert.equal((await post(FINISH, admin, { flow_id: await begin(admin), code: 'code-SECRET-2' })).status, 200);
    // Every way of failing: refused code (the gateway's message quotes the code and the session
    // id), reused flow, duplicate, create failing twice and the mixed-channel refusal (their
    // messages quote the access token), a duplicate-check list that cannot be read, network
    // errors and a timeout, a missing template.
    const dead = await begin();
    assert.equal((await post(FINISH, m.cookie, { flow_id: dead, code: 'wrong-code-SECRET' })).status, 400);
    assert.equal((await post(FINISH, m.cookie, { flow_id: dead, code: 'code-SECRET-3' })).status, 400);
    assert.equal((await post(FINISH, m.cookie, { flow_id: await begin(), code: CODE })).status, 409);
    t.gw.createScript = [500, 500];
    assert.equal((await post(FINISH, m.cookie, { flow_id: await begin(), code: 'code-SECRET-3' })).status, 502);
    t.gw.createScript = ['network', 'network'];
    assert.equal((await post(FINISH, m.cookie, { flow_id: await begin(), code: 'code-SECRET-3' })).status, 502);
    t.gw.createScript = ['mixed'];
    assert.equal((await post(FINISH, admin, { flow_id: await begin(admin), code: 'code-SECRET-4' })).status, 409);
    t.gw.failOauthList = true;
    assert.equal((await post(FINISH, m.cookie, { flow_id: await begin(), code: 'code-SECRET-3' })).status, 502);
    t.gw.failOauthList = false;
    for (const mode of ['failPath', 'hangPath'] as const) {
      const flow_id = await begin();
      t.gw[mode] = GW_EXCHANGE;
      assert.equal((await post(FINISH, m.cookie, { flow_id, code: 'code-SECRET-3' })).status, 502);
      t.gw[mode] = null;
    }
    // Starts that fail over the proxy: no choice, a bad format, an internal address, a proxy the
    // gateway refuses or fails on (its message quotes the password), a proxy list it cannot give.
    const other = (password: string, host = 'proxy2.example.net') => ({ template_account_id: 10, proxy: `http://scan-user:${password}@${host}:8080` });
    assert.equal((await post(START, m.cookie, { template_account_id: 10 })).status, 400);
    assert.equal((await post(START, m.cookie, { proxy: 'ftp://scan-user:format-pw-SECRET@proxy.example.net:21' })).status, 400);
    assert.equal((await post(START, m.cookie, other('internal-pw-SECRET', '10.0.0.5'))).status, 400);
    t.gw.proxyCreateStatus = 422;
    assert.equal((await post(START, admin, other('refused-pw-SECRET'))).status, 400);
    t.gw.proxyCreateStatus = 500;
    assert.equal((await post(START, admin, other('failed-pw-SECRET'))).status, 502);
    t.gw.proxyCreateStatus = null;
    t.gw.failPath = '/api/v1/admin/proxies/all';
    assert.equal((await post(START, admin, other('unlisted-pw-SECRET'))).status, 502);
    t.gw.failPath = null;

    // The proxy tested by the gateway, on request and before a link: a test that works, and tests
    // that fail with a message in which the gateway quotes the proxy's credentials.
    const TEST = '/api/oauth/anthropic/proxy-test';
    const quoting = (p: Record<string, unknown>) => ({ success: false, message: `proxy ${p.protocol}://${p.username}:${p.password}@${p.host}:${p.port}: connection refused` });
    assert.equal((await post(TEST, admin, { proxy: PROXY })).body.ok, true, 'a proxy test that works');
    t.gw.proxyTest = quoting;
    assert.equal((await post(TEST, admin, { proxy: PROXY })).body.ok, false, 'a test that fails for a proxy the gateway had');
    assert.equal((await post(TEST, m.cookie, other('tested-pw-SECRET', 'proxy3.example.net'))).body.ok, false, 'a test that fails for a new proxy');
    assert.equal((await post(START, admin, other('untested-pw-SECRET', 'proxy4.example.net'))).status, 400, 'a start refused over the test');
    t.gw.proxyTest = null;
    // What is pending is listed again (with its link), and a link is cancelled.
    const open = await begin(admin);
    const listed = await call('GET', '/api/oauth/anthropic/pending', { cookie: admin });
    assert.deepEqual(listed.body.flows.map((f: { flow_id: string }) => f.flow_id), [open], 'the pending link is listed');
    await call('GET', '/api/oauth/anthropic/pending', { cookie: m.cookie });
    assert.equal((await post('/api/oauth/anthropic/cancel', admin, { flow_id: open })).status, 200, 'and cancelled');
    assert.equal((await post(FINISH, admin, { flow_id: open, code: 'code-SECRET-4' })).status, 400, 'a cancelled link takes no code');

    const orphan = await begin();
    t.gw.accounts.shift();
    assert.equal((await post(FINISH, m.cookie, { flow_id: orphan, code: 'code-SECRET-3' })).status, 409);
    assert.equal((await post(START, m.cookie, { proxy: PROXY })).status, 409);

    // Everything the pages read afterwards.
    for (const cookie of [m.cookie, admin]) {
      await call('GET', '/api/me', { cookie });
      await call('GET', '/api/accounts', { cookie });
    }
    await call('GET', '/api/admin/accounts', { cookie: admin });
    await call('GET', '/api/admin/members', { cookie: admin });

    const audit = JSON.stringify(t.rows('SELECT * FROM audit_log'));
    const tables = JSON.stringify([t.rows('SELECT * FROM members'), t.rows('SELECT * FROM member_accounts'), t.rows('SELECT * FROM sessions')]);
    const flows = t.rows('SELECT * FROM oauth_flows');
    const everything = { responses: seen.join('\n'), audit, tables, log: logged.join('\n'), flows: JSON.stringify(flows.map(({ gateway_session_id, ...rest }) => rest)) };
    const secrets = [
      ...['at-SECRET', 'rt-SECRET', 'code-SECRET', 'state-SECRET', 'wrong-code', 'gw-session', 'SECRET', OAUTH_KEY, READ_KEY, 'access_token', 'refresh_token', 'session_id'],
      // The proxy: its password (every one above ends in SECRET), its user name, and anything of the other proxies.
      ...['proxy-pw', 'scan-user', 'other-user', 'elsewhere.example.net', 'password'],
    ];
    for (const [where, text] of Object.entries(everything)) {
      for (const secret of secrets) assert.ok(!text.includes(secret), `${secret} found in ${where}`);
    }
    // What is kept of a proxy: its id on the flow, and where it is (without credentials) on the flow and in the audit log.
    assert.ok(flows.some((f) => f.proxy_id === 500 && f.proxy_label === 'socks5://proxy.example.net:1080'), 'the proxy id and label are on the flow');
    assert.ok(['oauth.proxy_test', 'oauth.cancel'].every((action) => audit.includes(action)), 'proxy tests and the cancel are in the audit log');
    assert.ok(t.gw.calls.some((c) => c.method === 'DELETE'), 'a record made for a failed test was deleted again');
    assert.deepEqual([t.audits('oauth.start')[0].proxy, t.audits('oauth.start')[0].proxy_id], ['socks5://proxy.example.net:1080', 500]);
    assert.ok(t.gw.proxies.some((p) => p.password === 'proxy-pw-SECRET'), 'the gateway did receive the password');
    // Which Claude account a flow was for (oauth_flows.identity) stays in D1 as well.
    for (const where of ['responses', 'audit', 'log'] as const) {
      for (const id of ['uuid-new', 'uuid-2', 'uuid-3', 'uuid-4', 'uuid:', 'email:']) assert.ok(!everything[where].includes(id), `${id} found in ${where}`);
    }
    // Sanity: the checks above looked at real material.
    assert.ok(flows.some((f) => String(f.gateway_session_id).startsWith('gw-session-SECRET-')), 'the session id is kept in D1 only');
    assert.ok(flows.some((f) => f.identity === 'uuid:uuid-new'), 'so is the identity');
    assert.ok(seen.length > 30 && audit.includes('oauth.failed') && audit.includes('exchange_rejected') && audit.includes('create_mixed_channel'));
    assert.ok(logged.some((l) => l.includes('oauth finish')), 'failures are logged');
    assert.ok(t.gw.accounts.some((a) => JSON.stringify(a).includes('at-SECRET-1')), 'the gateway did receive the tokens');
    // The one thing about a flow that does go to the gateway: its id, in the notes of the account it made.
    assert.equal(t.gw.accounts.find((a) => a.id === 1000)!.notes, notes('member@example.com', first));
  } finally {
    Object.assign(console, original);
  }
});

test('isSameClaudeAccount and buildAccountPayload', () => {
  const same = (t: Record<string, unknown>, existing: Record<string, unknown>) => isSameClaudeAccount(t, { id: 1, ...existing });
  assert.ok(same({ account_uuid: 'A-1' }, { extra: { account_uuid: 'a-1' } }));
  assert.ok(same({ account_uuid: 'a-1' }, { credentials: { account_uuid: 'a-1' }, extra: null }));
  assert.ok(!same({ account_uuid: 'a-1', email_address: 'x@y.z' }, { extra: { account_uuid: 'a-2', email_address: 'x@y.z' } }));
  assert.ok(same({ account_uuid: 'a-1', email_address: 'X@y.z ' }, { extra: { email_address: 'x@Y.z' } }));
  assert.ok(same({ email_address: 'x@y.z' }, { extra: { account_uuid: 'a-2' }, credentials: { email_address: 'x@y.z' } }));
  assert.ok(!same({ email_address: 'x@y.z' }, { extra: { email: 'x@y.z' } }));
  assert.ok(!same({}, { extra: {} }));
  assert.ok(!same({ account_uuid: 5, email_address: null }, { extra: { account_uuid: 5, email_address: null } }));

  // Values are copied as they are (false, 0, '' and null included); absent keys stay absent.
  const input = {
    name: 'n',
    notes: 'x',
    tokens: { access_token: 'a', org_uuid: '', account_uuid: 'u' },
    template: {
      id: 1,
      concurrency: 0,
      priority: 1,
      load_factor: null,
      group_ids: null,
      credentials: { intercept_warmup_requests: false, access_token: 'never-copied', email: 'e' },
      extra: { base_rpm: 0, custom_base_url: '', tls_fingerprint_profile_id: null, unknown_setting: true },
    },
    proxyId: null,
  };
  // The concurrency is the flow's own; only a flow that has none takes the template's.
  assert.equal(buildAccountPayload({ ...input, concurrency: 7 }).concurrency, 7, 'the concurrency of the flow');
  assert.equal('concurrency' in buildAccountPayload({ ...input, concurrency: null, template: { id: 1 } }), false, 'none anywhere: left to the gateway');
  const payload = buildAccountPayload({ ...input, concurrency: null });
  assert.deepEqual(payload, {
    name: 'n',
    notes: 'x',
    platform: 'anthropic',
    type: 'oauth',
    credentials: { intercept_warmup_requests: false, access_token: 'a', org_uuid: '', account_uuid: 'u' },
    extra: { base_rpm: 0, custom_base_url: '', tls_fingerprint_profile_id: null, account_uuid: 'u' },
    group_ids: [],
    concurrency: 0,
    priority: 1,
  });
});

test('a new account is in its owner\'s list at once, before the gateway could be asked again', async () => {
  let now = Date.parse('2026-12-01T00:00:00Z');
  const t = world({ now: () => now });
  // The template lists its groups in an order of its own; group 9 is the one of account 13.
  t.gw.accounts[0].group_ids = [5, 2, 5];
  t.gw.groups = [{ id: 2, name: 'two', platform: 'anthropic' }, { id: 5, name: 'five', platform: 'anthropic' }, { id: 9, name: 'nine', platform: 'anthropic' }];
  const m = await t.member('member@example.com', 'pw-member', 10, [13]);
  const list = () => t.call('GET', '/api/accounts', { cookie: m.cookie });
  const before = await list();
  assert.deepEqual(before.body.accounts.map((a: { id: number }) => a.id), [13], 'the assigned account');
  assert.deepEqual(before.body.groups, [{ id: 9, name: 'nine' }], 'so far the member has account 13 and is told about its group only');
  await t.settle();

  const s = await t.start(m.cookie);
  const done = await t.finish(m.cookie, { flow_id: s.body.flow_id, code: CODE });
  assert.equal(done.status, 200);
  await t.settle();
  t.gw.failAccounts = true; // from here on the gateway cannot be asked for the list

  // Shown from the stored snapshot: the row this service put there, masked, marked as the member's own.
  const after = await list();
  assert.equal(after.body.refreshing, true, 'marked stale, so a refresh was started');
  assert.deepEqual(after.body.accounts.map((a: { id: number; origin: string }) => [a.id, a.origin]), [[13, 'assigned'], [done.body.account.id, 'authorized']]);
  const row = after.body.accounts[1];
  assert.deepEqual(
    [row.name, row.email, row.platform, row.type, row.status, row.capacity, row.usage],
    [done.body.account.name, 'Ne***@c***.test', 'anthropic', 'oauth', 'active', { current: null, max: 4 }, null],
  );
  assert.deepEqual(row.group_ids, [2, 5], 'the row is in the groups of the template, each once and in order');
  assert.deepEqual(after.body.groups, [{ id: 5, name: 'five' }, { id: 9, name: 'nine' }, { id: 2, name: 'two' }], 'and the member is now told their names');
  await t.settle();

  // The gateway answers again: after the cool-down the row is replaced by what the gateway says.
  t.gw.failAccounts = false;
  t.gw.concurrency = { [done.body.account.id]: 1 };
  now += 16_000;
  await list();
  await t.settle();
  const fresh = await list();
  assert.equal(fresh.body.refreshing, false);
  assert.deepEqual(fresh.body.accounts.map((a: { id: number; capacity: unknown }) => [a.id, a.capacity]), [[13, { current: null, max: 5 }], [done.body.account.id, { current: 1, max: 4 }]]);
  assert.deepEqual(fresh.body.accounts.map((a: { group_ids: number[] }) => a.group_ids), [[9], [2, 5]], 'the gateway says the same about the groups');
});

test('ADMIN_KEY_FULL_ACCESS lets the one admin key serve OAuth too; without it a lone admin key leaves the feature off', async () => {
  const off = world({ oauth: false, env: { GATEWAY_ADMIN_KEY: FULL_KEY } });
  assert.equal((await off.login('boss@example.com', 'pw-admin')).body.user.can_add_accounts, false);

  const t = world({ oauth: false, env: { GATEWAY_ADMIN_KEY: FULL_KEY, ADMIN_KEY_FULL_ACCESS: 'true' } });
  const m = await t.member();
  assert.equal((await t.call('GET', '/api/me', { cookie: m.cookie })).body.user.can_add_accounts, true);
  const s = await t.start(m.cookie);
  assert.equal(s.status, 200);
  const done = await t.finish(m.cookie, { flow_id: s.body.flow_id, code: CODE });
  assert.equal(done.status, 200);
  await t.settle();
  assert.ok(t.gw.calls.filter((c) => c.path.startsWith('/api/v1/admin/')).every((c) => c.headers.get('x-api-key') === FULL_KEY));
  assert.equal(t.rows("SELECT COUNT(*) AS n FROM member_accounts WHERE source = 'authorized'")[0].n, 1);
});

test('create waits while the gateway says the first attempt is still being worked on', async () => {
  const t = world();
  const m = await t.member();
  const s = await t.start(m.cookie);
  // The first answer is lost, and the repeat arrives twice while the first is still running.
  t.gw.createScript = ['lost', 'busy', 'busy'];
  const done = await t.finish(m.cookie, { flow_id: s.body.flow_id, code: CODE });
  assert.equal(done.status, 200);
  const creates = t.gwCalls('POST', '/api/v1/admin/accounts');
  assert.equal(creates.length, 4);
  assert.equal(new Set(creates.map((c) => c.headers.get('idempotency-key'))).size, 1, 'always the same key');
  assert.equal(t.gw.accounts.filter((a) => a.id === done.body.account.id).length, 1, 'one account');

  // A gateway that never stops saying so is given up on after a few tries.
  const s2 = await t.start(m.cookie);
  t.gw.oauthCodes = { second: tokens('uuid-second', 'second@claude.test', 2) };
  t.gw.createScript = ['network', ...Array(10).fill('busy')];
  const stuck = await t.finish(m.cookie, { flow_id: s2.body.flow_id, code: 'second' });
  assert.equal(stuck.status, 502);
  assert.equal(t.flow(s2.body.flow_id).state, 'failed');
});
