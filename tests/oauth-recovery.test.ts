// What a slow or failing gateway, and a failing database, do to adding an account: nothing is
// created unchecked, created twice, or created and then lost, and the page is told what happened.

import { test as nodeTest } from 'node:test';
import assert from 'node:assert/strict';
import { account } from './helpers.ts';
import { flowOfNotes, identityOf, templateProblem } from '../src/oauth.ts';
import {
  CODE,
  FLOW_TTL,
  GW_ACCOUNTS,
  GW_DUP_LIST,
  GW_EXCHANGE,
  GW_LINK,
  GW_TEMPLATE,
  HOUR,
  MSG_ACCOUNT_BUSY,
  MSG_BAD_CODE,
  MSG_CAP,
  MSG_CREATE_FAILED,
  MSG_DUPLICATE,
  MSG_MIXED_CHANNEL,
  MSG_NO_CHECK,
  MSG_NO_GROUPS,
  MSG_REGENERATE,
  MSG_SERVER_ERROR,
  MSG_STILL_RUNNING,
  MSG_TEMPLATE_GONE_ADMIN,
  MSG_TEMPLATE_GONE_MEMBER,
  MSG_TOO_MANY_STARTS,
  NEW_EMAIL,
  NEW_NAME_MASKED,
  holdCalls,
  notes,
  tokens,
  until,
  within,
  world,
} from './oauth-world.ts';

// Gateway calls are kept waiting in these tests. Should a change make a request wait for one that
// is never let go, the test fails after this long instead of hanging the whole run.
const test = (name: string, fn: () => Promise<void> | void) => nodeTest(name, { timeout: 20_000 }, fn);

const isCreate = (path: string, method: string) => path === GW_ACCOUNTS && method === 'POST';
const isList = (path: string, method: string) => path === GW_ACCOUNTS && method === 'GET';
const NEW_ACCOUNT = { account: { id: 1000, name: NEW_NAME_MASKED, email: 'Ne***@claude.test' } };
const added = (t: ReturnType<typeof world>) => t.gw.accounts.filter((a) => (a.id as number) >= 1000);
const links = (t: ReturnType<typeof world>) => t.rows('SELECT member_id, account_id, source FROM member_accounts ORDER BY member_id, account_id');

// ---- S1: one wait instead of three ----

test('finish asks the gateway for the exchange, the template and the account list at the same time', async () => {
  const t = world();
  const m = await t.member();
  const s = await t.start(m.cookie);
  // Each of the three is kept until all three have arrived. Asked one after another, the first
  // would wait for ever.
  const arrived = new Set<string>();
  let open!: () => void;
  const allHere = new Promise<void>((r) => (open = r));
  t.gw.hold = (path, method) => {
    if (path === GW_EXCHANGE) arrived.add('exchange');
    else if (path === GW_TEMPLATE) arrived.add('template');
    else if (isList(path, method)) arrived.add('list');
    else return undefined;
    if (arrived.size === 3) open();
    return allHere;
  };
  const from = t.gw.calls.length;
  const f = await within(t.finish(m.cookie, { flow_id: s.body.flow_id, code: CODE }), 'finish');
  assert.equal(f.status, 200);
  assert.deepEqual(f.body, NEW_ACCOUNT);
  // Three calls together, then the create: four in all, none of them twice.
  const calls = t.gw.calls.slice(from).map((c) => `${c.method} ${c.path}`);
  assert.deepEqual(calls.slice(0, 3).sort(), [`GET ${GW_DUP_LIST}`, `GET ${GW_TEMPLATE}`, `POST ${GW_EXCHANGE}`].sort());
  assert.deepEqual(calls.slice(3), [`POST ${GW_ACCOUNTS}`]);
});

test('when the exchange does not work out, the template and the list are not waited for', async () => {
  for (const how of ['refused', 'unreachable'] as const) {
    const t = world();
    const m = await t.member();
    const s = await t.start(m.cookie);
    // Both reads are asked for and never answer (a gateway that hangs).
    const kept = holdCalls(t.gw, (path, method) => path === GW_TEMPLATE || isList(path, method));
    if (how === 'unreachable') t.gw.failPath = GW_EXCHANGE;
    const f = await within(t.finish(m.cookie, { flow_id: s.body.flow_id, code: how === 'refused' ? 'wrong' : CODE }), `finish (${how})`);
    assert.equal(f.status, how === 'refused' ? 400 : 502, how);
    assert.equal(f.body.flow_ended, true);
    assert.equal(kept.waiting(), 2, 'both were asked for; neither has answered');
    assert.equal(t.flow(s.body.flow_id).state, 'failed');
    // When they do answer later, nothing comes of it.
    kept.open();
    await t.settle();
    assert.equal(t.gwCalls('POST', GW_ACCOUNTS).length, 0);
    assert.equal(t.flow(s.body.flow_id).state, 'failed');
  }
});

// ---- S2: no duplicate check, no account ----

