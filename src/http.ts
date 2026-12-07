// Shared HTTP helpers: JSON responses, a plain-message error type, and a tiny router.

// Messages are in the gateway web UI's Chinese, in its plain tone (frontend/src/i18n/locales/zh).
export const MSG = {
  badRequest: '请求格式无效',
  notFound: '接口不存在',
  methodNotAllowed: '不支持该操作',
  notLoggedIn: '请先登录',
  sessionExpired: '会话已过期，请重新登录。',
  accessRevoked: '您的访问权限已被撤销，请联系管理员。',
  adminOnly: '仅管理员可以执行此操作',
  badOrigin: '请求来源无效，请刷新页面后重试',
  credentialsRequired: '请输入邮箱和密码',
  badCredentials: '邮箱或密码错误，请检查后重试。',
  userDisabled: '账号已被禁用',
  noAccess: '您没有访问此面板的权限，请联系管理员。',
  needTotp: '请输入两步验证的6位验证码',
  badTotpFormat: '请输入有效的6位验证码',
  badTotp: '验证码错误，请重试',
  tooManyAttempts: '登录尝试次数过多，请 15 分钟后再试。',
  gatewayBusy: '网关繁忙，请稍后再试。',
  captchaRequired: '网关已开启人机验证，暂时无法在此登录，请联系管理员。',
  captchaFailed: '人机验证未通过，请重试',
  totpExpired: '两步验证已过期，请重新登录。',
  gatewayUnavailable: '暂时无法连接网关，请稍后重试。',
  gatewayDataUnavailable: '暂时无法获取账号数据，请稍后重试。',
  serverMisconfigured: '服务配置不完整，请联系管理员。',
  serverError: '服务器错误，请稍后重试。',
  invalidEmail: '请输入有效的邮箱地址',
  noteTooLong: '备注不能超过 500 个字符',
  enabledInvalid: '启用状态无效',
  emailExists: '该邮箱已存在',
  memberNotFound: '成员不存在',
  accountIdsInvalid: '账号 ID 无效',
  tooManyAccounts: '每个成员最多分配 1000 个账号',
  bodyTooLarge: '提交的内容过大',
  // Adding an account by OAuth. An error answer of finish after which the flow cannot be used any
  // more carries `flow_ended: true`; the page goes back to its first step on that. (Older pages
  // looked for "重新生成授权链接" in the message, which the messages that ask for a new link still contain.)
  oauthDisabled: '添加账号功能尚未开启，请联系管理员。',
  oauthNotAllowed: '您没有添加账号的权限，请联系管理员。',
  templateRequired: '请先选择参照账号',
  templateUnsuitable: '该账号不能作为参照账号，请选择一个 Anthropic OAuth 账号。',
  templateNoGroups: '参照账号没有加入任何分组，添加的新账号将不会被调度，请换一个参照账号。',
  templateUnusableMember: '参照账号已不可用，请联系管理员重新设置。',
  templateUnusableAdmin: '参照账号已不可用，请换一个参照账号。',
  concurrencyInvalid: '并发需要是 1 到 100 之间的整数',
  accountNotFound: '账号不存在',
  proxyRequired: '请填写代理，或选择不使用代理。（如果页面没有代理选项，请刷新页面）',
  proxyInvalid: '代理格式不正确，请按「协议://用户名:密码@主机:端口」填写，协议支持 http、https、socks5、socks5h。',
  proxyInternal: '代理地址不能是本机或内网地址。',
  // Why the gateway's test of a proxy failed, as far as its message lets on. Only these go out.
  proxyTimeout: '连接超时',
  proxyRefused: '连接被拒绝',
  proxyAuthFailed: '用户名或密码不对',
  proxyDnsFailed: '主机名解析失败',
  proxyUnusable: '代理不可用',
  proxyTooManyTests: '测试代理的次数过多，请 1 小时后再试。',
  oauthFlowOver: '这个授权已经结束了。',
  oauthTooManyStarts: '生成授权链接的次数过多，请 1 小时后再试。',
  oauthTooManyAccounts: '每个成员最多添加 50 个账号，如需更多请联系管理员。',
  oauthStartFailed: '暂时无法生成授权链接，请稍后重试。',
  oauthFlowInvalid: '授权链接已失效，请重新生成授权链接。',
  oauthCodeInvalid: '请输入有效的授权码',
  oauthNameTooLong: '账号名称不能超过 64 个字符',
  oauthCodeRejected: '授权码无效或已过期，请重新生成授权链接。',
  oauthDuplicate: '这个 Claude 账号已经在平台里了，不能重复添加。',
  oauthDuplicateCheckFailed: '暂时无法核对这个账号是否已经添加过，请稍后重新生成授权链接再试。',
  oauthIdentityBusy: '这个 Claude 账号正在添加中，请稍等一会儿再刷新列表查看。',
  oauthStillRunning: '上一次提交还在处理中，请稍等一会儿再刷新列表查看。',
  oauthMixedChannel: '参照账号所在的分组混用了不同渠道的账号，需要管理员在网关后台确认后才能添加，请联系管理员。',
  oauthGatewayFailed: '暂时无法连接网关，请重新生成授权链接后再试。',
  oauthCreateFailed: '添加账号失败，请重新生成授权链接后再试。',
} as const;

