// The concurrency of an added account is a number of its own: the member's (set by an admin), or
// the one an admin names with the link, 4 by default. It is no longer the template's. And an
// admin can ask what a template does contribute.

import { test as nodeTest } from 'node:test';
import assert from 'node:assert/strict';
import { account, OAUTH_KEY } from './helpers.ts';
import { CODE, GW_ACCOUNTS, GW_TEMPLATE, MSG_NO_GROUPS, SETTINGS_IN_CREDENTIALS, SETTINGS_IN_EXTRA, tokens, world } from './oauth-world.ts';

// Every check says what it checks, and a test that waits for something that never comes fails
// after a while instead of hanging the run.
const test = (name: string, fn: () => Promise<void> | void) => nodeTest(name, { timeout: 20_000 }, fn);
const same = (actual: unknown, expected: unknown, what: string) => assert.deepEqual(actual, expected, what);
const yes = (condition: unknown, what: string) => assert.ok(condition, what);

const MSG_RANGE = '并发需要是 1 到 100 之间的整数';
const MSG_NOT_A_TEMPLATE = '该账号不能作为参照账号，请选择一个 Anthropic OAuth 账号。';
const NOT_A_CONCURRENCY = [0, 101, -1, 1.5, '4', null, true, [], {}];
type World = ReturnType<typeof world>;
const sent = (t: World) => t.gwCalls('POST', GW_ACCOUNTS).map((c) => (c.body as { concurrency?: number }).concurrency);
const summary = (t: World, cookie: string | undefined, id: number | string) => t.call('GET', `/api/admin/oauth/template/${id}`, { cookie });

test('an account a member adds gets the member\'s concurrency, which only an admin sets', async () => {
  const t = world(); // the template (account 10) has concurrency 3
  const admin = await t.admin();
  const id = t.addMember('member@example.com', [13]);
  const put = (body: unknown) => t.call('PUT', `/api/admin/members/${id}`, { cookie: admin, body });

  // 4 unless an admin says otherwise; it can be set whether or not the member may add accounts.
  same((await t.call('GET', '/api/admin/members', { cookie: admin })).body.members[0].add_concurrency, 4, 'the default');
  const alone = await put({ add_concurrency: 7 });
  same([alone.status, alone.body.member.add_concurrency, alone.body.member.can_add_accounts], [200, 7, false], 'set while the permission is off');
  same(t.audits('member.update').at(-1), { actor: 'boss@example.com', id, add_concurrency: 7 }, 'the audit row names it');
  const on = await put({ can_add_accounts: true, add_template_account_id: 10 });
  same([on.status, on.body.member.add_concurrency], [200, 7], 'other changes leave it alone');

  const cookie = (await t.login('member@example.com', 'pw-member')).cookie;
  same((await t.call('GET', '/api/accounts', { cookie })).body.accounts.length, 1, 'the list is stored before anything is added');
  await t.settle();

  // Whatever a member's request says about concurrency is not read, like the template.
  const s = await t.start(cookie, { proxy: null, concurrency: 99, add_concurrency: 50, template_account_id: 13 });
  same([s.status, t.flow(s.body.flow_id).concurrency], [200, 7], 'the flow holds the member\'s number');
  same(Object.keys(s.body).sort(), ['auth_url', 'expires_at', 'flow_id'], 'start answers what it always did');

  // An admin changes the number while the link is out: the link keeps what it was made with.
  same((await put({ add_concurrency: 9 })).body.member.add_concurrency, 9, 'changed to 9');
  const done = await t.finish(cookie, { flow_id: s.body.flow_id, code: CODE });
  same(done.status, 200, 'finished');
  same(sent(t), [7], 'the account is created with the number the link was made with, not the template\'s 3');

  // The row put into the stored list says the same, before the gateway could be asked again.
  await t.settle();
  t.gw.failAccounts = true;
  const listed = (await t.call('GET', '/api/accounts', { cookie })).body.accounts.find((a: { id: number }) => a.id === done.body.account.id);
  same(listed.capacity, { current: null, max: 7 }, 'capacity.max of the new row');
  t.gw.failAccounts = false;

  // The next link takes the new number.
  t.gw.oauthCodes['code-2'] = tokens('uuid-2', 'two@claude.test', 2);
  const s2 = await t.start(cookie);
  same(t.flow(s2.body.flow_id).concurrency, 9, 'the next flow');
  same((await t.finish(cookie, { flow_id: s2.body.flow_id, code: 'code-2' })).status, 200, 'finished too');
  same(sent(t), [7, 9], 'and its account');
  // Nothing else about what is copied has changed.
  const body = t.gwCalls('POST', GW_ACCOUNTS)[1].body as Record<string, unknown>;
  same([body.priority, body.rate_multiplier, body.load_factor, body.group_ids], [20, 1.5, 4, [2, 5]], 'the template\'s other numbers and groups');
  same([body.extra && Object.keys(body.extra).length, 'proxy_id' in body], [Object.keys(SETTINGS_IN_EXTRA).length + 3, false], 'its settings; and no proxy, as none was named');
});

