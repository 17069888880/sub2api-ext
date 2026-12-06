// A started authorization survives a page reload: its owner can list it again, go on with it
// (paste the code) or cancel it, for as long as the link is valid.

import { test as nodeTest } from 'node:test';
import assert from 'node:assert/strict';
import { CANCEL, CODE, FLOW_TTL, GW_ACCOUNTS, GW_EXCHANGE, MSG_FLOW_OVER, MSG_REGENERATE, holdCalls, tokens, until, within, world } from './oauth-world.ts';

// Every check says what it checks, and a test that waits for something that never comes fails
// after a while instead of hanging the run.
const test = (name: string, fn: () => Promise<void> | void) => nodeTest(name, { timeout: 20_000 }, fn);
const same = (actual: unknown, expected: unknown, what: string) => assert.deepEqual(actual, expected, what);
const yes = (condition: unknown, what: string) => assert.ok(condition, what);

const PROXY = 'socks5://px-user:px-pw-SECRET@Proxy.Example.net:1080';
const PROXY_LABEL = 'socks5://proxy.example.net:1080';
type Listed = { flow_id: string; auth_url: string; expires_at: number; created_at: number; proxy: string | null };
const ids = (r: { body: { flows: Listed[] } }) => r.body.flows.map((f) => f.flow_id);

test('pending lists the caller\'s own links that can still be finished, newest first', async () => {
  let now = Date.parse('2026-12-01T00:00:00Z');
  const t = world({ now: () => now });
  const a = await t.member();
  const b = await t.member('other@example.com', 'pw-other');
  const admin = await t.admin();
  same((await t.pending(undefined)).status, 401, 'not without a session');
  for (const cookie of [a.cookie, b.cookie, admin]) same((await t.pending(cookie)).body, { flows: [] }, 'nothing started yet');

  const first = await t.start(a.cookie, { proxy: PROXY });
  now += 1000;
  const second = await t.start(a.cookie, { proxy: null });
  same([first.status, second.status], [200, 200], 'two links for the member');

  // What start stored: the link and where the proxy is. Never its credentials.
  const row = t.flow(first.body.flow_id);
  same([row.auth_url, row.proxy_label, row.proxy_id], [first.body.auth_url, PROXY_LABEL, 500], 'the first flow in D1');
  same([t.flow(second.body.flow_id).proxy_label, t.flow(second.body.flow_id).proxy_id], [null, null], 'the second flow has no proxy');

  const list = await t.pending(a.cookie);
  same(list.status, 200, 'pending answers 200');
  same(
    list.body,
    {
      flows: [
        { flow_id: second.body.flow_id, auth_url: second.body.auth_url, expires_at: second.body.expires_at, created_at: now, proxy: null },
        { flow_id: first.body.flow_id, auth_url: first.body.auth_url, expires_at: first.body.expires_at, created_at: now - 1000, proxy: PROXY_LABEL },
      ],
    },
    'both links, the newer one first, exactly these fields',
  );
  yes(!/gw-session|px-user|px-pw|SECRET|session_id/.test(JSON.stringify(list.body)), 'no gateway session id and no proxy credentials in the list');
  same(list.res.headers.get('cache-control'), 'no-store', 'not cached');

  // Own links only: not another member's, not an admin's, and an admin sees only their own.
  same([ids(await t.pending(b.cookie)), ids(await t.pending(admin))], [[], []], 'nobody else sees them');
  const byAdmin = await t.start(admin, { template_account_id: 13, proxy: null });
  same(ids(await t.pending(admin)), [byAdmin.body.flow_id], 'the admin sees the admin\'s own');
  t.gw.users.push({ id: 4, email: 'boss2@example.com', password: 'pw-admin2', role: 'admin' });
  const admin2 = (await t.login('boss2@example.com', 'pw-admin2')).cookie;
  same(ids(await t.pending(admin2)), [], 'another admin does not see it');
  same(ids(await t.pending(a.cookie)), [second.body.flow_id, first.body.flow_id], 'the member still sees just the two');

  // A member's links made with another template than the member has now cannot be finished any
  // more, and a member whose permission is off can finish nothing: such links are not shown.
  t.allow(a.id, 13);
  same(ids(await t.pending(a.cookie)), [], 'another template: void');
  t.allow(a.id, 10);
  same(ids(await t.pending(a.cookie)).length, 2, 'the old template again: usable again');
  t.sql.prepare('UPDATE members SET can_add_accounts = 0 WHERE id = ?').run(a.id);
  same(ids(await t.pending(a.cookie)), [], 'permission off');
  t.allow(a.id, 10);

  // Only links: not a slot whose start is still under way, not a flow from before links were kept.
  t.sql
    .prepare(
      `INSERT INTO oauth_flows (id, uid, email, member_id, gateway_session_id, template_account_id, state, created_at, expires_at)
       VALUES ('slot', 2, 'member@example.com', ?, '', 10, 'failed', ?, ?), ('old', 2, 'member@example.com', ?, 'gw-session-SECRET-old', 10, 'pending', ?, ?)`,
    )
    .run(a.id, now, now + FLOW_TTL, a.id, now, now + FLOW_TTL);
  same(ids(await t.pending(a.cookie)).length, 2, 'a slot and a flow without a stored link are not listed');

  // For as long as the link is valid.
  now = first.body.expires_at - 1;
  same(ids(await t.pending(a.cookie)), [second.body.flow_id, first.body.flow_id], 'one millisecond before the first one runs out');
  now = first.body.expires_at;
  same(ids(await t.pending(a.cookie)), [second.body.flow_id], 'the first one ran out');
  now = second.body.expires_at;
  same(ids(await t.pending(a.cookie)), [], 'both ran out');

  // Without the gateway key nothing can be finished, so nothing is listed (and nothing fails).
  const off = world({ oauth: false });
  const om = await off.member();
  same([(await off.pending(om.cookie)).status, (await off.pending(om.cookie)).body], [200, { flows: [] }], 'feature off');
});