test('the duplicate check fails closed: the list is asked for twice, and without it nothing is created', async () => {
  const t = world();
  const m = await t.member();
  // One failure: the second try is enough.
  const s1 = await t.start(m.cookie);
  t.gw.failOauthListTimes = 1;
  assert.equal((await t.finish(m.cookie, { flow_id: s1.body.flow_id, code: CODE })).status, 200);
  assert.equal(t.gwCalls('GET', GW_DUP_LIST).length, 2);

  // Two failures: the flow is over and no account was made.
  t.gw.oauthCodes['code-2'] = tokens('uuid-2', 'two@claude.test', 2);
  const s2 = await t.start(m.cookie);
  t.gw.failOauthListTimes = 2;
  const f2 = await t.finish(m.cookie, { flow_id: s2.body.flow_id, code: 'code-2' });
  assert.equal(f2.status, 502);
  assert.deepEqual(f2.body, { error: MSG_NO_CHECK, flow_ended: true });
  assert.equal(t.gwCalls('GET', GW_DUP_LIST).length, 4, 'two tries, not more');
  assert.equal(t.gwCalls('POST', GW_ACCOUNTS).length, 1, 'only the first flow created an account');
  assert.equal(t.flow(s2.body.flow_id).state, 'failed');
  assert.deepEqual(t.audits('oauth.failed'), [{ actor: 'member@example.com', flow_id: s2.body.flow_id, member_id: m.id, reason: 'duplicate_check_failed' }]);
  assert.equal(links(t).length, 1);

  // The case this is for: the account is on the gateway already, and the list cannot say so.
  const w = world();
  w.gw.accounts.push(account(20, { extra: { account_uuid: 'uuid-new' } }));
  w.gw.failOauthList = true;
  const member = await w.member();
  const s = await w.start(member.cookie);
  const f = await w.finish(member.cookie, { flow_id: s.body.flow_id, code: CODE });
  assert.deepEqual([f.status, f.body.error], [502, MSG_NO_CHECK]);
  assert.equal(added(w).length, 0);

  // A list that hangs until the timeout, both times.
  const slow = world({ oauthTimeoutMs: 40 });
  const sm = await slow.member();
  const ss = await slow.start(sm.cookie);
  slow.gw.hangPath = GW_ACCOUNTS;
  const sf = await within(slow.finish(sm.cookie, { flow_id: ss.body.flow_id, code: CODE }), 'finish with a hanging list');
  assert.deepEqual([sf.status, sf.body.error, sf.body.flow_ended], [502, MSG_NO_CHECK, true]);
  assert.equal(slow.gwCalls('GET', GW_DUP_LIST).length, 2);
  assert.equal(slow.gwCalls('POST', GW_ACCOUNTS).length, 0);
});

// ---- S3: the flow id in the notes ----

test('a create that never answered is looked for by the flow id in the notes, and found', async () => {
  const scripts: ('lost' | 'network' | 'busy' | number)[][] = [
    ['lost', 'network'], // created; neither call got an answer
    ['lost', 503], // created; the repeat got an error page
    ['lost', 'busy', 'busy', 'busy', 'busy', 'busy', 'busy'], // created; "still running" for as long as it was asked
  ];
  for (const script of scripts) {
    const t = world();
    const m = await t.member();
    const s = await t.start(m.cookie);
    t.gw.createScript = [...script];
    const f = await t.finish(m.cookie, { flow_id: s.body.flow_id, code: CODE });
    assert.equal(f.status, 200, String(script));
    assert.deepEqual(f.body, NEW_ACCOUNT);
    assert.equal(t.gwCalls('POST', GW_ACCOUNTS).length, script.length, String(script));
    assert.equal(added(t).length, 1, 'one account on the gateway');
    assert.equal(added(t)[0].notes, notes('member@example.com', s.body.flow_id));
    assert.equal(t.gwCalls('GET', GW_DUP_LIST).length, 2, 'the duplicate check, then the look for the account');
    // From here on exactly as after a create that answered.
    assert.deepEqual(links(t), [{ member_id: m.id, account_id: 1000, source: 'authorized' }]);
    assert.deepEqual([t.flow(s.body.flow_id).state, t.flow(s.body.flow_id).account_id], ['done', 1000]);
    assert.deepEqual(t.audits('oauth.finish'), [{ actor: 'member@example.com', flow_id: s.body.flow_id, member_id: m.id, account_id: 1000 }]);
    assert.deepEqual(t.audits('oauth.failed'), []);
  }

  // Nothing there after an outcome that is not known: the failure it was before.
  const none = world();
  const nm = await none.member();
  const ns = await none.start(nm.cookie);
  none.gw.createScript = ['network', 'network'];
  const nf = await none.finish(nm.cookie, { flow_id: ns.body.flow_id, code: CODE });
  assert.deepEqual([nf.status, nf.body], [502, { error: MSG_CREATE_FAILED, flow_ended: true }]);
  assert.equal(none.gwCalls('GET', GW_DUP_LIST).length, 2);

  // An answer that says no is an answer: nothing to look for.
  const no = world();
  const om = await no.member();
  const os = await no.start(om.cookie);
  no.gw.createScript = [422];
  assert.equal((await no.finish(om.cookie, { flow_id: os.body.flow_id, code: CODE })).status, 502);
  assert.equal(no.gwCalls('GET', GW_DUP_LIST).length, 1);
});

