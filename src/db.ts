// D1 access. All timestamps are Unix milliseconds.

import type { Role } from './session.ts';

export type MemberRecord = {
  id: number;
  email: string;
  note: string;
  enabled: number;
  gateway_user_id: number | null;
  last_login_at: number | null;
  can_add_accounts: number;
  add_template_account_id: number | null;
  add_concurrency: number;
};

// How an account got into a member's list: assigned by an admin, or added by the member through OAuth.
export type AccountOrigin = 'assigned' | 'authorized';

export type Member = {
  id: number;
  email: string;
  note: string;
  enabled: boolean;
  bound: boolean; // a gateway user id is bound; additive to the contract's Member
  last_login_at: number | null;
  account_ids: number[];
  can_add_accounts: boolean;
  add_template_account_id: number | null;
  add_concurrency: number; // concurrency of the accounts this member adds
  authorized_account_ids: number[]; // the subset of account_ids the member added themselves
};

export type SessionRecord = { id: string; uid: number; email: string; role: Role; expires_at: number; revoked: number };

// A claimed OAuth flow. gateway_session_id never leaves the Worker.
export type OauthFlow = {
  id: string;
  uid: number;
  email: string;
  member_id: number | null;
  gateway_session_id: string;
  template_account_id: number;
  proxy_id: number | null;
  concurrency: number | null; // decided at start; null on a flow started before that was so
  created_at: number;
  expires_at: number;
};

// What finish finds when a flow could not be claimed: the row as the claim saw it (read in the
// same transaction), or null when this user has no such flow.
export type FlowLook = {
  state: string;
  account_id: number | null;
  claimed_at: number | null;
  expires_at: number;
  template_account_id: number;
};

// A link that was issued and can still be used, as its owner is shown it again after a reload.
export type PendingFlow = { id: string; auth_url: string; expires_at: number; created_at: number; proxy_label: string | null };

export const LOGIN_WINDOW_MS = 15 * 60 * 1000;
export const MAX_ATTEMPTS_PER_IP = 10;
export const MAX_ATTEMPTS_PER_EMAIL = 10;
export const MAX_ASSIGNED_ACCOUNTS = 1000;
export const MAX_AUTHORIZED_ACCOUNTS = 50;
export const OAUTH_START_WINDOW_MS = 60 * 60 * 1000;
export const MAX_OAUTH_STARTS = 10; // links issued per user per window
// Starts and proxy tests that reached the gateway, per user per window, failed ones included.
export const MAX_OAUTH_START_ATTEMPTS = 60;
export const OAUTH_RESERVATION_MS = 2 * 60 * 1000; // a slot whose start never ended stops counting after this
export const OAUTH_FLOW_TTL_MS = 25 * 60 * 1000; // inside the 30 minutes the gateway keeps its session
export const OAUTH_FLOW_KEEP_MS = 7 * 24 * 60 * 60 * 1000;
// How long a claimed ('exchanging') flow counts as running. A finish normally ends well inside
// this; one that is still 'exchanging' afterwards died on the way and holds nothing any more.
export const OAUTH_CLAIM_ACTIVE_MS = 3 * 60 * 1000;
// How long after a finish for some Claude account a later one does not trust an account list it
// read early: the gateway may have completed the earlier create only afterwards.
export const OAUTH_RECENT_FINISH_MS = 10 * 60 * 1000;

const MEMBER_COLS = 'id, email, note, enabled, gateway_user_id, last_login_at, can_add_accounts, add_template_account_id, add_concurrency';
const FLOW_COLS = 'id, uid, email, member_id, gateway_session_id, template_account_id, proxy_id, concurrency, created_at, expires_at';

export class Db {
  constructor(private readonly d1: D1Database) {}

  memberByEmail(email: string): Promise<MemberRecord | null> {
    return this.d1.prepare(`SELECT ${MEMBER_COLS} FROM members WHERE email = ?`).bind(email).first<MemberRecord>();
  }

  memberById(id: number): Promise<MemberRecord | null> {
    return this.d1.prepare(`SELECT ${MEMBER_COLS} FROM members WHERE id = ?`).bind(id).first<MemberRecord>();
  }

  // The member's account ids in ascending order, each with how it got there.
  async accountOrigins(memberId: number): Promise<Map<number, AccountOrigin>> {
    const { results } = await this.d1
      .prepare('SELECT account_id, source FROM member_accounts WHERE member_id = ? ORDER BY account_id')
      .bind(memberId)
      .all<{ account_id: number; source: string }>();
    return new Map(results.map((r) => [r.account_id, toOrigin(r.source)]));
  }