test('an admin names the concurrency with each link; it is 4 when none is named', async () => {
  const t = world();
  const admin = await t.admin();
  const add = async (concurrency: number | undefined, n: number) => {
    t.gw.oauthCodes[`code-${n}`] = tokens(`uuid-${n}`, `p${n}@claude.test`, n);
    const s = await t.start(admin, { template_account_id: 10, proxy: null, concurrency });
    same(s.status, 200, `a link with concurrency ${concurrency}`);
    same((await t.finish(admin, { flow_id: s.body.flow_id, code: `code-${n}` })).status, 200, `finished with concurrency ${concurrency}`);
    return t.flow(s.body.flow_id).concurrency;
  };
  same([await add(12, 1), await add(undefined, 2), await add(1, 3), await add(100, 4)], [12, 4, 1, 100], 'what the flows hold');
  same(sent(t), [12, 4, 1, 100], 'what the accounts were created with (the template has 3)');
});

test('a concurrency that is not a whole number from 1 to 100 is refused', async () => {
  const t = world();
  const admin = await t.admin();
  const m = await t.member();
  const before = t.gw.calls.length;
  for (const bad of NOT_A_CONCURRENCY) {
    const what = JSON.stringify(bad);
    const set = await t.call('PUT', `/api/admin/members/${m.id}`, { cookie: admin, body: { add_concurrency: bad, note: 'not saved either' } });
    same([set.status, set.body], [400, { error: MSG_RANGE }], `member setting ${what}`);
    const start = await t.start(admin, { template_account_id: 10, proxy: null, concurrency: bad });
    same([start.status, start.body], [400, { error: MSG_RANGE }], `admin start ${what}`);
  }
  same(t.rows('SELECT add_concurrency, note FROM members'), [{ add_concurrency: 4, note: '' }], 'the member row is as it was');
  same([t.gw.calls.length, t.rows('SELECT COUNT(*) AS n FROM oauth_flows')[0].n], [before, 0], 'no start went anywhere');
  same(t.audits('member.update'), [], 'nothing was audited as changed');
  // The ends of the range are fine.
  for (const good of [1, 100]) {
    const r = await t.call('PUT', `/api/admin/members/${m.id}`, { cookie: admin, body: { add_concurrency: good } });
    same([r.status, r.body.member.add_concurrency], [200, good], `member setting ${good}`);
  }
  // A member's request is not judged by it: that part of the body is not read at all.
  for (const bad of NOT_A_CONCURRENCY) same((await t.start(m.cookie, { proxy: null, concurrency: bad })).status, 200, `member start with ${JSON.stringify(bad)}`);
  yes(t.rows('SELECT concurrency FROM oauth_flows').every((f) => f.concurrency === 100), 'those links hold the member\'s number');
});

test('a link from before flows had a concurrency takes the template\'s', async () => {
  const t = world();
  const m = await t.member('member@example.com', 'pw-member', 10, [13]);
  same((await t.call('GET', '/api/accounts', { cookie: m.cookie })).body.accounts.length, 1, 'the list is stored');
  await t.settle();
  const s = await t.start(m.cookie);
  t.sql.prepare('UPDATE oauth_flows SET concurrency = NULL WHERE id = ?').run(s.body.flow_id); // as the deploy finds it
  const done = await t.finish(m.cookie, { flow_id: s.body.flow_id, code: CODE });
  same([done.status, sent(t)], [200, [3]], 'the template\'s 3, as before the change');
  await t.settle();
  t.gw.failAccounts = true;
  const listed = (await t.call('GET', '/api/accounts', { cookie: m.cookie })).body.accounts.find((a: { id: number }) => a.id === done.body.account.id);
  same(listed.capacity, { current: null, max: 3 }, 'and the row says so');
  t.gw.failAccounts = false;

  // Neither the flow nor the template has one: the create call leaves it to the gateway.
  t.gw.oauthCodes['code-2'] = tokens('uuid-2', 'two@claude.test', 2);
  delete t.gw.accounts[0].concurrency;
  const s2 = await t.start(m.cookie);
  t.sql.prepare('UPDATE oauth_flows SET concurrency = NULL WHERE id = ?').run(s2.body.flow_id);
  same((await t.finish(m.cookie, { flow_id: s2.body.flow_id, code: 'code-2' })).status, 200, 'finished');
  same('concurrency' in (t.gwCalls('POST', GW_ACCOUNTS)[1].body as object), false, 'no concurrency in the create call');
});