test('an account an earlier attempt of the same user created but never linked is taken over', async () => {
  const t = world();
  const a = await t.member();
  const b = await t.member('other@example.com', 'pw-other');

  // First attempt: the account is created, no answer arrives, and the look for it fails as well.
  const s1 = await t.start(a.cookie);
  t.gw.createScript = ['lost', 'network'];
  t.gw.hold = (path, method) => {
    if (isCreate(path, method)) t.gw.failOauthListTimes = 1;
    return undefined;
  };
  const f1 = await t.finish(a.cookie, { flow_id: s1.body.flow_id, code: CODE });
  t.gw.hold = null;
  assert.deepEqual([f1.status, f1.body], [502, { error: MSG_CREATE_FAILED, flow_ended: true }]);
  assert.deepEqual([t.flow(s1.body.flow_id).state, t.flow(s1.body.flow_id).account_id], ['failed', null]);
  assert.equal(added(t).length, 1, 'the account is on the gateway all the same');
  assert.equal(added(t)[0].notes, notes('member@example.com', s1.body.flow_id));
  assert.deepEqual(links(t), []);

  // Somebody else with the same Claude account: a duplicate like any other.
  const sb = await t.start(b.cookie);
  const fb = await t.finish(b.cookie, { flow_id: sb.body.flow_id, code: CODE });
  assert.deepEqual([fb.status, fb.body], [409, { error: MSG_DUPLICATE, flow_ended: true }]);

  // The same user tries again: the account is theirs, it is linked, and no second one is made.
  const creates = t.gwCalls('POST', GW_ACCOUNTS).length;
  const s2 = await t.start(a.cookie);
  const f2 = await t.finish(a.cookie, { flow_id: s2.body.flow_id, code: CODE, name: 'ignored: the account has its name already' });
  assert.equal(f2.status, 200);
  assert.deepEqual(f2.body, NEW_ACCOUNT);
  assert.equal(t.gwCalls('POST', GW_ACCOUNTS).length, creates);
  assert.equal(added(t).length, 1);
  assert.deepEqual(links(t), [{ member_id: a.id, account_id: 1000, source: 'authorized' }]);
  assert.deepEqual([t.flow(s2.body.flow_id).state, t.flow(s2.body.flow_id).account_id], ['done', 1000]);
  assert.deepEqual(t.audits('oauth.finish'), [
    { actor: 'member@example.com', flow_id: s2.body.flow_id, member_id: a.id, account_id: 1000, adopted_from_flow: s1.body.flow_id },
  ]);
  await t.settle();
  const list = await t.call('GET', '/api/accounts', { cookie: a.cookie });
  assert.deepEqual(list.body.accounts.map((x: any) => [x.id, x.origin, x.name]), [[1000, 'authorized', NEW_NAME_MASKED]]);

  // Once. The earlier flow has its account now, so a third attempt is a duplicate like any other
  // (an admin who takes the account away from the member does not see it come back this way).
  assert.equal(t.flow(s1.body.flow_id).account_id, 1000);
  t.sql.prepare('DELETE FROM member_accounts').run();
  const s3 = await t.start(a.cookie);
  assert.equal((await t.finish(a.cookie, { flow_id: s3.body.flow_id, code: CODE })).status, 409);
  assert.deepEqual(links(t), []);
});

test('taking over needs an earlier flow of the same user and member row that never recorded an account', async () => {
  const now = Date.now();
  // An account made by flow 1 of the member, then D1 put into the state `stage` describes.
  const cases: { name: string; stage: string; args?: (string | number)[]; expect: 'adopted' | 'duplicate' | 'busy' }[] = [
    { name: 'failed, no account', stage: "state = 'failed', account_id = NULL", expect: 'adopted' },
    { name: 'never ended: claimed four minutes ago and still "exchanging"', stage: "state = 'exchanging', account_id = NULL, claimed_at = ?", args: [now - 4 * 60_000], expect: 'adopted' },
    { name: 'at work right now', stage: "state = 'exchanging', account_id = NULL, claimed_at = ?", args: [now - 60_000], expect: 'busy' },
    { name: 'done', stage: "state = 'done'", expect: 'duplicate' },
    { name: 'failed, but its account was taken over before', stage: "state = 'failed'", expect: 'duplicate' },
    { name: 'of another gateway user', stage: "state = 'failed', account_id = NULL, uid = 77", expect: 'duplicate' },
    { name: 'of another member row', stage: "state = 'failed', account_id = NULL, member_id = 999", expect: 'duplicate' },
    { name: 'started as an admin', stage: "state = 'failed', account_id = NULL, member_id = NULL", expect: 'duplicate' },
  ];
  for (const c of cases) {
    const t = world();
    const m = await t.member();
    const s1 = await t.start(m.cookie);
    assert.equal((await t.finish(m.cookie, { flow_id: s1.body.flow_id, code: CODE })).status, 200);
    t.sql.prepare(`UPDATE oauth_flows SET ${c.stage} WHERE id = ?`).run(...(c.args ?? []), s1.body.flow_id);
    t.sql.prepare('DELETE FROM member_accounts').run();

    const s2 = await t.start(m.cookie);
    const f = await t.finish(m.cookie, { flow_id: s2.body.flow_id, code: CODE });
    if (c.expect === 'adopted') {
      assert.deepEqual([f.status, f.body], [200, NEW_ACCOUNT], c.name);
      assert.deepEqual(links(t), [{ member_id: m.id, account_id: 1000, source: 'authorized' }], c.name);
    } else {
      assert.deepEqual([f.status, f.body], [409, { error: c.expect === 'busy' ? MSG_ACCOUNT_BUSY : MSG_DUPLICATE, flow_ended: true }], c.name);
      assert.deepEqual(links(t), [], c.name);
    }
    assert.equal(added(t).length, 1, c.name);
  }

  // An admin's own orphan is taken over by that admin (nothing to link), not by another admin.
  const t = world();
  t.gw.users.push({ id: 4, email: 'boss2@example.com', password: 'pw-admin2', role: 'admin' });
  const admin = await t.admin();
  const admin2 = (await t.login('boss2@example.com', 'pw-admin2')).cookie;
  const s1 = await t.start(admin, { template_account_id: 10 });
  assert.equal((await t.finish(admin, { flow_id: s1.body.flow_id, code: CODE })).status, 200);
  t.sql.prepare("UPDATE oauth_flows SET state = 'failed', account_id = NULL WHERE id = ?").run(s1.body.flow_id);
  const other = await t.start(admin2, { template_account_id: 10 });
  assert.equal((await t.finish(admin2, { flow_id: other.body.flow_id, code: CODE })).status, 409);
  const s2 = await t.start(admin, { template_account_id: 10 });
  const f = await t.finish(admin, { flow_id: s2.body.flow_id, code: CODE });
  assert.equal(f.status, 200);
  assert.equal(f.body.account.id, 1000);
  assert.deepEqual([links(t), added(t).length], [[], 1]);
  assert.deepEqual(t.audits('oauth.finish').at(-1), {
    actor: 'boss@example.com',
    flow_id: s2.body.flow_id,
    member_id: null,
    account_id: 1000,
    adopted_from_flow: s1.body.flow_id,
  });
});

