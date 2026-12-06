// Adding an Anthropic account through the gateway's OAuth endpoints, for admins and for the
// members an admin has allowed. `start` gets the authorization link; `finish` exchanges the
// pasted code, copies the settings of the template account, creates the account on the gateway
// and links it to the member. The tokens, the pasted code and the gateway session id stay inside
// the Worker: they are never logged, never audited and never returned.
//
// The gateway can be slow (a call may take many seconds, or run into the timeout). So `finish`
// asks for what it needs at the same time rather than one after another, never creates an account
// it could not check for a duplicate, and writes the id of its flow into the account's notes: an
// account whose create call never answered, or whose link was never written, is found again by
// that id instead of being lost or created twice.

import { maskEmail, maskName, mergeAccount, type MergedAccount } from './accounts.ts';
import type { Authed, Ctx, Env } from './app.ts';
import {
  MAX_AUTHORIZED_ACCOUNTS,
  MAX_OAUTH_START_ATTEMPTS,
  MAX_OAUTH_STARTS,
  OAUTH_CLAIM_ACTIVE_MS,
  OAUTH_FLOW_TTL_MS,
  type FlowLook,
  type MemberRecord,
  type OauthFlow,
} from './db.ts';
import {
  GatewayError,
  MIXED_CHANNEL_WARNING,
  type GatewayAccount,
  type GatewayAccountDetail,
  type GatewayClient,
  type GatewayProxy,
  type GatewayRefusal,
  type OauthTokens,
} from './gateway.ts';
import { HttpError, json, readJson, MSG, type Router } from './http.ts';
import { parseProxy, proxyLabel, proxyName, sameProxy, type ProxySpec } from './proxy.ts';

export const OAUTH_GATEWAY_TIMEOUT_MS = 25_000;
const MAX_CODE_LENGTH = 2048;
const MAX_NAME_LENGTH = 64;
const LINK_WRITE_TRIES = 3;

// The settings a new account takes from its template. Nothing else of the template is copied.
const TEMPLATE_EXTRA_KEYS = [
  'base_rpm',
  'rpm_strategy',
  'rpm_sticky_buffer',
  'user_msg_queue_mode',
  'enable_tls_fingerprint',
  'tls_fingerprint_profile_id',
  'session_id_masking_enabled',
  'window_cost_limit',
  'window_cost_sticky_reserve',
  'max_sessions',
  'session_idle_timeout_minutes',
  'cache_ttl_override_enabled',
  'cache_ttl_override_target',
  'custom_base_url_enabled',
  'custom_base_url',
];
const TEMPLATE_CREDENTIAL_KEYS = ['model_mapping', 'intercept_warmup_requests', 'temp_unschedulable_enabled', 'temp_unschedulable_rules'];
const IDENTITY_KEYS = ['org_uuid', 'account_uuid', 'email_address'];

export const isAccountId = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) > 0;

// The gateway key for the OAuth and create calls. Those need a key with full access (the
// gateway's scoped keys cannot reach the OAuth endpoints). A separate GATEWAY_OAUTH_KEY wins when
// set. Otherwise GATEWAY_ADMIN_KEY is used, but only when ADMIN_KEY_FULL_ACCESS says that key was
// created with full access; a scoped key would only make every attempt fail at the gateway.
export const oauthKey = (env: Env): string =>
  env.GATEWAY_OAUTH_KEY || (env.ADMIN_KEY_FULL_ACCESS === 'true' ? env.GATEWAY_ADMIN_KEY : '') || '';

// Whether a session may add accounts. The feature needs a gateway key; a member also
// needs the permission and a template chosen by an admin. `member` is null for an admin.
export function canAddAccounts(env: Env, member: MemberRecord | null): boolean {
  if (!oauthKey(env)) return false;
  return member === null || (member.can_add_accounts === 1 && member.add_template_account_id !== null);
}

// Why an account cannot serve as a template, or null when it can. It must be an Anthropic OAuth
// account and sit in at least one group: the new account gets the template's groups, and an
// account without any would never be scheduled (or the gateway would put it in its default group).
export function templateProblem(a: GatewayAccountDetail | null): 'missing' | 'kind' | 'groups' | null {
  if (!a) return 'missing';
  if (a.platform !== 'anthropic' || a.type !== 'oauth') return 'kind';
  if (!Array.isArray(a.group_ids) || a.group_ids.length === 0) return 'groups';
  return null;
}