test('what a template contributes: groups by name, three numbers, and which settings it has', async () => {
  const t = world();
  t.gw.groups = [{ id: 2, name: 'two', platform: 'anthropic' }, { id: 5, name: 'five', platform: 'anthropic' }];
  t.gw.accounts[0].group_ids = [5, 2, 5]; // the gateway's order, with a repeat
  const admin = await t.admin();
  const m = await t.member();

  // Admins only, and only with the key the account is read with.
  same((await summary(t, undefined, 10)).status, 401, 'no session');
  const refused = await summary(t, m.cookie, 10);
  same([refused.status, refused.body], [403, { error: '仅管理员可以执行此操作' }], 'a member');
  const off = world({ oauth: false });
  same((await summary(off, await off.admin(), 10)).status, 503, 'no OAuth key');
  same(t.gwCalls('GET', GW_TEMPLATE).length, 0, 'none of that read the account');

  // Before the account list was ever stored the groups have no names.
  const unnamed = await summary(t, admin, 10);
  same([unnamed.status, unnamed.body.groups], [200, [{ id: 2, name: '#2' }, { id: 5, name: '#5' }]], 'group ids without names');
  same(t.gwCalls('GET', GW_TEMPLATE).at(-1)!.headers.get('x-api-key'), OAUTH_KEY, 'read with the OAuth key');

  // With the stored list: names, each group once, in id order.
  same((await t.call('GET', '/api/accounts', { cookie: admin })).status, 200, 'the account list is loaded and stored');
  await t.settle();
  const full = await summary(t, admin, 10);
  same(
    [full.status, full.body],
    [
      200,
      {
        id: 10,
        name: 'template-main',
        suitable: true,
        groups: [{ id: 2, name: 'two' }, { id: 5, name: 'five' }],
        priority: 20,
        rate_multiplier: 1.5,
        load_factor: 4,
        settings: [...Object.keys(SETTINGS_IN_EXTRA), ...Object.keys(SETTINGS_IN_CREDENTIALS)],
      },
    ],
    'the whole answer for a template that has everything',
  );
  same(full.res.headers.get('cache-control'), 'no-store', 'not cached');

  // Names only: no value of a setting, nothing of the credentials, nothing about the proxy or the concurrency.
  const text = JSON.stringify(full.body);
  for (const leak of ['sticky_exempt', 'serialize', '"1h"', 'claude-sonnet', 'overloaded', 'tpl@', 'uuid-template', 'org-template', 'proxy', 'concurrency', 'credentials', 'email', 'notes', 'the template itself', 'quota_used']) {
    yes(!text.includes(leak), `"${leak}" is not in the answer`);
  }

  // A template with nothing but a group, one of which the stored list does not know.
  const plain = await summary(t, admin, 13);
  same(
    plain.body,
    { id: 13, name: 'plain-template', suitable: true, groups: [{ id: 9, name: '#9' }], priority: null, rate_multiplier: null, load_factor: null, settings: [] },
    'a template without settings',
  );
  // Only the copied keys count, and one that is there with an empty value is there.
  t.gw.accounts.push(account(15, { group_ids: [2], priority: 0, extra: { base_rpm: 0, custom_base_url: '', some_other_key: 1 }, credentials: { model_mapping: null, access_token: 'never' } }));
  const some = await summary(t, admin, 15);
  same([some.body.settings, some.body.priority], [['base_rpm', 'custom_base_url', 'model_mapping'], 0], 'which keys are there, whatever their value');
});

test('the summary says when an account cannot be a template, and why', async () => {
  const t = world();
  t.gw.accounts.push(account(14, { name: 'no-groups' }));
  const admin = await t.admin();
  for (const [id, name, reason] of [
    [11, 'openai-key', MSG_NOT_A_TEMPLATE], // another platform
    [12, 'claude-key', MSG_NOT_A_TEMPLATE], // Anthropic, but not OAuth
    [14, 'no-groups', MSG_NO_GROUPS], // in no group
  ] as const) {
    const r = await summary(t, admin, id);
    same([r.status, r.body.id, r.body.name, r.body.suitable, r.body.reason], [200, id, name, false, reason], `account ${id}`);
    same(Object.keys(r.body).sort(), ['groups', 'id', 'load_factor', 'name', 'priority', 'rate_multiplier', 'reason', 'settings', 'suitable'], `the fields for account ${id}`);
  }
  same((await summary(t, admin, 14)).body.groups, [], 'no groups to name');
  same('reason' in (await summary(t, admin, 10)).body, false, 'a suitable template has no reason');

  // An account that is not there, or an id that is none.
  for (const id of [99, 'abc', '0', '1.5', '-1', '10x']) {
    const r = await summary(t, admin, id);
    same([r.status, r.body], [404, { error: '账号不存在' }], `account "${id}"`);
  }
  same(t.gw.calls.filter((c) => /\/accounts\/(abc|0|1\.5|-1|10x)$/.test(c.path)).length, 0, 'an id that is none is not sent to the gateway');

  // The gateway failing is a 502, not "unsuitable".
  t.gw.failPath = GW_TEMPLATE;
  const down = await summary(t, admin, 10);
  same([down.status, down.body], [502, { error: '暂时无法获取账号数据，请稍后重试。' }], 'the gateway cannot be reached');
  t.gw.failPath = null;
});