// ---- S4: after the account exists nothing may lose it ----

test('once the account exists, a failing database does not lose it', async () => {
  const LINK = /INSERT OR IGNORE INTO member_accounts[\s\S]*'authorized'/;
  const t = world();
  const m = await t.member();
  t.gw.oauthCodes['code-2'] = tokens('uuid-2', 'two@claude.test', 2);
  t.gw.oauthCodes['code-3'] = tokens('uuid-3', 'three@claude.test', 3);

  // The write that links the account fails twice: the third try gets it through.
  const s1 = await t.start(m.cookie);
  t.failSql(LINK, 2);
  assert.equal((await t.finish(m.cookie, { flow_id: s1.body.flow_id, code: CODE })).status, 200);
  assert.deepEqual(links(t), [{ member_id: m.id, account_id: 1000, source: 'authorized' }]);
  assert.deepEqual([t.flow(s1.body.flow_id).state, t.flow(s1.body.flow_id).account_id], ['done', 1000]);
  assert.equal(t.gwCalls('POST', GW_ACCOUNTS).length, 1);

  // The audit row cannot be written: that is logged, and the answer stays a success.
  const s2 = await t.start(m.cookie);
  t.failSql(/INSERT INTO audit_log/, 1);
  assert.equal((await t.finish(m.cookie, { flow_id: s2.body.flow_id, code: 'code-2' })).status, 200);
  assert.deepEqual(links(t).map((l) => l.account_id), [1000, 1001]);
  assert.equal(t.flow(s2.body.flow_id).state, 'done');
  assert.deepEqual(t.audits('oauth.finish').map((a) => a.account_id), [1000]);

  // It fails three times: the request fails and the flow is over, with the account on record ...
  const s3 = await t.start(m.cookie);
  t.failSql(LINK, 3);
  const f3 = await t.finish(m.cookie, { flow_id: s3.body.flow_id, code: 'code-3' });
  assert.deepEqual([f3.status, f3.body], [500, { error: MSG_SERVER_ERROR, flow_ended: true }]);
  assert.deepEqual([t.flow(s3.body.flow_id).state, t.flow(s3.body.flow_id).account_id], ['failed', null]);
  assert.deepEqual(t.audits('oauth.failed'), [
    { actor: 'member@example.com', flow_id: s3.body.flow_id, member_id: m.id, reason: 'internal_error', account_id: 1002 },
  ]);
  assert.deepEqual(links(t).map((l) => l.account_id), [1000, 1001]);
  // ... and the next attempt gets exactly that account.
  const s4 = await t.start(m.cookie);
  const f4 = await t.finish(m.cookie, { flow_id: s4.body.flow_id, code: 'code-3' });
  assert.equal(f4.status, 200);
  assert.equal(f4.body.account.id, 1002);
  assert.deepEqual(links(t).map((l) => l.account_id), [1000, 1001, 1002]);
  assert.equal(added(t).length, 3);
  assert.equal(t.audits('oauth.finish').at(-1).adopted_from_flow, s3.body.flow_id);

  // An admin's flow has only its own row to write; that is tried again just the same.
  const admin = await t.admin();
  t.gw.oauthCodes['code-4'] = tokens('uuid-4', 'four@claude.test', 4);
  const sa = await t.start(admin, { template_account_id: 10 });
  t.failSql(/UPDATE oauth_flows SET state = 'done'/, 2);
  assert.equal((await t.finish(admin, { flow_id: sa.body.flow_id, code: 'code-4' })).status, 200);
  assert.deepEqual([t.flow(sa.body.flow_id).state, t.flow(sa.body.flow_id).account_id], ['done', 1003]);
});

// ---- S5: one finish per Claude account at a time ----

test('two finishes for the same Claude account do not run side by side', async () => {
  for (const [name, answer, identity] of [
    ['by account uuid', tokens('UUID-New', NEW_EMAIL), 'uuid:uuid-new'],
    ['by email when the token answer has no uuid', tokens(null, NEW_EMAIL), 'email:new.person@claude.test'],
  ] as const) {
    const t = world();
    t.gw.oauthCodes[CODE] = answer;
    const a = await t.member();
    const b = await t.member('other@example.com', 'pw-other');
    const sa = await t.start(a.cookie);
    const sb = await t.start(b.cookie);
    // A's finish is kept at the create call: a slow gateway.
    const slow = holdCalls(t.gw, isCreate);
    const fa = t.finish(a.cookie, { flow_id: sa.body.flow_id, code: CODE });
    await until(() => slow.waiting() === 1, 'the create call');
    assert.equal(t.flow(sa.body.flow_id).identity, identity, name);

    // B pastes a code for the same Claude account in the meantime.
    const fb = await within(t.finish(b.cookie, { flow_id: sb.body.flow_id, code: CODE }), 'the finish that has to be refused');
    assert.deepEqual([fb.status, fb.body], [409, { error: MSG_ACCOUNT_BUSY, flow_ended: true }], name);
    assert.equal(t.flow(sb.body.flow_id).state, 'failed');
    assert.deepEqual(t.audits('oauth.failed'), [{ actor: 'other@example.com', flow_id: sb.body.flow_id, member_id: b.id, reason: 'identity_busy' }]);
    assert.equal(slow.waiting(), 1, 'no second create');

    slow.open();
    assert.equal((await fa).status, 200);
    assert.equal(added(t).length, 1, name);
    // Afterwards it is a duplicate like any other.
    const sb2 = await t.start(b.cookie);
    assert.equal((await t.finish(b.cookie, { flow_id: sb2.body.flow_id, code: CODE })).body.error, MSG_DUPLICATE);
    assert.deepEqual(links(t), [{ member_id: a.id, account_id: 1000, source: 'authorized' }]);
  }

  // A finish that died holds the account for three minutes, not for ever.
  const t = world();
  const a = await t.member();
  const b = await t.member('other@example.com', 'pw-other');
  const stuck = await t.start(a.cookie);
  const stage = t.sql.prepare("UPDATE oauth_flows SET state = 'exchanging', identity = 'uuid:uuid-new', claimed_at = ? WHERE id = ?");
  stage.run(Date.now() - 3 * 60_000 + 5000, stuck.body.flow_id);
  const early = await t.start(b.cookie);
  assert.equal((await t.finish(b.cookie, { flow_id: early.body.flow_id, code: CODE })).body.error, MSG_ACCOUNT_BUSY);
  stage.run(Date.now() - 3 * 60_000 - 1, stuck.body.flow_id);
  const later = await t.start(b.cookie);
  assert.equal((await t.finish(b.cookie, { flow_id: later.body.flow_id, code: CODE })).status, 200);
});