  async member(id: number): Promise<Member | null> {
    const m = await this.memberById(id);
    return m ? toMember(m, await this.accountOrigins(id)) : null;
  }

  async listMembers(): Promise<Member[]> {
    const [members, links] = await this.d1.batch<Record<string, unknown>>([
      this.d1.prepare(`SELECT ${MEMBER_COLS} FROM members ORDER BY id`),
      this.d1.prepare('SELECT member_id, account_id, source FROM member_accounts ORDER BY account_id'),
    ]);
    const byMember = new Map<number, Map<number, AccountOrigin>>();
    for (const l of links.results as { member_id: number; account_id: number; source: string }[]) {
      const map = byMember.get(l.member_id) ?? new Map<number, AccountOrigin>();
      map.set(l.account_id, toOrigin(l.source));
      byMember.set(l.member_id, map);
    }
    return (members.results as MemberRecord[]).map((m) => toMember(m, byMember.get(m.id) ?? new Map()));
  }

  async createMember(email: string, note: string, now: number): Promise<Member> {
    const m = await this.d1
      .prepare(`INSERT INTO members (email, note, enabled, created_at, updated_at) VALUES (?, ?, 1, ?, ?) RETURNING ${MEMBER_COLS}`)
      .bind(email, note, now, now)
      .first<MemberRecord>();
    return toMember(m!, new Map());
  }

  // undefined leaves a field as it is; addTemplateAccountId: null clears the template.
  async updateMember(
    id: number,
    patch: {
      note?: string;
      enabled?: boolean;
      resetBinding?: boolean;
      canAddAccounts?: boolean;
      addTemplateAccountId?: number | null;
      addConcurrency?: number;
    },
    now: number,
  ): Promise<void> {
    const flag = (v: boolean | undefined) => (v === undefined ? null : v ? 1 : 0);
    await this.d1
      .prepare(
        `UPDATE members SET note = COALESCE(?, note), enabled = COALESCE(?, enabled),
           gateway_user_id = CASE WHEN ? THEN NULL ELSE gateway_user_id END,
           can_add_accounts = COALESCE(?, can_add_accounts),
           add_template_account_id = CASE WHEN ? THEN ? ELSE add_template_account_id END,
           add_concurrency = COALESCE(?, add_concurrency),
           updated_at = ? WHERE id = ?`,
      )
      .bind(
        patch.note ?? null,
        flag(patch.enabled),
        patch.resetBinding ? 1 : 0,
        flag(patch.canAddAccounts),
        patch.addTemplateAccountId === undefined ? 0 : 1,
        patch.addTemplateAccountId ?? null,
        patch.addConcurrency ?? null,
        now,
        id,
      )
      .run();
  }

  async deleteMember(id: number): Promise<void> {
    // Explicit child delete: don't depend on foreign-key enforcement being on.
    await this.d1.batch([
      this.d1.prepare('DELETE FROM member_accounts WHERE member_id = ?').bind(id),
      this.d1.prepare('DELETE FROM members WHERE id = ?').bind(id),
    ]);
  }

  // One batch = one transaction, so the set is never seen half-replaced. Rows that stay keep
  // their source (and created_at); only the rows that left the set are deleted and only the new
  // ones are inserted, as 'assigned'. The ids travel as one JSON parameter expanded by json_each,
  // which keeps each statement under D1's 100-parameter limit whatever the size of the set.
  async replaceAccounts(memberId: number, ids: number[], now: number): Promise<void> {
    const list = JSON.stringify(ids);
    await this.d1.batch([
      this.d1
        .prepare('DELETE FROM member_accounts WHERE member_id = ? AND account_id NOT IN (SELECT value FROM json_each(?))')
        .bind(memberId, list),
      this.d1
        .prepare(
          `INSERT OR IGNORE INTO member_accounts (member_id, account_id, created_at, source)
           SELECT ?, value, ?, 'assigned' FROM json_each(?)`,
        )
        .bind(memberId, now, list),
      this.d1.prepare('UPDATE members SET updated_at = ? WHERE id = ?').bind(now, memberId),
    ]);
  }

  async authorizedCount(memberId: number): Promise<number> {
    const row = await this.d1
      .prepare("SELECT COUNT(*) AS n FROM member_accounts WHERE member_id = ? AND source = 'authorized'")
      .bind(memberId)
      .first<{ n: number }>();
    return row?.n ?? 0;
  }

