// D1 access. All timestamps are Unix milliseconds.

import type { Role } from './session.ts';

export type MemberRecord = {
  id: number;
  email: string;
  note: string;
  enabled: number;
  gateway_user_id: number | null;
  last_login_at: number | null;
};

export type Member = {
  id: number;
  email: string;
  note: string;
  enabled: boolean;
  bound: boolean; // a gateway user id is bound; additive to the contract's Member
  last_login_at: number | null;
  account_ids: number[];
};

export type SessionRecord = { id: string; uid: number; email: string; role: Role; expires_at: number; revoked: number };

export const LOGIN_WINDOW_MS = 15 * 60 * 1000;
export const MAX_ATTEMPTS_PER_IP = 10;
export const MAX_ATTEMPTS_PER_EMAIL = 10;
export const MAX_ASSIGNED_ACCOUNTS = 1000;

const MEMBER_COLS = 'id, email, note, enabled, gateway_user_id, last_login_at';
// 3 bound values per row keeps each statement under D1's 100-parameter limit.
const INSERT_ROWS_PER_STATEMENT = 30;

export class Db {
  constructor(private readonly d1: D1Database) {}

  memberByEmail(email: string): Promise<MemberRecord | null> {
    return this.d1.prepare(`SELECT ${MEMBER_COLS} FROM members WHERE email = ?`).bind(email).first<MemberRecord>();
  }

  memberById(id: number): Promise<MemberRecord | null> {
    return this.d1.prepare(`SELECT ${MEMBER_COLS} FROM members WHERE id = ?`).bind(id).first<MemberRecord>();
  }

  async accountIds(memberId: number): Promise<number[]> {
    const { results } = await this.d1
      .prepare('SELECT account_id FROM member_accounts WHERE member_id = ? ORDER BY account_id')
      .bind(memberId)
      .all<{ account_id: number }>();
    return results.map((r) => r.account_id);
  }

  async member(id: number): Promise<Member | null> {
    const m = await this.memberById(id);
    return m ? toMember(m, await this.accountIds(id)) : null;
  }

  async listMembers(): Promise<Member[]> {
    const [members, links] = await this.d1.batch<Record<string, unknown>>([
      this.d1.prepare(`SELECT ${MEMBER_COLS} FROM members ORDER BY id`),
      this.d1.prepare('SELECT member_id, account_id FROM member_accounts ORDER BY account_id'),
    ]);
    const byMember = new Map<number, number[]>();
    for (const l of links.results as { member_id: number; account_id: number }[]) {
      const list = byMember.get(l.member_id) ?? [];
      list.push(l.account_id);
      byMember.set(l.member_id, list);
    }
    return (members.results as MemberRecord[]).map((m) => toMember(m, byMember.get(m.id) ?? []));
  }

  async createMember(email: string, note: string, now: number): Promise<Member> {
    const m = await this.d1
      .prepare(`INSERT INTO members (email, note, enabled, created_at, updated_at) VALUES (?, ?, 1, ?, ?) RETURNING ${MEMBER_COLS}`)
      .bind(email, note, now, now)
      .first<MemberRecord>();
    return toMember(m!, []);
  }

  async updateMember(id: number, patch: { note?: string; enabled?: boolean; resetBinding?: boolean }, now: number): Promise<void> {
    await this.d1
      .prepare(
        `UPDATE members SET note = COALESCE(?, note), enabled = COALESCE(?, enabled),
           gateway_user_id = CASE WHEN ? THEN NULL ELSE gateway_user_id END, updated_at = ? WHERE id = ?`,
      )
      .bind(patch.note ?? null, patch.enabled === undefined ? null : patch.enabled ? 1 : 0, patch.resetBinding ? 1 : 0, now, id)
      .run();
  }

  async deleteMember(id: number): Promise<void> {
    // Explicit child delete: don't depend on foreign-key enforcement being on.
    await this.d1.batch([
      this.d1.prepare('DELETE FROM member_accounts WHERE member_id = ?').bind(id),
      this.d1.prepare('DELETE FROM members WHERE id = ?').bind(id),
    ]);
  }

  // One batch = one transaction, so the set is never seen half-replaced.
  async replaceAccounts(memberId: number, ids: number[], now: number): Promise<void> {
    const inserts: D1PreparedStatement[] = [];
    for (let i = 0; i < ids.length; i += INSERT_ROWS_PER_STATEMENT) {
      const chunk = ids.slice(i, i + INSERT_ROWS_PER_STATEMENT);
      inserts.push(
        this.d1
          .prepare(`INSERT INTO member_accounts (member_id, account_id, created_at) VALUES ${chunk.map(() => '(?, ?, ?)').join(', ')}`)
          .bind(...chunk.flatMap((a) => [memberId, a, now])),
      );
    }
    await this.d1.batch([
      this.d1.prepare('DELETE FROM member_accounts WHERE member_id = ?').bind(memberId),
      ...inserts,
      this.d1.prepare('UPDATE members SET updated_at = ? WHERE id = ?').bind(now, memberId),
    ]);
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

function toMember(m: MemberRecord, accountIds: number[]): Member {
  return {
    id: m.id,
    email: m.email,
    note: m.note,
    enabled: m.enabled === 1,
    bound: m.gateway_user_id !== null,
    last_login_at: m.last_login_at,
    account_ids: accountIds,
  };
}