test('an account list read before another finish for the same Claude account ended is read again', async () => {
  const t = world();
  const m = await t.member();
  const s1 = await t.start(m.cookie);
  const s2 = await t.start(m.cookie);
  // The second flow's exchange is slow; its list arrives at once, before the account exists.
  let exchanges = 0;
  const slow = holdCalls(t.gw, (path) => path === GW_EXCHANGE && exchanges++ === 0);
  const second = t.finish(m.cookie, { flow_id: s2.body.flow_id, code: CODE });
  await until(() => slow.waiting() === 1 && t.gwCalls('GET', GW_DUP_LIST).length === 1, 'the early list');
  // Meanwhile the first flow goes all the way.
  assert.equal((await t.finish(m.cookie, { flow_id: s1.body.flow_id, code: CODE })).status, 200);
  slow.open();
  const f = await second;
  assert.deepEqual([f.status, f.body], [409, { error: MSG_DUPLICATE, flow_ended: true }]);
  assert.equal(added(t).length, 1, 'not created a second time');
  assert.equal(t.gwCalls('GET', GW_DUP_LIST).length, 3, 'early, the first flow, and once more');
});

// ---- S6: the same flow submitted again ----

test('the same flow submitted again: "still at work" while it runs, the first answer once it went through', async () => {
  const t = world();
  const m = await t.member('member@example.com', 'pw-member', 10, [13]);
  await t.call('GET', '/api/accounts', { cookie: m.cookie }); // so there is a stored list
  await t.settle();
  const s = await t.start(m.cookie);
  const flow_id = s.body.flow_id;
  const slow = holdCalls(t.gw, isCreate);
  const first = t.finish(m.cookie, { flow_id, code: CODE, name: 'my account' });
  await until(() => slow.waiting() === 1, 'the create call');

  // While the first submit is at work: wait, nothing ends, the gateway is not asked.
  let calls = t.gw.calls.length;
  const meanwhile = await within(t.finish(m.cookie, { flow_id, code: CODE }), 'the second submit');
  assert.deepEqual([meanwhile.status, meanwhile.body], [409, { error: MSG_STILL_RUNNING }]);
  assert.equal(t.flow(flow_id).state, 'exchanging');
  assert.equal(t.gw.calls.length, calls);

  slow.open();
  const done = await first;
  assert.deepEqual([done.status, done.body], [200, { account: { id: 1000, name: 'my********', email: 'Ne***@claude.test' } }]);
  await t.settle();

  // After it went through: the same answer, whatever is pasted; nothing happens a second time.
  calls = t.gw.calls.length;
  const again = await t.finish(m.cookie, { flow_id, code: 'whatever' });
  assert.deepEqual([again.status, again.body], [200, done.body]);
  assert.equal(t.gw.calls.length, calls);
  assert.equal(t.audits('oauth.finish').length, 1);
  assert.equal(links(t).filter((l) => l.source === 'authorized').length, 1);

  // Without the row in the stored list: the id, an empty name, no email.
  t.sql.exec('DELETE FROM snapshots');
  assert.deepEqual((await t.finish(m.cookie, { flow_id, code: CODE })).body, { account: { id: 1000, name: '', email: null } });

  // Only for the user it belongs to.
  const other = await t.member('other@example.com', 'pw-other');
  const foreign = await t.finish(other.cookie, { flow_id, code: CODE });
  assert.deepEqual([foreign.status, foreign.body], [400, { error: MSG_REGENERATE, flow_ended: true }]);

  // A flow that has been "at work" for longer than a finish can take is over.
  const s2 = await t.start(m.cookie);
  t.sql.prepare("UPDATE oauth_flows SET state = 'exchanging', claimed_at = ? WHERE id = ?").run(Date.now() - 3 * 60_000 - 1, s2.body.flow_id);
  const dead = await t.finish(m.cookie, { flow_id: s2.body.flow_id, code: CODE });
  assert.deepEqual([dead.status, dead.body], [400, { error: MSG_REGENERATE, flow_ended: true }]);
});

// ---- S7: the cap under parallel finishes ----