// `reason` is one of the proxy* texts above.
export const proxyTestFailedMessage = (reason: string) => `代理测试未通过：${reason}。请检查代理后再试。`;

export class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly extra: Record<string, unknown> = {},
    readonly cookies: string[] = [],
  ) {
    super(message);
  }
}

const SECURITY_HEADERS: Record<string, string> = {
  'cache-control': 'no-store',
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
  'referrer-policy': 'no-referrer',
};

export function json(body: unknown, status = 200, headers: HeadersInit = {}): Response {
  const h = new Headers(headers);
  h.set('content-type', 'application/json; charset=utf-8');
  for (const [k, v] of Object.entries(SECURITY_HEADERS)) h.set(k, v);
  return new Response(JSON.stringify(body), { status, headers: h });
}

export function errorResponse(err: HttpError): Response {
  const res = json({ error: err.message, ...err.extra }, err.status);
  for (const c of err.cookies) res.headers.append('set-cookie', c);
  return res;
}

export const MAX_BODY_BYTES = 16 * 1024;

// Reads at most MAX_BODY_BYTES even when content-length is missing or lies.
async function readCapped(request: Request): Promise<string> {
  const declared = Number(request.headers.get('content-length'));
  if (declared > MAX_BODY_BYTES) throw new HttpError(413, MSG.bodyTooLarge);
  if (!request.body) return '';
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > MAX_BODY_BYTES) {
      await reader.cancel().catch(() => {});
      throw new HttpError(413, MSG.bodyTooLarge);
    }
    chunks.push(value);
  }
  const all = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    all.set(c, off);
    off += c.byteLength;
  }
  return new TextDecoder().decode(all);
}

export async function readJson(request: Request): Promise<Record<string, unknown>> {
  const text = await readCapped(request);
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    throw new HttpError(400, MSG.badRequest);
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new HttpError(400, MSG.badRequest);
  return body as Record<string, unknown>;
}

export type Handler<C> = (ctx: C, params: Record<string, string>) => Promise<Response> | Response;
type Route<C> = { method: string; parts: string[]; handler: Handler<C> };

export class Router<C> {
  private routes: Route<C>[] = [];

  on(method: string, path: string, handler: Handler<C>): this {
    this.routes.push({ method, parts: path.split('/').filter(Boolean), handler });
    return this;
  }

  // Returns the handler for a path, or an HttpError status explaining why none matched.
  match(method: string, pathname: string): { handler: Handler<C>; params: Record<string, string> } {
    const parts = pathname.split('/').filter(Boolean);
    let pathMatched = false;
    for (const r of this.routes) {
      if (r.parts.length !== parts.length) continue;
      const params: Record<string, string> = {};
      const ok = r.parts.every((p, i) => {
        if (p.startsWith(':')) {
          try {
            params[p.slice(1)] = decodeURIComponent(parts[i]);
            return true;
          } catch {
            return false; // malformed percent-encoding: treat as no match (404)
          }
        }
        return p === parts[i];
      });
      if (!ok) continue;
      pathMatched = true;
      if (r.method === method) return { handler: r.handler, params };
    }
    throw new HttpError(pathMatched ? 405 : 404, pathMatched ? MSG.methodNotAllowed : MSG.notFound);
  }
}