  // Step 1 of a start: before the gateway is called, the attempt is written down and a slot for
  // the link is taken. Both are inserted and counted in one transaction (like beginAttempt), so
  // parallel starts cannot all slip under a limit. Two counts come back, each including this start:
  // `attempts`, every start of this user in the window that went this far, failed ones included,
  // and `issued`, the links issued plus the slots of starts still under way. Until
  // activateOauthFlow the slot has no gateway session and is 'failed', i.e. unusable by finish;
  // a slot whose start never came back (the Worker was cut off) is dropped after OAUTH_RESERVATION_MS.
  async reserveOauthFlow(
    f: { id: string; uid: number; email: string; memberId: number | null; templateAccountId: number; concurrency: number },
    now: number,
  ): Promise<{ attemptId: number; attempts: number; issued: number }> {
    const since = now - OAUTH_START_WINDOW_MS;
    const [, , , attempt, , attempts, issued] = await this.d1.batch<Record<string, number>>([
      this.d1.prepare('DELETE FROM oauth_flows WHERE created_at < ?').bind(now - OAUTH_FLOW_KEEP_MS),
      this.d1.prepare("DELETE FROM oauth_flows WHERE gateway_session_id = '' AND created_at < ?").bind(now - OAUTH_RESERVATION_MS),
      this.d1.prepare('DELETE FROM oauth_start_attempts WHERE at <= ?').bind(since),
      this.d1.prepare('INSERT INTO oauth_start_attempts (uid, at) VALUES (?, ?) RETURNING id').bind(f.uid, now),
      this.d1
        .prepare(
          `INSERT INTO oauth_flows (id, uid, email, member_id, gateway_session_id, template_account_id, concurrency, state, created_at, expires_at)
           VALUES (?, ?, ?, ?, '', ?, ?, 'failed', ?, ?)`,
        )
        .bind(f.id, f.uid, f.email, f.memberId, f.templateAccountId, f.concurrency, now, now + OAUTH_FLOW_TTL_MS),
      this.d1.prepare('SELECT COUNT(*) AS n FROM oauth_start_attempts WHERE uid = ? AND at > ?').bind(f.uid, since),
      this.d1.prepare('SELECT COUNT(*) AS n FROM oauth_flows WHERE uid = ? AND created_at > ?').bind(f.uid, since),
    ]);
    return { attemptId: attempt.results[0].id, attempts: attempts.results[0].n, issued: issued.results[0].n };
  }

  // Step 2 of a start: the gateway issued a link, the flow becomes usable. The link and the
  // proxy's label (never its credentials) are kept so the flow can be shown again after a reload.
  // False when the slot is not there any more (it was dropped as abandoned): the link must then
  // not be handed out.
  async activateOauthFlow(
    id: string,
    link: { gatewaySessionId: string; authUrl: string; proxyId: number | null; proxyLabel: string | null },
  ): Promise<boolean> {
    const row = await this.d1
      .prepare(
        `UPDATE oauth_flows SET gateway_session_id = ?, proxy_id = ?, auth_url = ?, proxy_label = ?, state = 'pending'
         WHERE id = ? AND gateway_session_id = '' RETURNING id`,
      )
      .bind(link.gatewaySessionId, link.proxyId, link.authUrl, link.proxyLabel, id)
      .first<{ id: string }>();
    return row !== null;
  }

  // While a start is under way its slot already names the gateway proxy it is going to use, so
  // that nobody else takes that proxy record for unused and deletes it (see proxyNeeded).
  async noteProxyOfSlot(id: string, proxyId: number): Promise<void> {
    await this.d1.prepare("UPDATE oauth_flows SET proxy_id = ? WHERE id = ? AND gateway_session_id = ''").bind(proxyId, id).run();
  }

  // Whether a flow other than `exceptFlow` may still use this gateway proxy: a start under way,
  // a link that is still valid, or a finish at work. (Accounts that use it are the gateway's to know.)
  async proxyNeeded(proxyId: number, exceptFlow: string | null, now: number): Promise<boolean> {
    const row = await this.d1
      .prepare(
        `SELECT id FROM oauth_flows
         WHERE proxy_id = ? AND id IS NOT ?
           AND (gateway_session_id = '' OR state = 'exchanging' OR (state = 'pending' AND expires_at > ?)) LIMIT 1`,
      )
      .bind(proxyId, exceptFlow, now)
      .first<{ id: string }>();
    return row !== null;
  }