test('the cap of 50 holds when several links are finished at the same time', async () => {
  const t = world();
  const m = await t.member();
  const flows: string[] = [];
  for (let n = 1; n <= 3; n++) {
    t.gw.oauthCodes[`code-${n}`] = tokens(`uuid-${n}`, `p${n}@claude.test`, n);
    flows.push((await t.start(m.cookie)).body.flow_id);
  }
  const insert = t.sql.prepare("INSERT INTO member_accounts (member_id, account_id, created_at, source) VALUES (?, ?, 0, 'authorized')");
  for (let i = 0; i < 49; i++) insert.run(m.id, 5000 + i);
  const authorized = () => t.rows("SELECT COUNT(*) AS n FROM member_accounts WHERE source = 'authorized'")[0].n;
  const finish = (i: number) => t.finish(m.cookie, { flow_id: flows[i], code: `code-${i + 1}` });

  // 49 accounts, three links submitted at once on a slow gateway: room for one.
  t.gw.delayMs = 15;
  const results = await Promise.all([finish(0), finish(1), finish(2)]);
  t.gw.delayMs = 0;
  assert.deepEqual(results.map((r) => r.status).sort(), [200, 409, 409]);
  // The others are refused before anything is sent to the gateway, and their links stay usable.
  for (const r of results.filter((r) => r.status === 409)) assert.deepEqual(r.body, { error: MSG_CAP });
  assert.equal(t.gwCalls('POST', GW_EXCHANGE).length, 1);
  assert.equal(authorized(), 50);
  const waiting = [0, 1, 2].filter((i) => results[i].status === 409);
  assert.deepEqual(waiting.map((i) => t.flow(flows[i]).state), ['pending', 'pending']);
  assert.deepEqual((await finish(waiting[0])).body, { error: MSG_CAP });

  // Room for one comes back. A finish at work holds it: the other link has to wait ...
  t.sql.prepare('DELETE FROM member_accounts WHERE account_id = 5000').run();
  const slow = holdCalls(t.gw, isCreate);
  t.gw.createScript = [422];
  const running = finish(waiting[0]);
  await until(() => slow.waiting() === 1, 'the create call');
  assert.deepEqual((await within(finish(waiting[1]), 'the finish that has to wait for room')).body, { error: MSG_CAP });
  // ... until that finish fails, which gives the room back.
  slow.open();
  assert.equal((await running).status, 502);
  assert.equal(authorized(), 49);
  assert.equal((await finish(waiting[1])).status, 200);
  assert.equal(authorized(), 50);

  // A finish that died does not hold room for ever.
  const w = world();
  const member = await w.member();
  const stuck = await w.start(member.cookie);
  const mine = await w.start(member.cookie);
  const add = w.sql.prepare("INSERT INTO member_accounts (member_id, account_id, created_at, source) VALUES (?, ?, 0, 'authorized')");
  for (let i = 0; i < 49; i++) add.run(member.id, 5000 + i);
  const stage = w.sql.prepare("UPDATE oauth_flows SET state = 'exchanging', claimed_at = ? WHERE id = ?");
  stage.run(Date.now() - 60_000, stuck.body.flow_id);
  assert.equal((await w.finish(member.cookie, { flow_id: mine.body.flow_id, code: CODE })).status, 409);
  stage.run(Date.now() - 3 * 60_000 - 1, stuck.body.flow_id);
  assert.equal((await w.finish(member.cookie, { flow_id: mine.body.flow_id, code: CODE })).status, 200);
});

// ---- S8: a link made with another template ----

test('a link made with another template than the member has now is void', async () => {
  const t = world();
  const admin = await t.admin();
  const m = await t.member();
  const s = await t.start(m.cookie);
  assert.equal((await t.call('PUT', `/api/admin/members/${m.id}`, { cookie: admin, body: { add_template_account_id: 13 } })).status, 200);
  const f = await t.finish(m.cookie, { flow_id: s.body.flow_id, code: CODE });
  assert.deepEqual([f.status, f.body], [400, { error: MSG_REGENERATE, flow_ended: true }]);
  assert.equal(t.gwCalls('POST', GW_EXCHANGE).length, 0, 'the code went nowhere');

  // A new link is made with the new template, and the account gets that template's settings.
  const s2 = await t.start(m.cookie);
  assert.equal(t.flow(s2.body.flow_id).template_account_id, 13);
  assert.equal((await t.finish(m.cookie, { flow_id: s2.body.flow_id, code: CODE })).status, 200);
  assert.deepEqual((t.gwCalls('POST', GW_ACCOUNTS)[0].body as any).group_ids, [9]);

  // An admin names the template with each link; no member setting applies to it.
  t.gw.oauthCodes['code-2'] = tokens('uuid-2', 'two@claude.test', 2);
  const sa = await t.start(admin, { template_account_id: 10 });
  assert.equal((await t.finish(admin, { flow_id: sa.body.flow_id, code: 'code-2' })).status, 200);
});

// ---- S9: a template without groups ----