// The account when it can serve as a template, else null. Gateway trouble throws GatewayError.
export async function suitableTemplate(gw: GatewayClient, id: number): Promise<GatewayAccountDetail | null> {
  const a = await gw.account(id);
  return templateProblem(a) ? null : a;
}

// For the member settings: 503 without the key, 400 when the account cannot be a template.
export async function requireSuitableTemplate(ctx: Ctx, id: number): Promise<void> {
  if (!ctx.gwOauth) throw new HttpError(503, MSG.oauthDisabled);
  const problem = templateProblem(await ctx.gwOauth.account(id));
  if (problem) throw new HttpError(400, problem === 'groups' ? MSG.templateNoGroups : MSG.templateUnsuitable);
}

function pick(from: unknown, keys: string[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (!from || typeof from !== 'object') return out;
  for (const k of keys) {
    const v = (from as Record<string, unknown>)[k];
    if (v !== undefined) out[k] = v;
  }
  return out;
}

// The body of the gateway's create call: the token answer as credentials, the Claude account's
// identity in `extra`, and the template's settings around them. `proxyId` is the one the link
// was generated with, so all three gateway calls of a flow go through the same proxy.
export function buildAccountPayload(o: {
  name: string;
  notes: string;
  tokens: OauthTokens;
  template: GatewayAccountDetail;
  proxyId: number | null;
}): Record<string, unknown> {
  const t = o.template;
  const identity: Record<string, unknown> = {};
  for (const k of IDENTITY_KEYS) if (typeof o.tokens[k] === 'string' && o.tokens[k]) identity[k] = o.tokens[k];
  const payload: Record<string, unknown> = {
    name: o.name,
    notes: o.notes,
    platform: 'anthropic',
    type: 'oauth',
    credentials: { ...pick(t.credentials, TEMPLATE_CREDENTIAL_KEYS), ...o.tokens },
    extra: { ...pick(t.extra, TEMPLATE_EXTRA_KEYS), ...identity },
    group_ids: Array.isArray(t.group_ids) ? t.group_ids : [],
  };
  for (const k of ['concurrency', 'priority', 'rate_multiplier', 'load_factor'] as const) {
    if (typeof t[k] === 'number') payload[k] = t[k];
  }
  if (o.proxyId !== null) payload.proxy_id = o.proxyId;
  return payload;
}

// The notes of an account added here name the flow that created it (a flow id is not a secret).
export const accountNotes = (email: string, flowId: string) => `由 ${email} 通过扩展后台授权添加（流程 ${flowId}）`;
const FLOW_IN_NOTES = /（流程 ([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})）/;
export const flowOfNotes = (notes: unknown): string | null => (typeof notes === 'string' ? (FLOW_IN_NOTES.exec(notes)?.[1] ?? null) : null);

const lower = (v: unknown) => (typeof v === 'string' ? v.trim().toLowerCase() : '');

// One name for the Claude account behind a token answer, for "one finish per account at a time".
export function identityOf(tokens: OauthTokens): string | null {
  const uuid = lower(tokens.account_uuid);
  if (uuid) return `uuid:${uuid}`;
  const email = lower(tokens.email_address);
  return email ? `email:${email}` : null;
}

// Same Claude account? By `account_uuid`; when either side has none, by `email_address`
// (case-insensitive). On an existing account both sit in `extra`, sometimes in `credentials`.
export function isSameClaudeAccount(tokens: OauthTokens, existing: GatewayAccount): boolean {
  const uuid = lower(tokens.account_uuid);
  const email = lower(tokens.email_address);
  const otherUuid = lower(existing.extra?.account_uuid) || lower(existing.credentials?.account_uuid);
  const otherEmail = lower(existing.extra?.email_address) || lower(existing.credentials?.email_address);
  if (uuid && otherUuid) return uuid === otherUuid;
  return email !== '' && email === otherEmail;
}

const readAnthropicAccounts = async (gw: GatewayClient) =>
  (await gw.listAccounts({ platform: 'anthropic' })).filter((a) => (a.platform ?? 'anthropic') === 'anthropic');

// The gateway's Anthropic accounts, for the duplicate check. A list that cannot be read is asked
// for once more; when that fails too the error goes to the caller, which then creates nothing.
async function anthropicAccounts(gw: GatewayClient): Promise<GatewayAccount[]> {
  try {
    return await readAnthropicAccounts(gw);
  } catch (e) {
    if (!(e instanceof GatewayError)) throw e;
    console.error('oauth finish: account list not read, trying once more', e.detail);
    return readAnthropicAccounts(gw);
  }
}

// After a create whose outcome is not known: the account this flow created, if there is one.
async function accountOfFlow(gw: GatewayClient, flowId: string): Promise<GatewayAccount | null> {
  try {
    return (await readAnthropicAccounts(gw)).find((a) => flowOfNotes(a.notes) === flowId) ?? null;
  } catch (e) {
    if (!(e instanceof GatewayError)) throw e;
    console.error('oauth finish: could not look for the account after an unanswered create', e.detail);
    return null;
  }
}

type CreateAnswer = Awaited<ReturnType<GatewayClient['createAccount']>>;
const CREATE_STILL_RUNNING = new Set(['IDEMPOTENCY_IN_PROGRESS', 'IDEMPOTENCY_RETRY_BACKOFF']);
const MAX_CREATE_WAITS = 5;

// One create call. null: no answer came back (network error or timeout).
async function createOnce(gw: GatewayClient, payload: Record<string, unknown>, key: string): Promise<CreateAnswer | null> {
  try {
    return await gw.createAccount(payload, key);
  } catch (e) {
    if (!(e instanceof GatewayError)) throw e;
    console.error('oauth finish: create got no answer', e.detail);
    return null;
  }
}

// An answer that does not say whether the account exists: none at all, a 5xx, or "still running".
const createOutcomeUnknown = (a: CreateAnswer | null): boolean => a === null || (!a.ok && (a.status >= 500 || CREATE_STILL_RUNNING.has(a.reason)));

// The first call may have reached the gateway even when no answer came back (network error,
// timeout, 5xx). It is repeated once with the same Idempotency-Key, which cannot create a second
// account. On a slow gateway the repeat can arrive while the first call is still being worked
// on; the gateway says so, and the answer is then asked for again a few times rather than
// reporting a failure for an account that is about to exist.
async function createAccount(gw: GatewayClient, payload: Record<string, unknown>, retryDelayMs: number): Promise<CreateAnswer | null> {
  const key = crypto.randomUUID();
  const first = await createOnce(gw, payload, key);
  if (first && (first.ok || first.status < 500)) return first;
  if (first) console.error('oauth finish: create answered', first.status, '- retrying once');
  let again = await createOnce(gw, payload, key);
  for (let i = 0; i < MAX_CREATE_WAITS && again && !again.ok && CREATE_STILL_RUNNING.has(again.reason); i++) {
    await new Promise((r) => setTimeout(r, retryDelayMs));
    again = await createOnce(gw, payload, key);
  }
  return again;
}

const refusalDetail = (r: GatewayRefusal) => ({ gateway_status: r.status, gateway_reason: r.reason || undefined });
const ignore = () => {};

// A promise that reports instead of rejecting, so a result nobody waits for any more is no error.
type Outcome<T> = { ok: true; value: T } | { ok: false; error: unknown };
const outcome = <T>(p: Promise<T>): Promise<Outcome<T>> =>
  p.then(
    (value) => ({ ok: true as const, value }),
    (error) => ({ ok: false as const, error }),
  );

async function start(ctx: Ctx, { session, member }: Authed): Promise<Response> {
  const gw = ctx.gwOauth;
  if (!gw) throw new HttpError(503, MSG.oauthDisabled);
  if (!canAddAccounts(ctx.env, member)) throw new HttpError(403, MSG.oauthNotAllowed);

  // The proxy of the new account is chosen by whoever adds it, admin or member; it is checked
  // before anything else is done. A member's template is the one the admin chose: of a member's
  // body only `proxy` is read.
  const body = await readJson(ctx.request);
  const proxy = proxyChoice(body.proxy);
  let templateId: number;
  if (member) {
    templateId = member.add_template_account_id!;
    if ((await ctx.db.authorizedCount(member.id)) >= MAX_AUTHORIZED_ACCOUNTS) throw new HttpError(409, MSG.oauthTooManyAccounts);
  } else {
    const raw = body.template_account_id;
    if (raw === undefined || raw === null) throw new HttpError(400, MSG.templateRequired);
    if (!isAccountId(raw)) throw new HttpError(400, MSG.accountIdsInvalid);
    templateId = raw;
  }

  // The attempt is written down and a slot for the link is taken before the gateway is called.
  const now = ctx.now();
  const flowId = crypto.randomUUID();
  const slot = await ctx.db.reserveOauthFlow(
    { id: flowId, uid: session.uid, email: session.email, memberId: member?.id ?? null, templateAccountId: templateId },
    now,
  );
  // A request whose client went away may be cancelled at any await. The rest is handed to
  // waitUntil as well, so the slot is given back even then.
  const work = issueLink(ctx, gw, { session, member }, { flowId, templateId, proxy, now, slot });
  ctx.waitUntil(work.then(ignore, ignore));
  return work;
}

// What the body says about the proxy: null for "none", else the proxy, checked. The key has to
// be there: a page from before this choice existed would otherwise add accounts without a proxy.
function proxyChoice(raw: unknown): ProxySpec | null {
  if (raw === undefined) throw new HttpError(400, MSG.proxyRequired);
  if (raw === null) return null;
  const parsed = typeof raw === 'string' ? parseProxy(raw) : 'format';
  if (parsed === 'internal') throw new HttpError(400, MSG.proxyInternal);
  if (parsed === 'format') throw new HttpError(400, MSG.proxyInvalid);
  return parsed;
}

// The gateway's id for this proxy: the identical one it already has, else a new one. `known` is
// the gateway's list, passwords included; nothing of it, and nothing of `proxy`, is logged.
async function gatewayProxyId(gw: GatewayClient, proxy: ProxySpec, known: GatewayProxy[]): Promise<number> {
  const same = known.find((p) => sameProxy(p, proxy));
  if (same) return same.id;
  const { protocol, host, port, username, password } = proxy;
  const made = await gw.createProxy({ name: proxyName(proxy), protocol, host, port, username, password }, crypto.randomUUID());
  if (made.ok) return made.id;
  // A 4xx is the gateway saying it does not accept this proxy; anything else is the gateway failing.
  if (made.status < 400 || made.status >= 500) throw new GatewayError(`/api/v1/admin/proxies: status ${made.status}`);
  console.error('oauth start: the gateway refused the proxy', made.status, made.reason);
  throw new HttpError(400, MSG.proxyInvalid);
}

// The slot is given back unless a link comes out, so only links that were actually issued count
// against the limit of MAX_OAUTH_STARTS. The attempt itself stays counted (MAX_OAUTH_START_ATTEMPTS),
// except when it was refused for being over one of the two limits.
async function issueLink(
  ctx: Ctx,
  gw: GatewayClient,
  { session, member }: Authed,
  o: { flowId: string; templateId: number; proxy: ProxySpec | null; now: number; slot: { attemptId: number; attempts: number; issued: number } },
): Promise<Response> {
  let authUrl: string | null = null;
  let proxyId: number | null = null;
  let overLimit = false;
  try {
    if (o.slot.attempts > MAX_OAUTH_START_ATTEMPTS || o.slot.issued > MAX_OAUTH_STARTS) {
      overLimit = true;
      throw new HttpError(429, MSG.oauthTooManyStarts);
    }
    // The template and the gateway's proxies are asked for together (one wait on a slow
    // gateway). A proxy is only created once the template is known to be usable.
    const proxiesRead = o.proxy ? outcome(gw.listProxies()) : null;
    const template = await suitableTemplate(gw, o.templateId);
    if (!template) throw new HttpError(409, member ? MSG.templateUnusableMember : MSG.templateUnusableAdmin);
    // The template's own proxy is not looked at: accounts are not to share one.
    if (o.proxy && proxiesRead) {
      const proxies = await proxiesRead;
      if (!proxies.ok) throw proxies.error;
      proxyId = await gatewayProxyId(gw, o.proxy, proxies.value);
    }
    const link = await gw.generateAuthUrl(proxyId);
    if (!(await ctx.db.activateOauthFlow(o.flowId, link.sessionId, proxyId))) {
      throw new GatewayError('oauth start: the slot was gone when the link arrived');
    }
    authUrl = link.authUrl;
  } catch (e) {
    if (!(e instanceof GatewayError)) throw e;
    console.error('oauth start: gateway failure', e.detail);
    throw new HttpError(502, MSG.oauthStartFailed);
  } finally {
    if (authUrl === null) {
      await ctx.db
        .releaseOauthFlow(o.flowId, overLimit ? o.slot.attemptId : null)
        .catch((e) => console.error('oauth start: could not release the slot', e instanceof Error ? e.message : e));
    }
  }
  // The proxy is recorded without its credentials.
  const detail = {
    flow_id: o.flowId,
    member_id: member?.id ?? null,
    template_account_id: o.templateId,
    proxy: o.proxy ? proxyLabel(o.proxy) : 'none',
    proxy_id: proxyId,
  };
  await ctx.db.audit(session.email, 'oauth.start', detail, o.now);
  return json({ flow_id: o.flowId, auth_url: authUrl, expires_at: o.now + OAUTH_FLOW_TTL_MS });
}

// A finish that ends the claimed flow: what to record and what to tell the user.
class FlowFailure extends Error {
  constructor(
    readonly reason: string,
    readonly status: number,
    message: string,
    readonly detail: Record<string, unknown> = {},
  ) {
    super(message);
  }
}

// An error answer after which this flow cannot be used any more. `flow_ended` tells the page so.
const flowEnded = (status: number, message: string) => new HttpError(status, message, { flow_ended: true });

async function finish(ctx: Ctx, { session, member }: Authed): Promise<Response> {
  const gw = ctx.gwOauth;
  if (!gw) throw new HttpError(503, MSG.oauthDisabled);
  // Checked again here: an admin may have withdrawn the permission since the link was made.
  if (member && member.can_add_accounts !== 1) throw new HttpError(403, MSG.oauthNotAllowed);

  const body = await readJson(ctx.request);
  const flowId = body.flow_id;
  if (typeof flowId !== 'string' || !flowId || flowId.length > 64) throw new HttpError(400, MSG.badRequest);
  const code = typeof body.code === 'string' ? body.code.trim() : '';
  if (!code || code.length > MAX_CODE_LENGTH) throw new HttpError(400, MSG.oauthCodeInvalid);
  if (body.name !== undefined && body.name !== null && typeof body.name !== 'string') throw new HttpError(400, MSG.badRequest);
  const givenName = typeof body.name === 'string' ? body.name.trim() : '';
  if (givenName.length > MAX_NAME_LENGTH) throw new HttpError(400, MSG.oauthNameTooLong);

  // From the claim on the flow is used up, whatever happens: the code works once.
  const now = ctx.now();
  const claim = await ctx.db.claimOauthFlow(flowId, session.uid, member ? { id: member.id, templateId: member.add_template_account_id } : null, now);
  if (!claim.flow) return notClaimed(ctx, claim.seen, member, now);

  // A request whose client went away may be cancelled at any await. Handing the rest to
  // waitUntil gives it time to end properly, so an account is not left created but unlinked.
  const work = completeFlow(ctx, gw, { session, member }, claim.flow, code, givenName);
  ctx.waitUntil(work.then(ignore, ignore));
  return work;
}

// The claim took nothing. `seen` is the flow as the claim found it (null: this user has none
// with that id), which says what to answer.
async function notClaimed(ctx: Ctx, seen: FlowLook | null, member: MemberRecord | null, now: number): Promise<Response> {
  const over = () => flowEnded(400, MSG.oauthFlowInvalid);
  if (!seen) throw over();
  if (seen.state === 'done') {
    // The same flow submitted again after it went through (a second click, a retry after a
    // timeout): the answer of the first time, as far as it can still be told.
    if (seen.account_id === null) throw over();
    const id = seen.account_id;
    const row = await ctx.snapshots
      .read()
      .then((r) => r?.snap.accounts.find((a) => a.id === id) ?? null)
      .catch(() => null);
    return json({ account: { id, name: row ? maskName(row.name) : '', email: row ? maskEmail(row.email) : null } });
  }
  if (seen.state === 'exchanging') {
    // Still being worked on: nothing ends, the user is asked to wait. A flow that has been
    // 'exchanging' for longer than a finish can take died on the way and is over.
    if ((seen.claimed_at ?? 0) > now - OAUTH_CLAIM_ACTIVE_MS) throw new HttpError(409, MSG.oauthStillRunning);
    throw over();
  }
  if (seen.state !== 'pending' || seen.expires_at <= now) throw over();
  // Pending and in time, yet not claimed. For a member that leaves two reasons: the link was made
  // with another template than the member has now (void), or there is no room under the cap
  // (the flow stays usable; room may come back).
  if (!member || seen.template_account_id !== member.add_template_account_id) throw over();
  throw new HttpError(409, MSG.oauthTooManyAccounts);
}

// Exchange, duplicate check, template, create, link. Every way out marks the flow done or failed.
async function completeFlow(
  ctx: Ctx,
  gw: GatewayClient,
  { session, member }: Authed,
  flow: OauthFlow,
  code: string,
  givenName: string,
): Promise<Response> {
  let stage = 'exchange';
  let accountId: number | null = null; // set once the account is known to exist on the gateway
  try {
    // Everything the rest depends on is asked for at once: on a slow gateway that is one wait
    // instead of three. When the exchange does not work out, the other two answers are not needed.
    const templateRead = outcome(suitableTemplate(gw, flow.template_account_id));
    const listRead = outcome(anthropicAccounts(gw));
    const exchanged = await gw.exchangeCode(flow.gateway_session_id, code, flow.proxy_id);
    if (!exchanged.ok) throw new FlowFailure('exchange_rejected', 400, MSG.oauthCodeRejected, refusalDetail(exchanged));
    const tokens = exchanged.tokens;

    // One finish per Claude account at a time: two running side by side would both pass the
    // duplicate check and both create the account.
    stage = 'identity';
    const identity = identityOf(tokens);
    const hold = identity ? await ctx.db.lockOauthIdentity(flow.id, identity, ctx.now()) : { locked: true, recent: false };
    if (!hold.locked) throw new FlowFailure('identity_busy', 409, MSG.oauthIdentityBusy);

    // The duplicate check. Without the list nothing is created.
    stage = 'duplicate_check';
    const sameAccount = (list: GatewayAccount[]) => list.find((a) => isSameClaudeAccount(tokens, a)) ?? null;
    let twin: GatewayAccount | null = null;
    let listed = await listRead;
    if (listed.ok) twin = sameAccount(listed.value);
    // The list was read while the exchange ran. A finish for the same Claude account that ended
    // in the meantime may have created its account after that: such a list is read again.
    if (listed.ok && !twin && hold.recent) {
      listed = await outcome(anthropicAccounts(gw));
      if (listed.ok) twin = sameAccount(listed.value);
    }
    if (!listed.ok) {
      if (!(listed.error instanceof GatewayError)) throw listed.error;
      console.error('oauth finish: no account list, so no duplicate check', listed.error.detail);
      throw new FlowFailure('duplicate_check_failed', 502, MSG.oauthDuplicateCheckFailed);
    }
    if (twin) {
      // The account is there already. If its notes name an earlier flow of this very user that
      // never got to record an account, it is the account that attempt created: it is taken over
      // instead of being refused (or created a second time).
      const earlier = flowOfNotes(twin.notes);
      if (!earlier || !(await ctx.db.unrecordedFlow(earlier, session.uid, flow.member_id, flow.id))) {
        throw new FlowFailure('duplicate_account', 409, MSG.oauthDuplicate);
      }
      accountId = twin.id;
      stage = 'record';
      return await record(ctx, session.email, flow, mergeAccount(twin, undefined, null, ctx.now()), earlier);
    }

    stage = 'template';
    const templateAnswer = await templateRead;
    if (!templateAnswer.ok) throw templateAnswer.error;
    const template = templateAnswer.value;
    if (!template) {
      throw new FlowFailure('template_unusable', 409, member ? MSG.templateUnusableMember : MSG.templateUnusableAdmin, {
        template_account_id: flow.template_account_id,
      });
    }

    stage = 'create';
    const email = typeof tokens.email_address === 'string' && tokens.email_address.trim() ? tokens.email_address.trim() : null;
    const name = givenName || email?.slice(0, MAX_NAME_LENGTH) || `claude-${flow.id.slice(0, 8)}`;
    const answer = await createAccount(
      gw,
      buildAccountPayload({ name, notes: accountNotes(session.email, flow.id), tokens, template, proxyId: flow.proxy_id }),
      ctx.oauthRetryDelayMs,
    );
    let created = answer?.ok ? { id: answer.id, name: answer.name } : null;
    if (!created && createOutcomeUnknown(answer)) {
      // The account may exist all the same. Its notes would name this flow.
      const mine = await accountOfFlow(gw, flow.id);
      if (mine) created = { id: mine.id, name: typeof mine.name === 'string' ? mine.name : null };
    }
    if (!created) {
      const refused = answer && !answer.ok ? answer : null;
      if (!refused) throw new FlowFailure('create_unreachable', 502, MSG.oauthCreateFailed);
      // The gateway wants an admin to confirm something in its own UI. That is not done from here.
      if (refused.reason === MIXED_CHANNEL_WARNING) throw new FlowFailure('create_mixed_channel', 409, MSG.oauthMixedChannel, refusalDetail(refused));
      throw new FlowFailure('create_rejected', 502, MSG.oauthCreateFailed, refusalDetail(refused));
    }
    accountId = created.id;

    stage = 'record';
    // What the list will say about the new account once the gateway has been asked again.
    return await record(
      ctx,
      session.email,
      flow,
      {
        id: created.id,
        name: created.name ?? name,
        email,
        platform: 'anthropic',
        type: 'oauth',
        capacity: { current: null, max: typeof template.concurrency === 'number' ? template.concurrency : 0 },
        status: 'active',
        status_until: null,
        schedulable: true,
        usage: null,
      },
      null,
    );
  } catch (e) {
    let failure = e instanceof FlowFailure ? e : null;
    if (e instanceof GatewayError) {
      console.error('oauth finish: gateway failure', e.detail);
      failure = new FlowFailure(`${stage}_unreachable`, 502, MSG.oauthGatewayFailed);
    }
    if (!failure) console.error('oauth finish: unexpected error at', stage, flow.id, e instanceof Error ? `${e.name}: ${e.message}` : String(e));
    if (accountId !== null) console.error('oauth finish: failed although the account exists on the gateway', flow.id, accountId);
    try {
      if (await ctx.db.failOauthFlow(flow.id)) {
        const detail = { flow_id: flow.id, member_id: flow.member_id, reason: failure?.reason ?? 'internal_error', ...failure?.detail };
        await ctx.db.audit(session.email, 'oauth.failed', accountId === null ? detail : { ...detail, account_id: accountId }, ctx.now());
      }
    } catch (dbError) {
      console.error('oauth finish: could not record the failure', flow.id, dbError instanceof Error ? dbError.message : dbError);
    }
    // Whatever went wrong, this flow is over: its code is spent.
    throw flowEnded(failure?.status ?? 500, failure?.message ?? MSG.serverError);
  }
}

// The account exists on the gateway. From here nothing may lose it: the write that links it and
// closes the flow is tried again when it fails, and what follows it cannot fail the request.
// `adoptedFrom`: the earlier flow that had created this account, when it was not this one.
async function record(ctx: Ctx, actor: string, flow: OauthFlow, account: MergedAccount, adoptedFrom: string | null): Promise<Response> {
  for (let attempt = 1; ; attempt++) {
    try {
      await ctx.db.completeOauthFlow(flow.id, flow.member_id, account.id, ctx.now(), adoptedFrom);
      break;
    } catch (e) {
      if (attempt >= LINK_WRITE_TRIES) throw e;
      console.error('oauth finish: link not written, trying again', flow.id, account.id, e instanceof Error ? e.message : e);
      await new Promise((r) => setTimeout(r, Math.min(ctx.oauthRetryDelayMs, 300) * attempt));
    }
  }
  try {
    const detail = { flow_id: flow.id, member_id: flow.member_id, account_id: account.id, adopted_from_flow: adoptedFrom ?? undefined };
    await ctx.db.audit(actor, 'oauth.finish', detail, ctx.now());
  } catch (e) {
    console.error('oauth finish: audit row not written', flow.id, account.id, e instanceof Error ? e.message : e);
  }
  try {
    await ctx.onAccountsChanged(account);
  } catch (e) {
    console.error('oauth finish: onAccountsChanged failed', e instanceof Error ? e.message : e);
  }
  return json({ account: { id: account.id, name: maskName(account.name), email: maskEmail(account.email) } });
}

export function registerOauthRoutes(router: Router<Ctx>, requireSession: (ctx: Ctx) => Promise<Authed>): void {
  router
    .on('POST', '/api/oauth/anthropic/start', async (ctx) => start(ctx, await requireSession(ctx)))
    .on('POST', '/api/oauth/anthropic/finish', async (ctx) => finish(ctx, await requireSession(ctx)));
}