  // The caller's own links that can still be finished, newest first. `member` is the member row of
  // the session (null for an admin); a member's links made with another template than the member
  // has now are void and left out, as finish would refuse them.
  async pendingOauthFlows(uid: number, member: { id: number; templateId: number | null } | null, now: number): Promise<PendingFlow[]> {
    const own = "uid = ? AND state = 'pending' AND expires_at > ? AND auth_url IS NOT NULL AND gateway_session_id != ''";
    const cols = 'id, auth_url, expires_at, created_at, proxy_label';
    const order = 'ORDER BY created_at DESC, id LIMIT 20';
    const query = member
      ? this.d1
          .prepare(`SELECT ${cols} FROM oauth_flows WHERE ${own} AND member_id = ? AND template_account_id = ? ${order}`)
          .bind(uid, now, member.id, member.templateId)
      : this.d1.prepare(`SELECT ${cols} FROM oauth_flows WHERE ${own} AND member_id IS NULL ${order}`).bind(uid, now);
    return (await query.all<PendingFlow>()).results;
  }

  // One statement, so a link cannot be cancelled and claimed by finish at the same time: of the
  // two, whichever comes first finds it 'pending'. Only the caller's own flow is touched.
  async cancelOauthFlow(id: string, uid: number, memberId: number | null): Promise<boolean> {
    const row = await this.d1
      .prepare("UPDATE oauth_flows SET state = 'canceled' WHERE id = ? AND uid = ? AND member_id IS ? AND state = 'pending' RETURNING id")
      .bind(id, uid, memberId)
      .first<{ id: string }>();
    return row !== null;
  }

  // A proxy test counts against the same hourly budget of attempts as a start (see
  // reserveOauthFlow); it takes no slot, as it issues no link. Returns the attempts in the window,
  // this one included.
  async beginOauthAttempt(uid: number, now: number): Promise<{ attemptId: number; attempts: number }> {
    const since = now - OAUTH_START_WINDOW_MS;
    const [, attempt, attempts] = await this.d1.batch<Record<string, number>>([
      this.d1.prepare('DELETE FROM oauth_start_attempts WHERE at <= ?').bind(since),
      this.d1.prepare('INSERT INTO oauth_start_attempts (uid, at) VALUES (?, ?) RETURNING id').bind(uid, now),
      this.d1.prepare('SELECT COUNT(*) AS n FROM oauth_start_attempts WHERE uid = ? AND at > ?').bind(uid, since),
    ]);
    return { attemptId: attempt.results[0].id, attempts: attempts.results[0].n };
  }

  // An attempt refused for being over the budget is not counted, so asking again does not prolong the wait.
  async forgetOauthAttempt(attemptId: number): Promise<void> {
    await this.d1.prepare('DELETE FROM oauth_start_attempts WHERE id = ?').bind(attemptId).run();
  }

  // Gives the slot back when a start did not produce a link. The attempt stays counted, unless
  // `forgetAttempt` names it: a start refused for being over a limit must not extend the wait.
  async releaseOauthFlow(id: string, forgetAttempt: number | null = null): Promise<void> {
    const release = this.d1.prepare("DELETE FROM oauth_flows WHERE id = ? AND gateway_session_id = ''").bind(id);
    if (forgetAttempt === null) {
      await release.run();
      return;
    }
    await this.d1.batch([release, this.d1.prepare('DELETE FROM oauth_start_attempts WHERE id = ?').bind(forgetAttempt)]);
  }