test('pending shows a link until it is used, fails or is cancelled', async () => {
  const t = world();
  const m = await t.member();
  t.gw.oauthCodes['code-2'] = tokens('uuid-2', 'two@claude.test', 2);
  const used = await t.start(m.cookie);
  const failed = await t.start(m.cookie);
  const cancelled = await t.start(m.cookie);
  const atWork = await t.start(m.cookie);
  const open = await t.start(m.cookie);
  same(ids(await t.pending(m.cookie)).length, 5, 'five links');

  same((await t.finish(m.cookie, { flow_id: used.body.flow_id, code: CODE })).status, 200, 'one is finished');
  same((await t.finish(m.cookie, { flow_id: failed.body.flow_id, code: 'wrong' })).status, 400, 'one fails');
  same((await t.cancel(m.cookie, cancelled.body.flow_id)).status, 200, 'one is cancelled');
  // One is being finished right now (the gateway is slow about the create).
  const slow = holdCalls(t.gw, (path, method) => path === GW_ACCOUNTS && method === 'POST');
  const running = t.finish(m.cookie, { flow_id: atWork.body.flow_id, code: 'code-2' });
  await until(() => slow.waiting() === 1, 'the create call');
  same(ids(await within(t.pending(m.cookie), 'pending')), [open.body.flow_id], 'only the untouched link is left');
  slow.open();
  same((await running).status, 200, 'the slow finish goes through');
  same(ids(await t.pending(m.cookie)), [open.body.flow_id], 'still only that one');
});

test('a link is finished after a reload with nothing but what pending returned', async () => {
  for (const who of ['member', 'admin'] as const) {
    const t = world();
    const session = async () => (who === 'admin' ? await t.admin() : (await t.login('member@example.com', 'pw-member')).cookie);
    if (who === 'member') await t.member();
    const before = await session();
    const started = await t.start(before, { template_account_id: 10, proxy: PROXY });
    same(started.status, 200, `${who}: the link`);

    // The page is reloaded (here even with a new login): the flow id is gone from the browser.
    const after = await session();
    const [flow] = (await t.pending(after)).body.flows as Listed[];
    same([flow.flow_id, flow.auth_url, flow.proxy], [started.body.flow_id, started.body.auth_url, PROXY_LABEL], `${who}: the same link again`);
    const done = await t.finish(after, { flow_id: flow.flow_id, code: CODE });
    same(done.status, 200, `${who}: finished with flow id and code alone`);
    same(done.body.account.id, 1000, `${who}: the account`);
    same(t.gw.accounts.at(-1)!.proxy_id, 500, `${who}: with the proxy the link was made with`);
    same((await t.pending(after)).body, { flows: [] }, `${who}: nothing pending any more`);
  }
});

