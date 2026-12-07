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

import { maskEmail, maskName, mergeAccount, normalizeGroupIds, type MergedAccount } from './accounts.ts';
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
  type GatewayProxyTest,
  type GatewayRefusal,
  type OauthTokens,
} from './gateway.ts';
import { HttpError, json, readJson, MSG, proxyTestFailedMessage, type Router } from './http.ts';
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

// The concurrency of an added account is a number of its own (it used to be the template's).
export const DEFAULT_ADD_CONCURRENCY = 4;
export const MAX_ADD_CONCURRENCY = 100;
export const isConcurrency = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) >= 1 && (v as number) <= MAX_ADD_CONCURRENCY;

// A concurrency as a request names it: undefined when it says nothing, else a whole number from 1 to 100.
export function concurrencyChoice(raw: unknown): number | undefined {
  if (raw === undefined) return undefined;
  if (!isConcurrency(raw)) throw new HttpError(400, MSG.concurrencyInvalid);
  return raw;
}

// The body of the gateway's create call: the token answer as credentials, the Claude account's
// identity in `extra`, and the template's settings around them. `proxyId` is the one the link
// was generated with, so all three gateway calls of a flow go through the same proxy.
// `concurrency` is the flow's; only a flow from before it had one (null) takes the template's.
export function buildAccountPayload(o: {
  name: string;
  notes: string;
  tokens: OauthTokens;
  template: GatewayAccountDetail;
  proxyId: number | null;
  concurrency: number | null;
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
  for (const k of ['priority', 'rate_multiplier', 'load_factor'] as const) {
    if (typeof t[k] === 'number') payload[k] = t[k];
  }
  const concurrency = accountConcurrency(o.concurrency, t);
  if (concurrency !== null) payload.concurrency = concurrency;
  if (o.proxyId !== null) payload.proxy_id = o.proxyId;
  return payload;
}

// The concurrency a flow's account gets: the flow's own, or for a flow without one the template's.
const accountConcurrency = (ofFlow: number | null, template: GatewayAccountDetail): number | null =>
  ofFlow ?? (typeof template.concurrency === 'number' ? template.concurrency : null);

// What a new account would take from this account as its template, for an admin choosing one:
// which groups, the three numbers, and which of the copied settings it has (their names; never a
// value, never credentials, and nothing about its proxy or its concurrency, which are not copied).
export function templateSummary(a: GatewayAccountDetail, groupNames: Map<number, string>) {
  const problem = templateProblem(a);
  const number = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
  return {
    id: a.id,
    name: typeof a.name === 'string' ? a.name : '',
    suitable: problem === null,
    reason: problem === 'groups' ? MSG.templateNoGroups : problem ? MSG.templateUnsuitable : undefined,
    groups: normalizeGroupIds(a.group_ids).map((id) => ({ id, name: groupNames.get(id) ?? `#${id}` })),
    priority: number(a.priority),
    rate_multiplier: number(a.rate_multiplier),
    load_factor: number(a.load_factor),
    settings: [...Object.keys(pick(a.extra, TEMPLATE_EXTRA_KEYS)), ...Object.keys(pick(a.credentials, TEMPLATE_CREDENTIAL_KEYS))],
  };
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
  // before anything else is done. A member's template and concurrency are the ones the admin
  // set for that member: of a member's body only `proxy` is read. An admin names the template
  // and may name the concurrency.
  const body = await readJson(ctx.request);
  const proxy = proxyChoice(body.proxy);
  let templateId: number;
  let concurrency: number;
  if (member) {
    templateId = member.add_template_account_id!;
    concurrency = isConcurrency(member.add_concurrency) ? member.add_concurrency : DEFAULT_ADD_CONCURRENCY;
    if ((await ctx.db.authorizedCount(member.id)) >= MAX_AUTHORIZED_ACCOUNTS) throw new HttpError(409, MSG.oauthTooManyAccounts);
  } else {
    const raw = body.template_account_id;
    if (raw === undefined || raw === null) throw new HttpError(400, MSG.templateRequired);
    if (!isAccountId(raw)) throw new HttpError(400, MSG.accountIdsInvalid);
    templateId = raw;
    concurrency = concurrencyChoice(body.concurrency) ?? DEFAULT_ADD_CONCURRENCY;
  }

  // The attempt is written down and a slot for the link is taken before the gateway is called.
  // The slot already holds the concurrency: the account gets it when the flow is finished.
  const now = ctx.now();
  const flowId = crypto.randomUUID();
  const slot = await ctx.db.reserveOauthFlow(
    { id: flowId, uid: session.uid, email: session.email, memberId: member?.id ?? null, templateAccountId: templateId, concurrency },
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

// The gateway's record of this proxy: the identical one it already has, else a new one
// (`created`). `known` is the gateway's list, passwords included; nothing of it, and nothing of
// `proxy`, is logged.
async function gatewayProxy(gw: GatewayClient, proxy: ProxySpec, known: GatewayProxy[]): Promise<{ id: number; created: boolean }> {
  const same = known.find((p) => sameProxy(p, proxy));
  if (same) return { id: same.id, created: false };
  const { protocol, host, port, username, password } = proxy;
  const made = await gw.createProxy({ name: proxyName(proxy), protocol, host, port, username, password }, crypto.randomUUID());
  if (made.ok) return { id: made.id, created: true };
  // A 4xx is the gateway saying it does not accept this proxy; anything else is the gateway failing.
  if (made.status < 400 || made.status >= 500) throw new GatewayError(`/api/v1/admin/proxies: status ${made.status}`);
  console.error('oauth: the gateway refused the proxy', made.status, made.reason);
  throw new HttpError(400, MSG.proxyInvalid);
}

// What the gateway's test of a proxy came to, in the Worker's own words.
export type ProxyTestResult = { ok: boolean; latency_ms?: number; ip?: string; country?: string; region?: string; city?: string; reason?: string };

// The gateway's message about a failed test may quote the proxy's address or its credentials.
// It is only searched for what kind of failure it was; one of our own short texts goes out.
export function proxyFailureReason(message: unknown): string {
  const m = typeof message === 'string' ? message.toLowerCase() : '';
  if (/timeout|timed out|deadline exceeded|超时/.test(m)) return MSG.proxyTimeout;
  if (/refused|拒绝/.test(m)) return MSG.proxyRefused;
  if (/\b407\b|auth|unauthori[sz]ed|username|password|credential|认证|验证失败|用户名|密码/.test(m)) return MSG.proxyAuthFailed;
  if (/no such host|\bdns\b|resolve|lookup|name or service not known|getaddrinfo|nxdomain|解析/.test(m)) return MSG.proxyDnsFailed;
  return MSG.proxyUnusable;
}

// Where the proxy comes out, as the gateway reports it: plain short names, nothing that looks like an address.
const placeName = (v: unknown): string | undefined => (typeof v === 'string' && /^[^\u0000-\u001f\u007f@:/\\]{1,64}$/.test(v.trim()) ? v.trim() : undefined);

export function proxyTestResult(answer: GatewayProxyTest): ProxyTestResult {
  if (answer.success !== true) return { ok: false, reason: proxyFailureReason(answer.message) };
  const result: ProxyTestResult = { ok: true };
  if (typeof answer.latency_ms === 'number' && Number.isFinite(answer.latency_ms) && answer.latency_ms >= 0) result.latency_ms = Math.round(answer.latency_ms);
  // The exit address of the proxy; an IPv4 or IPv6 address and nothing else.
  if (typeof answer.ip_address === 'string' && /^[0-9a-f:.]{2,45}$/i.test(answer.ip_address)) result.ip = answer.ip_address;
  for (const k of ['country', 'region', 'city'] as const) {
    const name = placeName(answer[k]);
    if (name) result[k] = name;
  }
  return result;
}

// After a failed test: the proxy record this request had just created is removed again, unless a
// flow counts on it by now (`exceptFlow` is the caller's own). Best effort; the gateway itself
// refuses to delete a proxy that an account uses.
async function dropUnusedProxy(ctx: Ctx, gw: GatewayClient, proxyId: number, exceptFlow: string | null): Promise<void> {
  try {
    if (await ctx.db.proxyNeeded(proxyId, exceptFlow, ctx.now())) return;
    if (!(await gw.deleteProxy(proxyId))) console.error('oauth: the gateway did not delete the proxy record of a failed test', proxyId);
  } catch (e) {
    console.error('oauth: could not remove the proxy record of a failed test', proxyId, e instanceof GatewayError ? e.detail : e instanceof Error ? e.message : e);
  }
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
      const found = await gatewayProxy(gw, o.proxy, proxies.value);
      // The slot names the proxy before the test, so that a failed test elsewhere of the very
      // same proxy does not remove the record this start is about to rely on.
      await ctx.db.noteProxyOfSlot(o.flowId, found.id);
      // No link for a proxy that does not work: the gateway tries it first.
      const test = proxyTestResult(await gw.testProxy(found.id));
      if (!test.ok) {
        if (found.created) await dropUnusedProxy(ctx, gw, found.id, o.flowId);
        throw new HttpError(400, proxyTestFailedMessage(test.reason ?? MSG.proxyUnusable));
      }
      proxyId = found.id;
    }
    const link = await gw.generateAuthUrl(proxyId);
    const kept = { gatewaySessionId: link.sessionId, authUrl: link.authUrl, proxyId, proxyLabel: o.proxy ? proxyLabel(o.proxy) : null };
    if (!(await ctx.db.activateOauthFlow(o.flowId, kept))) {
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

// Tests a proxy the way start would, without making a link: found or created on the gateway,
// tried by the gateway, and what came of it told in our own words.
async function proxyTest(ctx: Ctx, { session, member }: Authed): Promise<Response> {
  const gw = ctx.gwOauth;
  if (!gw) throw new HttpError(503, MSG.oauthDisabled);
  if (!canAddAccounts(ctx.env, member)) throw new HttpError(403, MSG.oauthNotAllowed);
  // Here a proxy has to be named; there is nothing to test about "none".
  const raw = (await readJson(ctx.request)).proxy;
  const proxy = proxyChoice(typeof raw === 'string' ? raw : '');
  if (!proxy) throw new HttpError(400, MSG.proxyInvalid);

  // Tests count against the same hourly budget of attempts as starts.
  const now = ctx.now();
  const attempt = await ctx.db.beginOauthAttempt(session.uid, now);
  if (attempt.attempts > MAX_OAUTH_START_ATTEMPTS) {
    await ctx.db.forgetOauthAttempt(attempt.attemptId);
    throw new HttpError(429, MSG.proxyTooManyTests);
  }
  // Handed to waitUntil too: a record created for the test is removed even when the client goes away.
  const work = runProxyTest(ctx, gw, session.email, proxy, now);
  ctx.waitUntil(work.then(ignore, ignore));
  return work;
}

async function runProxyTest(ctx: Ctx, gw: GatewayClient, actor: string, proxy: ProxySpec, now: number): Promise<Response> {
  let result: ProxyTestResult;
  try {
    const found = await gatewayProxy(gw, proxy, await gw.listProxies());
    result = proxyTestResult(await gw.testProxy(found.id));
    if (!result.ok && found.created) await dropUnusedProxy(ctx, gw, found.id, null);
  } catch (e) {
    if (!(e instanceof GatewayError)) throw e;
    console.error('oauth proxy test: gateway failure', e.detail);
    throw new HttpError(502, MSG.oauthStartFailed);
  }
  await ctx.db.audit(actor, 'oauth.proxy_test', { proxy: proxyLabel(proxy), ok: result.ok }, now);
  return json(result);
}

// The caller's links that can still be finished, so a page that was reloaded can show them again.
async function pending(ctx: Ctx, { session, member }: Authed): Promise<Response> {
  // Without the key, or for a member whose permission is off, nothing can be finished: nothing is listed.
  if (!ctx.gwOauth || (member && member.can_add_accounts !== 1)) return json({ flows: [] });
  const own = member ? { id: member.id, templateId: member.add_template_account_id } : null;
  const flows = await ctx.db.pendingOauthFlows(session.uid, own, ctx.now());
  return json({
    flows: flows.map((f) => ({ flow_id: f.id, auth_url: f.auth_url, expires_at: f.expires_at, created_at: f.created_at, proxy: f.proxy_label })),
  });
}

async function cancel(ctx: Ctx, { session, member }: Authed): Promise<Response> {
  const flowId = (await readJson(ctx.request)).flow_id;
  if (typeof flowId !== 'string' || !flowId || flowId.length > 64) throw new HttpError(400, MSG.badRequest);
  if (!(await ctx.db.cancelOauthFlow(flowId, session.uid, member?.id ?? null))) throw flowEnded(400, MSG.oauthFlowOver);
  await ctx.db.audit(session.email, 'oauth.cancel', { flow_id: flowId, member_id: member?.id ?? null }, ctx.now());
  return json({ ok: true });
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
      buildAccountPayload({ name, notes: accountNotes(session.email, flow.id), tokens, template, proxyId: flow.proxy_id, concurrency: flow.concurrency }),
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
        capacity: { current: null, max: accountConcurrency(flow.concurrency, template) ?? 0 }, // what the create call was sent
        status: 'active',
        status_until: null,
        schedulable: true,
        usage: null,
        group_ids: Array.isArray(template.group_ids) ? template.group_ids : [], // what the create call was sent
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
    .on('POST', '/api/oauth/anthropic/finish', async (ctx) => finish(ctx, await requireSession(ctx)))
    .on('GET', '/api/oauth/anthropic/pending', async (ctx) => pending(ctx, await requireSession(ctx)))
    .on('POST', '/api/oauth/anthropic/cancel', async (ctx) => cancel(ctx, await requireSession(ctx)))
    .on('POST', '/api/oauth/anthropic/proxy-test', async (ctx) => proxyTest(ctx, await requireSession(ctx)))
    .on('GET', '/api/admin/oauth/template/:id', async (ctx, p) => templateInfo(ctx, await requireSession(ctx), p.id));
}

// For an admin choosing a template: what a new account would take from that account. The names
// of its groups come from the stored account list ("#<id>" for one that list does not know).
async function templateInfo(ctx: Ctx, { session }: Authed, rawId: string): Promise<Response> {
  if (session.role !== 'admin') throw new HttpError(403, MSG.adminOnly);
  if (!ctx.gwOauth) throw new HttpError(503, MSG.oauthDisabled);
  const id = Number(rawId);
  if (!/^[1-9]\d*$/.test(rawId) || !Number.isSafeInteger(id)) throw new HttpError(404, MSG.accountNotFound);
  const [account, stored] = await Promise.all([ctx.gwOauth.account(id), ctx.snapshots.read().catch(() => null)]);
  if (!account) throw new HttpError(404, MSG.accountNotFound);
  return json(templateSummary(account, new Map(stored?.snap.groups.map((g) => [g.id, g.name]))));
}