  // Atomic claim: of any number of concurrent submits only one gets the row. The flow must be
  // pending, not expired, and started by this gateway user as this member row (`member` is null
  // for an admin). For a member the same statement also requires that
  // - the link was made with the template the member has now (another template makes it void), and
  // - there is room under the cap: accounts the member added + the member's other flows that are
  //   being finished right now < MAX_AUTHORIZED_ACCOUNTS. So parallel finishes cannot exceed it.
  // When nothing was claimed, `seen` is the row as this statement saw it (same transaction), from
  // which the caller tells why.
  async claimOauthFlow(
    id: string,
    uid: number,
    member: { id: number; templateId: number | null } | null,
    now: number,
  ): Promise<{ flow: OauthFlow | null; seen: FlowLook | null }> {
    const own = "UPDATE oauth_flows SET state = 'exchanging', claimed_at = ? WHERE id = ? AND uid = ? AND state = 'pending' AND expires_at > ?";
    const claim = member
      ? this.d1
          .prepare(
            `${own} AND member_id = ? AND template_account_id = ?
               AND (SELECT COUNT(*) FROM member_accounts WHERE member_id = ? AND source = 'authorized')
                 + (SELECT COUNT(*) FROM oauth_flows o
                    WHERE o.member_id = ? AND o.id != ? AND o.state = 'exchanging' AND o.claimed_at > ?) < ?
             RETURNING ${FLOW_COLS}`,
          )
          .bind(now, id, uid, now, member.id, member.templateId, member.id, member.id, id, now - OAUTH_CLAIM_ACTIVE_MS, MAX_AUTHORIZED_ACCOUNTS)
      : this.d1.prepare(`${own} AND member_id IS NULL RETURNING ${FLOW_COLS}`).bind(now, id, uid, now);
    const [claimed, look] = await this.d1.batch<Record<string, unknown>>([
      claim,
      this.d1
        .prepare('SELECT state, account_id, claimed_at, expires_at, template_account_id FROM oauth_flows WHERE id = ? AND uid = ? AND member_id IS ?')
        .bind(id, uid, member?.id ?? null),
    ]);
    return { flow: (claimed.results[0] as OauthFlow | undefined) ?? null, seen: (look.results[0] as FlowLook | undefined) ?? null };
  }

  // One finish per Claude account at a time. Sets the flow's identity, unless another flow with
  // the same identity is being finished right now; one statement, so of two that arrive together
  // only one gets `locked`. The hold ends by itself when the flow becomes done or failed.
  // `recent`: another flow for the same Claude account was claimed a short while ago and is over.
  // Its account may have appeared on the gateway only after this flow read the account list.
  async lockOauthIdentity(id: string, identity: string, now: number): Promise<{ locked: boolean; recent: boolean }> {
    const [lock, others] = await this.d1.batch<Record<string, unknown>>([
      this.d1
        .prepare(
          `UPDATE oauth_flows SET identity = ?
           WHERE id = ? AND NOT EXISTS (
             SELECT 1 FROM oauth_flows o WHERE o.identity = ? AND o.id != ? AND o.state = 'exchanging' AND o.claimed_at > ?)
           RETURNING id`,
        )
        .bind(identity, id, identity, id, now - OAUTH_CLAIM_ACTIVE_MS),
      this.d1
        .prepare('SELECT COUNT(*) AS n FROM oauth_flows WHERE identity = ? AND id != ? AND claimed_at > ?')
        .bind(identity, id, now - OAUTH_RECENT_FINISH_MS),
    ]);
    return { locked: lock.results.length > 0, recent: Number(others.results[0]?.n) > 0 };
  }

  // An earlier flow of the same user (and member row) that may have created an account without
  // getting as far as recording it: it failed or never ended, and no account is recorded for it.
  async unrecordedFlow(id: string, uid: number, memberId: number | null, notId: string): Promise<boolean> {
    const row = await this.d1
      .prepare(
        `SELECT id FROM oauth_flows
         WHERE id = ? AND id != ? AND uid = ? AND member_id IS ? AND state IN ('failed', 'exchanging') AND account_id IS NULL`,
      )
      .bind(id, notId, uid, memberId)
      .first<{ id: string }>();
    return row !== null;
  }

  // False when the flow was not in progress any more (already done or failed).
  async failOauthFlow(id: string): Promise<boolean> {
    const row = await this.d1
      .prepare("UPDATE oauth_flows SET state = 'failed' WHERE id = ? AND state = 'exchanging' RETURNING id")
      .bind(id)
      .first<{ id: string }>();
    return row !== null;
  }

  // The account exists on the gateway: link it to the member (when a member started the flow and
  // the member row still exists) and close the flow, in one transaction. `adoptedFrom` is the
  // earlier flow that had created this account (see unrecordedFlow); it gets the account id too,
  // so the same account is not taken over a second time.
  async completeOauthFlow(id: string, memberId: number | null, accountId: number, now: number, adoptedFrom: string | null = null): Promise<void> {
    const statements = [this.d1.prepare("UPDATE oauth_flows SET state = 'done', account_id = ? WHERE id = ?").bind(accountId, id)];
    if (memberId !== null) {
      statements.unshift(
        this.d1
          .prepare(
            `INSERT OR IGNORE INTO member_accounts (member_id, account_id, created_at, source)
             SELECT id, ?, ?, 'authorized' FROM members WHERE id = ?`,
          )
          .bind(accountId, now, memberId),
      );
    }
    if (adoptedFrom !== null) {
      statements.push(this.d1.prepare('UPDATE oauth_flows SET account_id = ? WHERE id = ? AND account_id IS NULL').bind(accountId, adoptedFrom));
    }
    await this.d1.batch(statements);
  }