test('cancel ends the caller\'s own pending link, once, and nothing else', async () => {
  const t = world();
  const a = await t.member();
  const b = await t.member('other@example.com', 'pw-other');
  const admin = await t.admin();
  const mine = await t.start(a.cookie);
  const flow_id = mine.body.flow_id;
  const over = { error: MSG_FLOW_OVER, flow_ended: true };
  const gatewayCalls = t.gw.calls.length;

  same((await t.cancel(undefined, flow_id)).status, 401, 'not without a session');
  // Not somebody else's, not one that does not exist.
  for (const [who, cookie] of [['another member', b.cookie], ['an admin', admin]] as const) {
    const r = await t.cancel(cookie, flow_id);
    same([r.status, r.body], [400, over], `${who} cannot cancel it`);
  }
  const unknown = await t.cancel(a.cookie, crypto.randomUUID());
  same([unknown.status, unknown.body], [400, over], 'an unknown flow');
  // A request that names no flow is a bad request, not an ended flow.
  for (const body of [{}, { flow_id: 7 }, { flow_id: '' }, { flow_id: 'x'.repeat(65) }]) {
    const r = await t.call('POST', CANCEL, { cookie: a.cookie, body });
    same([r.status, r.body], [400, { error: '请求格式无效' }], `bad request ${JSON.stringify(body).slice(0, 30)}`);
  }
  same(t.flow(flow_id).state, 'pending', 'none of that touched the flow');
  same(t.audits('oauth.cancel'), [], 'and nothing was audited');

  // Its owner cancels it.
  const ok = await t.cancel(a.cookie, flow_id);
  same([ok.status, ok.body], [200, { ok: true }], 'cancelled');
  same(t.flow(flow_id).state, 'canceled', 'the state');
  same(t.audits('oauth.cancel'), [{ actor: 'member@example.com', flow_id, member_id: a.id }], 'the audit row');
  same((await t.pending(a.cookie)).body, { flows: [] }, 'gone from pending');
  same(t.gw.calls.length, gatewayCalls, 'the gateway is not involved');

  // Twice is once too many, and the code is worth nothing now.
  const again = await t.cancel(a.cookie, flow_id);
  same([again.status, again.body], [400, over], 'a second cancel');
  const late = await t.finish(a.cookie, { flow_id, code: CODE });
  same([late.status, late.body], [400, { error: MSG_REGENERATE, flow_ended: true }], 'finish after cancel');
  same(t.gwCalls('POST', GW_EXCHANGE).length, 0, 'the code went nowhere');
  same(t.flow(flow_id).state, 'canceled', 'still cancelled');
  same(t.audits('oauth.cancel').length, 1, 'one audit row');

  // An admin's own link, and a member's whose permission has been withdrawn meanwhile.
  const adminFlow = await t.start(admin, { template_account_id: 10 });
  same((await t.cancel(a.cookie, adminFlow.body.flow_id)).status, 400, 'a member cannot cancel an admin\'s');
  t.gw.users.push({ id: 4, email: 'boss2@example.com', password: 'pw-admin2', role: 'admin' });
  const admin2 = (await t.login('boss2@example.com', 'pw-admin2')).cookie;
  same((await t.cancel(admin2, adminFlow.body.flow_id)).status, 400, 'nor can another admin');
  same(t.flow(adminFlow.body.flow_id).state, 'pending', 'it is still pending');
  same((await t.cancel(admin, adminFlow.body.flow_id)).body, { ok: true }, 'the admin who started it can');
  const left = await t.start(b.cookie);
  t.sql.prepare('UPDATE members SET can_add_accounts = 0 WHERE id = ?').run(b.id);
  same((await t.cancel(b.cookie, left.body.flow_id)).body, { ok: true }, 'cancelling needs no permission');
});

test('a link that is used, being used or over cannot be cancelled', async () => {
  const t = world();
  const m = await t.member();
  t.gw.oauthCodes['code-2'] = tokens('uuid-2', 'two@claude.test', 2);
  const over = { error: MSG_FLOW_OVER, flow_ended: true };

  const done = await t.start(m.cookie);
  same((await t.finish(m.cookie, { flow_id: done.body.flow_id, code: CODE })).status, 200, 'finished');
  same((await t.cancel(m.cookie, done.body.flow_id)).body, over, 'a finished flow');
  same([t.flow(done.body.flow_id).state, t.flow(done.body.flow_id).account_id], ['done', 1000], 'it stays done');

  const failed = await t.start(m.cookie);
  same((await t.finish(m.cookie, { flow_id: failed.body.flow_id, code: 'wrong' })).status, 400, 'failed');
  same((await t.cancel(m.cookie, failed.body.flow_id)).body, over, 'a failed flow');
  same(t.flow(failed.body.flow_id).state, 'failed', 'it stays failed');

  // While a finish is at work the flow is not pending any more: cancel is refused and the finish goes through.
  const busy = await t.start(m.cookie);
  const slow = holdCalls(t.gw, (path, method) => path === GW_ACCOUNTS && method === 'POST');
  const running = t.finish(m.cookie, { flow_id: busy.body.flow_id, code: 'code-2' });
  await until(() => slow.waiting() === 1, 'the create call');
  same((await within(t.cancel(m.cookie, busy.body.flow_id), 'cancel')).body, over, 'a flow that is being finished');
  slow.open();
  same((await running).status, 200, 'that finish is not disturbed');
  same(t.flow(busy.body.flow_id).state, 'done', 'and ends as done');
  same(t.audits('oauth.cancel'), [], 'nothing was cancelled');
});