test('an account that is in no group cannot be a template', async () => {
  assert.equal(templateProblem(null), 'missing');
  assert.equal(templateProblem({ id: 1, platform: 'openai', type: 'oauth', group_ids: [1] }), 'kind');
  assert.equal(templateProblem({ id: 1, platform: 'anthropic', type: 'apikey', group_ids: [1] }), 'kind');
  for (const group_ids of [undefined, null, []]) assert.equal(templateProblem({ id: 1, platform: 'anthropic', type: 'oauth', group_ids }), 'groups');
  assert.equal(templateProblem({ id: 1, platform: 'anthropic', type: 'oauth', group_ids: [3] }), null);

  const t = world();
  t.gw.accounts.push(account(14, { name: 'no-groups' }), account(15, { name: 'empty-groups', group_ids: [] }));
  const admin = await t.admin();

  // Member settings: refused with the reason.
  const id = t.addMember('member@example.com');
  for (const templateId of [14, 15]) {
    const r = await t.call('PUT', `/api/admin/members/${id}`, { cookie: admin, body: { can_add_accounts: true, add_template_account_id: templateId } });
    assert.deepEqual([r.status, r.body], [400, { error: MSG_NO_GROUPS }], `template ${templateId}`);
  }
  assert.deepEqual(t.rows('SELECT can_add_accounts, add_template_account_id FROM members'), [{ can_add_accounts: 0, add_template_account_id: null }]);

  // Start: the template lost its groups after it was chosen, or an admin names one without.
  t.allow(id, 14);
  const cookie = (await t.login('member@example.com', 'pw-member')).cookie;
  const asMember = await t.start(cookie);
  assert.deepEqual([asMember.status, asMember.body], [409, { error: MSG_TEMPLATE_GONE_MEMBER }]);
  const asAdmin = await t.start(admin, { template_account_id: 15 });
  assert.deepEqual([asAdmin.status, asAdmin.body], [409, { error: MSG_TEMPLATE_GONE_ADMIN }]);
  assert.equal(t.gwCalls('POST', GW_LINK).length, 0);

  // Finish: it lost them between the link and the code.
  for (const group_ids of [[], undefined]) {
    const w = world();
    const m = await w.member();
    const s = await w.start(m.cookie);
    w.gw.accounts[0].group_ids = group_ids;
    const f = await w.finish(m.cookie, { flow_id: s.body.flow_id, code: CODE });
    assert.deepEqual([f.status, f.body], [409, { error: MSG_TEMPLATE_GONE_MEMBER, flow_ended: true }]);
    assert.equal(w.gwCalls('POST', GW_ACCOUNTS).length, 0);
    assert.equal(w.audits('oauth.failed')[0].reason, 'template_unusable');
  }
});

// ---- S10: the mixed-channel answer ----

test('the gateway asking for a mixed-channel confirmation ends the flow; the confirmation is never sent', async () => {
  for (const script of [['mixed'], ['network', 'mixed']] as const) {
    const t = world();
    const m = await t.member();
    const s = await t.start(m.cookie);
    t.gw.createScript = [...script];
    const f = await t.finish(m.cookie, { flow_id: s.body.flow_id, code: CODE });
    assert.deepEqual([f.status, f.body], [409, { error: MSG_MIXED_CHANNEL, flow_ended: true }], String(script));
    // It is an answer: not repeated, not looked into, and never answered with the confirmation.
    const creates = t.gwCalls('POST', GW_ACCOUNTS);
    assert.equal(creates.length, script.length);
    assert.ok(creates.every((c) => !JSON.stringify(c.body).includes('confirm_mixed_channel_risk')));
    assert.equal(t.gwCalls('GET', GW_DUP_LIST).length, 1);
    assert.equal(t.flow(s.body.flow_id).state, 'failed');
    assert.deepEqual(t.audits('oauth.failed'), [
      { actor: 'member@example.com', flow_id: s.body.flow_id, member_id: m.id, reason: 'create_mixed_channel', gateway_status: 409, gateway_reason: 'MIXED_CHANNEL_WARNING' },
    ]);
    assert.deepEqual([links(t), added(t).length], [[], 0]);
  }
});

// ---- S11: starts ----

test('starts that fail are limited too: 60 attempts per user per rolling hour', async () => {
  const t0 = Date.parse('2026-12-01T00:00:00Z');
  let now = t0;
  const t = world({ now: () => now });
  const m = await t.member('member@example.com', 'pw-member', 99); // a template that does not exist
  for (let i = 0; i < 60; i++) {
    assert.equal((await t.start(m.cookie)).status, 409, `attempt ${i + 1}`);
    now += 1000;
  }
  const calls = t.gw.calls.length;
  const blocked = await t.start(m.cookie);
  assert.deepEqual([blocked.status, blocked.body], [429, { error: MSG_TOO_MANY_STARTS }]);
  assert.equal(t.gw.calls.length, calls, 'the gateway is not asked any more');
  const attempts = () => t.rows('SELECT COUNT(*) AS n FROM oauth_start_attempts WHERE uid = 2')[0].n;
  assert.equal(attempts(), 60, 'a refused attempt is not counted, so asking again does not prolong the wait');
  assert.equal(t.rows('SELECT COUNT(*) AS n FROM oauth_flows')[0].n, 0);

  // A working template does not lift it, and it is per user.
  t.allow(m.id, 10);
  assert.equal((await t.start(m.cookie)).status, 429);
  assert.equal((await t.start(await t.admin(), { template_account_id: 10 })).status, 200);

  // Rolling: an hour after the first attempt there is room for one again.
  now = t0 + HOUR - 1;
  assert.equal((await t.start(m.cookie)).status, 429);
  now = t0 + HOUR;
  assert.equal((await t.start(m.cookie)).status, 200);
  assert.equal((await t.start(m.cookie)).status, 429);
  assert.equal(attempts(), 60, 'still 60 in the window');

  // Attempts that were let through count whether they ended in a link or not; the limit of 10
  // stays a limit on links (see "at most 10 links per user per rolling hour" in oauth.test.ts).
  const w = world({ now: () => now });
  const member = await w.member();
  w.gw.failPath = GW_LINK;
  for (let i = 0; i < 12; i++) assert.equal((await w.start(member.cookie)).status, 502);
  w.gw.failPath = null;
  for (let i = 0; i < 10; i++) assert.equal((await w.start(member.cookie)).status, 200, `link ${i + 1}`);
  assert.equal((await w.start(member.cookie)).status, 429);
  assert.equal(w.rows('SELECT COUNT(*) AS n FROM oauth_start_attempts')[0].n, 22);
});