  // Binds the gateway user on first login only. The IS NULL guard makes two concurrent first
  // logins from different gateway users race safely: only one can win.
  async bindAndRecordLogin(id: number, gatewayUserId: number, now: number): Promise<boolean> {
    const row = await this.d1
      .prepare(
        `UPDATE members SET gateway_user_id = COALESCE(gateway_user_id, ?), last_login_at = ?
         WHERE id = ? AND (gateway_user_id IS NULL OR gateway_user_id = ?) RETURNING id`,
      )
      .bind(gatewayUserId, now, id, gatewayUserId)
      .first<{ id: number }>();
    return row !== null;
  }

  async audit(actor: string, action: string, detail: unknown, now: number): Promise<void> {
    await this.d1
      .prepare('INSERT INTO audit_log (at, actor_email, action, detail) VALUES (?, ?, ?, ?)')
      .bind(now, actor, action, typeof detail === 'string' ? detail : JSON.stringify(detail))
      .run();
  }

  // Inserts the attempt and counts in one transaction, so each of N parallel attempts sees
  // every attempt committed before it, including its own.
  async beginAttempt(ip: string, email: string, now: number): Promise<{ id: number; byIp: number; byEmail: number }> {
    const since = now - LOGIN_WINDOW_MS;
    const [, ins, ipCount, emailCount] = await this.d1.batch<Record<string, number>>([
      this.d1.prepare('DELETE FROM login_attempts WHERE at <= ?').bind(since),
      this.d1.prepare('INSERT INTO login_attempts (ip, email, at) VALUES (?, ?, ?) RETURNING id').bind(ip, email, now),
      this.d1.prepare('SELECT COUNT(*) AS n FROM login_attempts WHERE ip = ? AND at > ?').bind(ip, since),
      this.d1.prepare('SELECT COUNT(*) AS n FROM login_attempts WHERE email = ? AND at > ?').bind(email, since),
    ]);
    return { id: ins.results[0].id, byIp: ipCount.results[0].n, byEmail: emailCount.results[0].n };
  }

  async forgetAttempt(id: number): Promise<void> {
    await this.d1.prepare('DELETE FROM login_attempts WHERE id = ?').bind(id).run();
  }

  async createSession(s: { id: string; uid: number; email: string; role: Role }, now: number, expiresAt: number): Promise<void> {
    await this.d1.batch([
      this.d1.prepare('DELETE FROM sessions WHERE expires_at <= ?').bind(now),
      this.d1
        .prepare('INSERT INTO sessions (id, uid, email, role, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?)')
        .bind(s.id, s.uid, s.email, s.role, now, expiresAt),
    ]);
  }

  session(id: string): Promise<SessionRecord | null> {
    return this.d1
      .prepare('SELECT id, uid, email, role, expires_at, revoked FROM sessions WHERE id = ?')
      .bind(id)
      .first<SessionRecord>();
  }

  async revokeSession(id: string): Promise<void> {
    await this.d1.prepare('UPDATE sessions SET revoked = 1 WHERE id = ?').bind(id).run();
  }

  async revokeMemberSessions(email: string): Promise<void> {
    await this.d1.prepare("UPDATE sessions SET revoked = 1 WHERE email = ? COLLATE NOCASE AND role = 'member'").bind(email).run();
  }
}

const toOrigin = (source: string): AccountOrigin => (source === 'authorized' ? 'authorized' : 'assigned');

function toMember(m: MemberRecord, accounts: Map<number, AccountOrigin>): Member {
  return {
    id: m.id,
    email: m.email,
    note: m.note,
    enabled: m.enabled === 1,
    bound: m.gateway_user_id !== null,
    last_login_at: m.last_login_at,
    account_ids: [...accounts.keys()],
    can_add_accounts: m.can_add_accounts === 1,
    add_template_account_id: m.add_template_account_id,
    add_concurrency: m.add_concurrency,
    authorized_account_ids: [...accounts].filter(([, origin]) => origin === 'authorized').map(([id]) => id),
  };
}