test('a slot whose start never came back stops counting, and no link is handed out for a slot that is gone', async () => {
  let now = Date.parse('2026-12-01T00:00:00Z');
  const t = world({ now: () => now });
  const m = await t.member();
  for (let i = 0; i < 9; i++) assert.equal((await t.start(m.cookie)).status, 200);
  // A start that was cut off right after taking its slot (the Worker did not get to give it back).
  t.sql
    .prepare(
      `INSERT INTO oauth_flows (id, uid, email, member_id, gateway_session_id, template_account_id, state, created_at, expires_at)
       VALUES ('abandoned', 2, 'member@example.com', ?, '', 10, 'failed', ?, ?)`,
    )
    .run(m.id, now - 30_000, now - 30_000 + FLOW_TTL);
  const reserved = () => t.rows("SELECT COUNT(*) AS n FROM oauth_flows WHERE gateway_session_id = ''")[0].n;
  // Half a minute old it may still be under way, so it counts: 9 links + it + this one.
  assert.equal((await t.start(m.cookie)).status, 429);
  assert.equal(reserved(), 1);
  // More than two minutes old it is given up.
  now += 91_000;
  assert.equal((await t.start(m.cookie)).status, 200);
  assert.equal(reserved(), 0);
  assert.equal(t.rows("SELECT COUNT(*) AS n FROM oauth_flows WHERE state = 'pending'")[0].n, 10);

  // The other way round: a start so slow that its slot was given up meanwhile.
  const w = world({ now: () => now });
  const member = await w.member();
  let reads = 0;
  const slow = holdCalls(w.gw, (path) => path === GW_TEMPLATE && reads++ === 0);
  const first = w.start(member.cookie);
  await until(() => slow.waiting() === 1, 'the template read');
  now += 2 * 60_000 + 1;
  const second = await w.start(member.cookie);
  assert.equal(second.status, 200);
  slow.open();
  const late = await first;
  assert.deepEqual([late.status, late.body], [502, { error: '暂时无法生成授权链接，请稍后重试。' }]);
  assert.deepEqual(w.rows('SELECT id, state FROM oauth_flows'), [{ id: second.body.flow_id, state: 'pending' }]);
  assert.equal(w.audits('oauth.start').length, 1);
});

// ---- S12: telling the page ----

test('finish says when a flow is over: flow_ended on every error after which it cannot be used', async () => {
  let now = Date.parse('2026-12-01T00:00:00Z');
  const t = world({ now: () => now });
  const m = await t.member();
  const other = await t.member('other@example.com', 'pw-other');
  const s = await t.start(m.cookie);
  const flow_id = s.body.flow_id;

  // Still usable afterwards: no flow_ended.
  const off = world({ oauth: false });
  const om = await off.member();
  const usable = [
    await off.finish(om.cookie, { flow_id: 'x', code: CODE }), // 503
    await t.finish(m.cookie, { flow_id, code: '' }), // 400: bad input
    await t.finish(m.cookie, { flow_id, code: CODE, name: 'n'.repeat(65) }), // 400: bad input
    await t.finish(m.cookie, { code: CODE }), // 400: bad input
  ];
  t.sql.prepare('UPDATE members SET can_add_accounts = 0 WHERE id = ?').run(m.id);
  usable.push(await t.finish(m.cookie, { flow_id, code: CODE })); // 403
  t.allow(m.id, 10);
  assert.deepEqual(usable.map((r) => r.status), [503, 400, 400, 400, 403]);
  for (const r of usable) assert.deepEqual(Object.keys(r.body), ['error']);
  assert.equal(t.flow(flow_id).state, 'pending');
  assert.equal(t.gwCalls('POST', GW_EXCHANGE).length, 0);

  // Over: unknown, somebody else's, expired, failed and used again.
  const expired = await t.start(m.cookie);
  const mine = await t.start(m.cookie);
  const over = [
    await t.finish(m.cookie, { flow_id: crypto.randomUUID(), code: CODE }),
    await t.finish(other.cookie, { flow_id, code: CODE }),
    await t.finish(m.cookie, { flow_id, code: 'wrong' }), // refused by the gateway: the flow failed
    await t.finish(m.cookie, { flow_id, code: CODE }), // and cannot be used again
  ];
  now += FLOW_TTL;
  over.push(await t.finish(m.cookie, { flow_id: expired.body.flow_id, code: CODE }));
  assert.deepEqual(over.map((r) => [r.status, r.body.error]), [
    [400, MSG_REGENERATE],
    [400, MSG_REGENERATE],
    [400, MSG_BAD_CODE],
    [400, MSG_REGENERATE],
    [400, MSG_REGENERATE],
  ]);
  for (const r of over) assert.deepEqual(Object.keys(r.body).sort(), ['error', 'flow_ended']);
  for (const r of over) assert.equal(r.body.flow_ended, true);
  assert.equal(t.flow(mine.body.flow_id).state, 'pending', 'other flows of the same user are not touched');
  // A success carries nothing of the kind.
  const good = await t.start(m.cookie);
  assert.deepEqual(Object.keys((await t.finish(m.cookie, { flow_id: good.body.flow_id, code: CODE })).body), ['account']);
});

// ---- small pieces ----

test('flowOfNotes and identityOf', () => {
  const id = '3f2b8c1e-9a4d-4e7b-8c21-0d5e6f7a8b9c';
  assert.equal(flowOfNotes(notes('a@b.c', id)), id);
  assert.equal(flowOfNotes(`edited by an admin later. ${notes('a@b.c', id)} more`), id);
  for (const none of [null, undefined, 5, '', 'the template itself', '由 a@b.c 通过扩展后台授权添加', '（流程 not-a-flow-id）', `(流程 ${id})`]) {
    assert.equal(flowOfNotes(none), null, String(none));
  }
  assert.equal(identityOf({ account_uuid: ' ABC-1 ', email_address: 'X@y.z' }), 'uuid:abc-1');
  assert.equal(identityOf({ account_uuid: '', email_address: ' X@Y.z ' }), 'email:x@y.z');
  assert.equal(identityOf({ account_uuid: 7, email_address: null }), null);
  assert.equal(identityOf({}), null);
});
