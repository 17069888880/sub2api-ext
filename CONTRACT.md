# sub2api-ext: interface contract (v1)

A separate admin panel for the sub2api gateway, hosted as one Cloudflare Worker at `https://ext.max20.cc`.
It reuses gateway logins and reads gateway data through the gateway's HTTP admin API with a scoped admin
API key. It never reads the gateway's database. Its own data lives in D1 (`DB`).

What it writes to the gateway is an Anthropic account added by OAuth, and before that the proxy this account
is to use when the gateway does not have that proxy yet; it has the gateway test that proxy, and deletes a
proxy record it has just created when the test fails (see "Adding an account by OAuth"). All of it goes
through the same endpoints the gateway's own admin UI uses, with a second key.

## Roles

- **admin**: any gateway user whose gateway role is `admin` (from `GET /api/v1/auth/me`). Always allowed.
- **member**: a gateway user whose email is listed and enabled in `members`. Sees only the accounts assigned to
  them and the ones they added themselves. An admin decides per member whether they may add accounts.
- Anyone else who logs in with valid gateway credentials gets 403 "no access" (still a valid login, just not allowed here).

## Worker environment

- vars: `GATEWAY_BASE_URL` (e.g. `https://max20.cc`), `APP_ORIGIN` (`https://ext.max20.cc`), `ADMIN_KEY_FULL_ACCESS`
  (`"true"` when `GATEWAY_ADMIN_KEY` was created with full access on the gateway; it then also serves the OAuth calls)
- secrets: `GATEWAY_ADMIN_KEY` (gateway admin API key, sent as header `x-api-key`), `SESSION_SECRET`,
  `GATEWAY_OAUTH_KEY` (optional; a separate full-access gateway key for the OAuth calls below, also sent as
  `x-api-key`). Adding accounts is off when neither this key nor `ADMIN_KEY_FULL_ACCESS` is set
- bindings: `DB` (D1), `ASSETS` (static files from `public/`; `run_worker_first` is `/api/*` only)

## D1 schema (migrations/0001_init.sql)

```sql
CREATE TABLE members (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  email TEXT NOT NULL UNIQUE COLLATE NOCASE,  -- matched against the gateway account email at login
  note TEXT NOT NULL DEFAULT '',
  enabled INTEGER NOT NULL DEFAULT 1,
  gateway_user_id INTEGER,                     -- filled on first login
  last_login_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE member_accounts (
  member_id INTEGER NOT NULL REFERENCES members(id) ON DELETE CASCADE,
  account_id INTEGER NOT NULL,                 -- gateway account id
  created_at INTEGER NOT NULL,
  PRIMARY KEY (member_id, account_id)
);
CREATE TABLE audit_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at INTEGER NOT NULL,
  actor_email TEXT NOT NULL,
  action TEXT NOT NULL,                        -- login, login.denied, member.create, member.update, member.delete, accounts.assign,
                                               -- oauth.start, oauth.finish, oauth.failed, oauth.cancel, oauth.proxy_test
  detail TEXT NOT NULL DEFAULT ''
);
-- migrations/0004_snapshots.sql
CREATE TABLE snapshots (
  key TEXT PRIMARY KEY,                           -- 'accounts'
  body TEXT NOT NULL,                             -- JSON { accounts, groups, updated_at, usage_updated_at }, unmasked rows; '' until the first load finishes
  updated_at INTEGER NOT NULL,                    -- ms; when the account list in body was fetched (0 = refresh on the next read)
  refresh_started_at INTEGER NOT NULL DEFAULT 0   -- ms; lease so only one refresh runs at a time
);
```

Added by `migrations/0005_member_oauth.sql`:

```sql
ALTER TABLE members ADD COLUMN can_add_accounts INTEGER NOT NULL DEFAULT 0;
ALTER TABLE members ADD COLUMN add_template_account_id INTEGER;            -- gateway account id to copy settings from
ALTER TABLE member_accounts ADD COLUMN source TEXT NOT NULL DEFAULT 'assigned';  -- 'assigned' | 'authorized'
CREATE TABLE oauth_flows (
  id TEXT PRIMARY KEY,                 -- random; the browser knows it as flow_id
  uid INTEGER NOT NULL,                -- gateway user id of the session that started it
  email TEXT NOT NULL,
  member_id INTEGER,                   -- NULL when an admin started it
  gateway_session_id TEXT NOT NULL,    -- never leaves the Worker; '' while the link is still being made (a reserved slot)
  template_account_id INTEGER NOT NULL,
  proxy_id INTEGER,                    -- the gateway's id of the proxy named at start; NULL for no proxy (the comment in the migration predates this)
  state TEXT NOT NULL DEFAULT 'pending',   -- pending | exchanging | done | failed | canceled
  account_id INTEGER,                  -- set when done; on a failed flow: its account was taken over by a later flow
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,         -- created_at + 25 minutes (inside the gateway's 30)
  claimed_at INTEGER,                  -- when finish claimed it; an 'exchanging' flow counts as running for 3 minutes
  identity TEXT                        -- the Claude account, known after the exchange: 'uuid:<account_uuid>' or 'email:<address>', lowercased; never leaves the Worker
);
CREATE INDEX idx_oauth_flows_uid_created ON oauth_flows (uid, created_at);
CREATE INDEX idx_oauth_flows_identity ON oauth_flows (identity);
CREATE INDEX idx_oauth_flows_member_state ON oauth_flows (member_id, state);
CREATE TABLE oauth_start_attempts (    -- every start that went as far as asking the gateway, whether a link came out or not
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  uid INTEGER NOT NULL,                -- gateway user id
  at INTEGER NOT NULL
);
CREATE INDEX idx_oauth_start_attempts_uid_at ON oauth_start_attempts (uid, at);
```

Added by `migrations/0006_oauth_pending.sql`, so that a started flow can be shown again after a page reload
(`oauth_flows.state` also gains the value `canceled`; `oauth_start_attempts` now also holds proxy tests):

```sql
ALTER TABLE oauth_flows ADD COLUMN auth_url TEXT;      -- the link, so a pending flow can be shown again
ALTER TABLE oauth_flows ADD COLUMN proxy_label TEXT;   -- '<protocol>://<host>:<port>' without credentials; NULL = no proxy
```

Added by `migrations/0007_add_concurrency.sql`: the concurrency of an added account is a number of its own,
no longer the template's.

```sql
ALTER TABLE members ADD COLUMN add_concurrency INTEGER NOT NULL DEFAULT 4;  -- concurrency of the accounts this member adds
ALTER TABLE oauth_flows ADD COLUMN concurrency INTEGER;                      -- decided at start; NULL on flows started before this change
```

`member_accounts.source` is `authorized` for an account the member added themselves and `assigned` for one an
admin gave them. Replacing a member's set (`PUT /api/admin/members/:id/accounts`) keeps the rows that stay as
they are, deletes the ones that left the set and inserts the new ones as `assigned`.

## Session

- Login verifies credentials with the gateway once, then the Worker issues its own cookie
  `ext_session` (HttpOnly, Secure, SameSite=Lax, Path=/; admins 2 h, members 12 h), HMAC-SHA256 signed with
  `SESSION_SECRET`, carrying `{sid, uid (gateway user id), email, role: "admin"|"member", exp}`. `sid` refers to a row in
  the `sessions` table that logout, member disable/delete and binding reset revoke.
- A member is bound to the gateway user id of their first login; another gateway account with the same email is refused.
- Failed logins are limited to 10 per client address (IPv6 per /64) and 10 per email per 15 minutes.
- Gateway tokens are used only during login and are never stored or sent to the browser.
- Every `/api/*` request (except login) checks the cookie; for members it also re-checks `members.enabled`
  in D1, so revoking access takes effect immediately.
- Write requests must come from `APP_ORIGIN` (check `Origin`).

## HTTP API (all JSON; errors are `{ "error": "<plain message in the UI language>" }` with a 4xx/5xx status)

| Method & path | Who | Request | Response |
|---|---|---|---|
| `POST /api/login` | anyone | `{ email, password, totp_code? }` | `200 { user: User }` + cookie; `401 {error}` bad credentials; `403 {error}` no access; `428 { error, need_totp: true }` when the gateway asks for a 2FA code |
| `POST /api/logout` | any session | — | `200 { ok: true }`, clears cookie |
| `GET /api/me` | any session | — | `200 { user: User }`; `401` when not logged in |
| `GET /api/accounts` | member, admin | `?reveal=1` (optional; honoured for an admin only: rows then carry name and email in full; ignored for a member) | `200 { accounts: AccountRow[], groups: GroupRow[], updated_at, usage_updated_at, refreshing }` — a member gets only their own accounts (assigned or added by them), masked; an admin gets all accounts, masked too |
| `GET /api/admin/members` | admin | — | `200 { members: Member[] }` |
| `POST /api/admin/members` | admin | `{ email, note? }` | `200 { member }`; `409` if the email exists |
| `PUT /api/admin/members/:id` | admin | `{ note?, enabled?, reset_binding?, can_add_accounts?: boolean, add_template_account_id?: number \| null, add_concurrency?: integer 1-100 }` | `200 { member }`; `400` for the permission without a template, a template that is not suitable, or a concurrency out of range; `503` when a template has to be checked and no OAuth key is configured |
| `DELETE /api/admin/members/:id` | admin | — | `200 { ok: true }` |
| `PUT /api/admin/members/:id/accounts` | admin | `{ account_ids: number[] }` (replaces the whole set) | `200 { member }` |
| `GET /api/admin/accounts` | admin | — | `200 { accounts: AdminAccountRow[], groups: GroupRow[], updated_at, refreshing }` — every gateway account, for the assignment picker |
| `POST /api/oauth/anthropic/start` | users who may add accounts | admin: `{ proxy, template_account_id, concurrency? }` (`concurrency`: integer 1-100, 4 when absent); member: `{ proxy }` (template and concurrency come from the member row; body values for them are ignored). `proxy` is required: a proxy URL string, or `null` for no proxy | `200 { flow_id, auth_url, expires_at }` (`expires_at` in ms); `400` `403` `409` `429` `502` `503`, see below |
| `POST /api/oauth/anthropic/finish` | the user who started the flow | `{ flow_id, code, name? }` | `200 { account: { id, name, email } }` — name and email masked like every member row; `400` `403` `409` `500` `502` `503`, see below. An error after which the flow cannot be used any more is `{ error, flow_ended: true }` |
| `GET /api/oauth/anthropic/pending` | any session | — | `200 { flows: PendingFlow[] }`: the caller's own links that can still be finished, newest first |
| `POST /api/oauth/anthropic/cancel` | the user who started the flow | `{ flow_id }` | `200 { ok: true }`; `400 { error, flow_ended: true }` when it is not the caller's pending flow |
| `POST /api/oauth/anthropic/proxy-test` | users who may add accounts | `{ proxy }` (a proxy URL string) | `200 ProxyTestResult`; `400` `403` `429` `502` `503`, see below |
| `GET /api/admin/oauth/template/:id` | admin | — | `200 TemplateSummary`: what a new account would take from this gateway account as its template; `404` no such account; `502` gateway trouble; `503` no OAuth key configured |

Both account routes answer from the stored snapshot (see "Account snapshot" below): `updated_at` is the ISO time
the account list was fetched from the gateway, `usage_updated_at` the ISO time usage last arrived (`null` until it
first does), and `refreshing: true` means a refresh is under way, so asking again in a few seconds may give newer data.

Both also say which gateway groups the accounts are in, so a list can be filtered by group. Every row has
`group_ids`, and `groups` gives those ids a name:

- `groups` holds only the groups that at least one row **of this answer** is in. A member is therefore never told
  about a group none of their own accounts belong to; an admin gets the groups that have accounts. A member with
  no accounts gets `groups: []`.
- It is sorted by name (plain string order, equal names by id). Group names are not masked.
- An id in a row's `group_ids` can be missing from `groups`: the gateway has not answered the groups call yet, or
  the group is newer than the stored list. It has no name then; the row still says it is in that group.

```ts
type User = { email: string; role: "admin" | "member"; can_add_accounts: boolean };
// can_add_accounts: for an admin, an OAuth key is configured; for a member, a key is configured, the member's
// can_add_accounts is on and a template account is chosen.
type Window = { utilization: number | null; resets_at: string | null }; // utilization 0-100, null when unknown
type AccountRow = {
  id: number;
  origin: "assigned" | "authorized"; // "authorized": the member added it themselves. Always "assigned" in an admin's list
  name: string;            // masked: first 2 characters kept, the rest replaced by "*" (same length)
  email: string | null;    // masked: local part keeps first 2 chars + "***"; of the domain only the first character and the last label stay: "ab***@g***.com"
  platform: string;        // e.g. "anthropic", "openai", "gemini"
  type: string;            // e.g. "oauth", "apikey"
  capacity: { current: number | null; max: number };  // current in-flight requests / concurrency limit; current null when unavailable
  status: "active" | "error" | "rate_limited" | "overloaded" | "paused" | "temp_unschedulable" | "disabled";
  status_until: string | null;   // ISO time when rate_limited / overloaded / temp_unschedulable ends
  schedulable: boolean;          // display only in v1
  usage: { five_hour?: Window; seven_day?: Window; seven_day_sonnet?: Window; seven_day_fable?: Window; thirty_day?: Window } | null; // seven_day_fable: the Fable model's own 7-day window
  group_ids: number[];           // gateway groups the account is in: positive integers, each once, ascending; [] for none
};
type AdminAccountRow = { id: number; name: string; email: string | null; platform: string; type: string; status: AccountRow["status"]; group_ids: number[] }; // name and email NOT masked (admins are gateway admins)
type GroupRow = { id: number; name: string }; // a gateway group that occurs in the rows of the same answer
type Member = {
  id: number; email: string; note: string; enabled: boolean; bound: boolean;
  last_login_at: number | null;            // ms
  account_ids: number[];
  can_add_accounts: boolean;               // may add Anthropic accounts by OAuth
  add_template_account_id: number | null;  // gateway account whose settings a new account copies
  add_concurrency: number;                 // concurrency of the accounts this member adds (1-100, 4 unless set)
  authorized_account_ids: number[];        // the subset of account_ids the member added themselves
};
type TemplateSummary = {
  id: number; name: string;                    // the gateway account, name in full (admins only)
  suitable: boolean;                           // whether it can be a template
  reason?: string;                             // only when not: the message for "not Anthropic OAuth" or "in no group"
  groups: { id: number; name: string }[];      // its groups, each once, by id; "#<id>" when the stored account list has no name for one
  priority: number | null; rate_multiplier: number | null; load_factor: number | null;
  settings: string[];                          // which of the copied setting keys it has: names only, never a value
};
type PendingFlow = {
  flow_id: string;
  auth_url: string;        // the link start returned
  expires_at: number;      // ms
  created_at: number;      // ms
  proxy: string | null;    // "<protocol>://<host>:<port>" without credentials; null = no proxy
};
type ProxyTestResult = {
  ok: boolean;
  latency_ms?: number; ip?: string; country?: string; region?: string; city?: string;  // only when ok, each only when the gateway reports it
  reason?: string;         // only when not ok: 连接超时 | 连接被拒绝 | 用户名或密码不对 | 主机名解析失败 | 代理不可用
};
```

## Adding an account by OAuth

An admin, or a member an admin has allowed, adds an Anthropic account in two requests. In between, the user
opens `auth_url`, signs in to the Claude account, approves, and copies the code the page shows (`xxxx#yyyy`).
The Worker repeats the calls of the gateway's own admin UI (see "Gateway API used"). The tokens, the pasted
code and the gateway session id stay in the Worker: they are not returned, not logged and not audited.

The gateway can be slow: a call may take many seconds or run into the 25 s timeout. `finish` is built for
that. It asks for what it needs at the same time, never creates an account it could not check for a duplicate,
and writes the id of its flow into the new account's `notes`, so an account whose create call never answered,
or whose link was never written, is found again instead of being lost or created twice.

Settings of the new account come from a **template account**: an existing gateway account with platform
`anthropic` and type `oauth` that is in at least one group (`group_ids` not empty; without a group the new
account would never be scheduled, or the gateway would put it in its default group). An admin names it in
each `start`; for a member it is `members.add_template_account_id`. Copied from the template:

- top level: `priority`, `rate_multiplier`, `group_ids`, `load_factor` (only when present)
- from `extra`, only these keys when present: `base_rpm`, `rpm_strategy`, `rpm_sticky_buffer`,
  `user_msg_queue_mode`, `enable_tls_fingerprint`, `tls_fingerprint_profile_id`, `session_id_masking_enabled`,
  `window_cost_limit`, `window_cost_sticky_reserve`, `max_sessions`, `session_idle_timeout_minutes`,
  `cache_ttl_override_enabled`, `cache_ttl_override_target`, `custom_base_url_enabled`, `custom_base_url`
- from `credentials`, only these keys when present: `model_mapping`, `intercept_warmup_requests`,
  `temp_unschedulable_enabled`, `temp_unschedulable_rules`

These are read from the template when the account is created. `GET /api/admin/oauth/template/:id` tells an
admin what that comes to for a given account (see below).

**The concurrency is not copied.** It is a number of its own, a whole number from 1 to 100:

- for a member, `members.add_concurrency`, which an admin sets (4 unless set); what a member's request says
  about it is not read, as with the template;
- for an admin, `concurrency` in the body of `start`, 4 when absent.

`start` stores it on the flow (`oauth_flows.concurrency`), and `finish` creates the account with the flow's
number, so a link keeps the number it was made with even when the member's setting changes meanwhile. Only a
flow from before migration 0007, which has none, still takes the template's `concurrency`.

**The proxy is not copied.** Accounts sharing a proxy is what the owner wants to avoid, so the template's
`proxy_id` is never used. Whoever adds the account, admin or member, names the proxy in `start`, or says
explicitly that there is none:

- `proxy` in the body of `start` is a string `protocol://[username[:password]@]host:port` or `null` (no proxy).
  The key must be there, so a page from before this choice existed cannot add an account without a proxy unnoticed.
- The string (trimmed, at most 1024 characters, no white space inside): `protocol` is `http`, `https`, `socks5`
  or `socks5h`; `username` and `password` are percent-decoded, at most 256 characters each (the last `@` ends
  them, the first `:` in them ends the user name; `@` needs a user name before it); `host` is a host name (at
  most 253 characters, labels of letters, digits and hyphens, no trailing dot), an IPv4 address written as four
  plain decimal numbers, or an IPv6 address in brackets; `port` is 1-65535; nothing may follow the port.
- The gateway will connect to that address, so hosts that are obviously internal are refused: names without a
  dot (`localhost`, `redis`), names ending in `.localhost`, `.local`, `.internal`; IPv4 in 0.0.0.0/8, 10/8,
  100.64/10, 127/8, 169.254/16, 172.16/12, 192.168/16, 198.18/15, 224/3; IPv6 loopback, unspecified,
  link-local (fe80::/10), unique-local (fc00::/7), and `::ffff:a.b.c.d` / `::a.b.c.d` with such an IPv4 address
  inside. What a public name resolves to is not checked here.
- The Worker asks the gateway for its proxies. One that is the same in protocol, host (case-insensitive),
  port, user name and password is used again; otherwise a proxy named `ext-<host>:<port>` (cut to 64
  characters) is created there. This happens after the limits and the template have been checked, so a start
  that is refused creates no proxy.
- **No link for a proxy that does not work.** Before the link is asked for, the gateway tests the proxy
  (its own proxy test). When the test fails, `start` is refused, the slot is given back, and a proxy record
  this very request created is deleted again; a record that was there before is left alone, and so is one that
  another start, link or finish of this panel counts on by then. `proxy: null` is not tested.
- Only the gateway's id of the proxy and its label `<protocol>://<host>:<port>` are kept
  (`oauth_flows.proxy_id` and `proxy_label`, `NULL` for none). The id is sent in all three gateway calls of the
  flow (generate-auth-url, exchange-code, create), and left out of all three for none.
- The proxy string and its password are never written to D1, logged or returned. What the gateway says about
  a failed test may quote them, so it is never passed on either (see `proxy-test`).

### `POST /api/oauth/anthropic/start`

Body: `{ proxy, template_account_id, concurrency? }` from an admin, `{ proxy }` from a member (of a member's
body only `proxy` is read). Checks, in this order:

| Status | When | Message |
|---|---|---|
| 503 | no OAuth key is configured | 添加账号功能尚未开启，请联系管理员。 |
| 403 | a member without the permission or without a template | 您没有添加账号的权限，请联系管理员。 |
| 400 | `proxy` is missing | 请填写代理，或选择不使用代理。（如果页面没有代理选项，请刷新页面） |
| 400 | `proxy` is not `null` and not a proxy in the form above | 代理格式不正确，请按「协议://用户名:密码@主机:端口」填写，协议支持 http、https、socks5、socks5h。 |
| 400 | the proxy's host is obviously internal | 代理地址不能是本机或内网地址。 |
| 400 | admin: `template_account_id` missing (请先选择参照账号) or not a positive integer (账号 ID 无效) | |
| 400 | admin: `concurrency` is there and not a whole number from 1 to 100 | 并发需要是 1 到 100 之间的整数 |
| 409 | member: already has 50 accounts with source `authorized` | 每个成员最多添加 50 个账号，如需更多请联系管理员。 |
| 429 | this gateway user, in the last hour, already has 10 links issued, or already made 60 attempts (starts and proxy tests together) | 生成授权链接的次数过多，请 1 小时后再试。 |
| 409 | the template does not exist, is not `anthropic` / `oauth`, or is in no group | member: 参照账号已不可用，请联系管理员重新设置。 admin: 参照账号已不可用，请换一个参照账号。 |
| 400 | the gateway answers the creation of the proxy with a 4xx | 代理格式不正确，请按「协议://用户名:密码@主机:端口」填写，协议支持 http、https、socks5、socks5h。 |
| 400 | the gateway's test of the proxy fails | 代理测试未通过：`<reason>`。请检查代理后再试。 (`<reason>` as in `ProxyTestResult`) |
| 502 | the gateway cannot be reached or answers with an error (template, proxy list, proxy creation, proxy test, link), or its link is not an `https:` URL | 暂时无法生成授权链接，请稍后重试。 |

Two limits per gateway user per rolling hour, both counted in D1 in one transaction with the inserts they
count, so parallel requests cannot exceed them:

- **10 links.** A slot (an `oauth_flows` row without a gateway session) is taken before the gateway is called
  and given back when no link comes out, so only issued links count. A slot whose start never came back is
  dropped after 2 minutes; a link that arrives for a slot that is gone is not handed out (502).
- **60 attempts** (`oauth_start_attempts`), shared by starts and proxy tests: every start that got this far,
  whether it ended in a link or in a 400 / 409 / 502 of the lower half of the table, and every `proxy-test`
  that reached the gateway. One refused with 429 is not counted, so asking again does not prolong the wait.

From the moment the slot is taken the rest of the request is also handed to `waitUntil`, so the slot is given
back even when the browser goes away. On success the flow is stored as `pending` with
`expires_at = created_at + 25 min`, the concurrency its account will get, its link (`auth_url`) and the
proxy's label, so it can be listed again (`pending`); rows older than 7 days are deleted, and `oauth.start` is audited
(`flow_id`, `member_id`, `template_account_id`, `proxy`: `"<protocol>://<host>:<port>"` without credentials or
`"none"`, `proxy_id`: the gateway's id or `null`).

### `POST /api/oauth/anthropic/finish`

`code`: string, trimmed, 1-2048 characters. `name`: optional string, trimmed, at most 64 characters; when
empty the account is named after the Claude account's email, or `claude-<first 8 characters of the flow id>`
when the gateway reports no email.

**`flow_ended`.** An error answer after which this flow cannot be used any more is
`{ "error": "...", "flow_ended": true }`: the page then goes back to its first step (a new link is needed, if
the user wants to try again at all). An error without `flow_ended` leaves the flow as it was; the same link
and the same code can be submitted again. The tables below say which is which.

Before the flow is touched (it stays as it is; no `flow_ended`):

| Status | When | Message |
|---|---|---|
| 503 | no OAuth key is configured | 添加账号功能尚未开启，请联系管理员。 |
| 403 | member: `can_add_accounts` is no longer on | 您没有添加账号的权限，请联系管理员。 |
| 400 | `flow_id` missing or not a string, `name` not a string (请求格式无效); bad `code` (请输入有效的授权码); `name` too long (账号名称不能超过 64 个字符) | |

**The claim.** One statement moves the flow from `pending` to `exchanging` and sets `claimed_at`, so of any
number of concurrent submits one runs. It only succeeds when the flow is pending, not expired, and was started
by this session's gateway user as this member row (an admin's flow: by that admin). For a member it also requires

- that the link was made with the template the member has now (`template_account_id` equals the member's
  current `add_template_account_id`): a link made with another template is void;
- room under the cap of 50: the member's `authorized` accounts plus the member's other flows that are being
  finished right now (`exchanging`, claimed in the last 3 minutes) must be fewer than 50. So parallel
  finishes cannot exceed the cap.

When the claim takes nothing, the flow as the claim found it decides the answer:

| Status | The flow | Body |
|---|---|---|
| 200 | is `done` (the same flow submitted again: a second click, a retry after a timeout) | `{ account: { id, name, email } }` as the first time: name and email masked, taken from the stored account list; `name: ""`, `email: null` when the account is not in it. Nothing is done a second time |
| 409 | is `exchanging`, claimed in the last 3 minutes: an earlier submit is still at work. Nothing ends | `{ error: "上一次提交还在处理中，请稍等一会儿再刷新列表查看。" }` |
| 409 | is pending and valid, but the member has no room under the cap. The flow stays usable | `{ error: "每个成员最多添加 50 个账号，如需更多请联系管理员。" }` |
| 400 | is unknown to this user (and member row), expired, `failed`, `canceled`, void (other template), or `exchanging` for more than 3 minutes (that finish died) | `{ error: "授权链接已失效，请重新生成授权链接。", flow_ended: true }` |

**After the claim** every outcome ends the flow (`done` or `failed`), and every error carries `flow_ended: true`.
The exchange, the template read and the list of the gateway's Anthropic accounts are asked for at the same
time; when the exchange does not work out, the other two answers are not waited for. Then, in this order:

| Status | When | Message | `oauth.failed` reason |
|---|---|---|---|
| 400 | the gateway answers the exchange with anything but a success | 授权码无效或已过期，请重新生成授权链接。 | `exchange_rejected` |
| 502 | network error or timeout during the exchange | 暂时无法连接网关，请重新生成授权链接后再试。 | `exchange_unreachable` |
| 409 | another flow for the same Claude account is being finished right now | 这个 Claude 账号正在添加中，请稍等一会儿再刷新列表查看。 | `identity_busy` |
| 502 | the account list could not be read, twice | 暂时无法核对这个账号是否已经添加过，请稍后重新生成授权链接再试。 | `duplicate_check_failed` |
| 409 | the Claude account is already on the gateway (and is not this user's own unlinked account, see below) | 这个 Claude 账号已经在平台里了，不能重复添加。 | `duplicate_account` |
| 409 | the template is gone, no longer `anthropic` / `oauth`, or in no group | as in `start` | `template_unusable` |
| 502 | the template cannot be read (network error, timeout, or an error answer other than 404) | 暂时无法连接网关，请重新生成授权链接后再试。 | `template_unreachable` |
| 409 | the gateway answers the create with its mixed-channel warning | 参照账号所在的分组混用了不同渠道的账号，需要管理员在网关后台确认后才能添加，请联系管理员。 | `create_mixed_channel` |
| 502 | the account could not be created | 添加账号失败，请重新生成授权链接后再试。 | `create_rejected`, `create_unreachable` |
| 500 | anything unexpected (for example D1 failing three times while linking) | 服务器错误，请稍后重试。 | `internal_error` |
| 200 | the account exists and is recorded | — | — |

- **One finish per Claude account at a time.** After the exchange the flow's `identity` is set
  (`uuid:<account_uuid>`, else `email:<email_address>`, lowercased; none when the gateway reports neither) by
  one statement that only succeeds when no other flow with that identity is `exchanging` with `claimed_at` in
  the last 3 minutes. Two finishes side by side would both pass the duplicate check and both create the account.
- **Duplicate check, failing closed.** The gateway's Anthropic accounts are compared by `account_uuid`; when
  either side has none, by `email_address` (case-insensitive). Both are looked up in `extra`, then
  `credentials`. A list that cannot be read is asked for once more; without it nothing is created. Because the
  list is read while the exchange runs, it is read again when another flow for the same identity was claimed
  in the last 10 minutes and the first reading shows no such account: that flow's account may have appeared
  only afterwards.
- **Create.** `concurrency` is the flow's (the template's only for a flow that has none, see "The concurrency
  is not copied"); the row put into the stored account list shows the same number as `capacity.max`.
  `notes` is `由 <user email> 通过扩展后台授权添加（流程 <flow id>）`. A fresh UUID is sent as
  `Idempotency-Key`; after a network error or a 5xx the call is repeated once with the same key, and while
  the gateway answers `IDEMPOTENCY_IN_PROGRESS` / `IDEMPOTENCY_RETRY_BACKOFF` it is asked again up to 5 times.
  `confirm_mixed_channel_risk` is never sent.
- **A create whose outcome is not known** (no answer, a 5xx, or still "in progress" after the waits): the
  Anthropic account list is read once more and searched for an account whose notes carry this flow's id.
  Found: the finish goes on exactly as after a create that answered, with that account. Not found (or the
  list cannot be read): 502 as in the table.
- **Taking over one's own unlinked account.** When the duplicate check finds the same Claude account and its
  notes carry the id of a flow that belongs to the same gateway user and the same member row, is `failed` or
  `exchanging`, and has no `account_id`, it is the account an earlier attempt of this user created without
  getting to record it. It is not refused and no second account is created: it is linked, the current flow
  becomes `done` with its id, `oauth.finish` is audited with `adopted_from_flow`, and the answer is the 200 of
  any success (name and email are the account's own; a `name` in the request is ignored). The earlier flow
  gets the `account_id` too, so the same account is taken over only once.
- **Recording.** For a member the account is linked in `member_accounts` with `source = 'authorized'` and the
  flow becomes `done` with `account_id`, in one transaction; that write is tried up to 3 times. After it,
  nothing fails the request: `oauth.finish` (`flow_id`, `member_id`, `account_id`, `adopted_from_flow` when it
  applies) is audited, and the account's row is put into the stored account list (with the template's groups
  as its `group_ids`) so the lists show it at once; a failure of either is logged. If the write fails 3 times
  the answer is the 500 above, `oauth.failed` carries the `account_id`, and the user's next attempt takes the
  account over.
- `oauth.failed` detail: `flow_id`, `member_id`, `reason`, and where they apply `gateway_status`,
  `gateway_reason` (the gateway's reason code, never its free-text message), `template_account_id`,
  `account_id` (only if the failure came after the account existed).
- Gateway calls of this feature time out after 25 s. After the claim the work is also handed to
  `waitUntil`, so it is given time to end properly if the browser goes away.
- The messages that ask for a new link still contain `重新生成授权链接` (pages older than `flow_ended` look for it).
- `finish` needs nothing but `flow_id` and `code`, so a flow found again through `pending` (after a page
  reload, or in another session of the same user) is finished like any other.

### `GET /api/oauth/anthropic/pending`

For a page that was reloaded after the link was made: the links the caller can still finish, newest first
(at most 20), as `{ flows: PendingFlow[] }`. Listed are flows that

- were started by this session's gateway user as this member row (an admin: by that admin);
- are `pending` (not being finished, finished, failed or cancelled), not expired, and have a stored link
  (flows from before migration 0006 have none);
- for a member: were made with the template the member has now; and only while the member's
  `can_add_accounts` is on. These are the flows `finish` would still take.

The gateway session id is never part of it. The answer is `{ flows: [] }` (not an error) when no OAuth key is
configured or the member's permission is off, so the page can ask with every list refresh.

### `POST /api/oauth/anthropic/cancel`

Body `{ flow_id }`. One statement sets the caller's own `pending` flow to `canceled` (expired or not), so a
link cannot be cancelled and claimed by `finish` at the same time. `200 { ok: true }`, and `oauth.cancel` is
audited (`flow_id`, `member_id`). Any session may cancel its own flows; no permission is needed for that.

| Status | When | Body |
|---|---|---|
| 400 | `flow_id` missing, not a string, or longer than 64 characters | `{ error: "请求格式无效" }` |
| 400 | no such flow of this user (and member row), or it is not `pending` any more (being finished, done, failed, cancelled) | `{ error: "这个授权已经结束了。", flow_ended: true }` |

A cancelled flow is over: `finish` answers it like any ended flow. The gateway is not told; its session runs
out by itself, and the proxy record stays.

### `POST /api/oauth/anthropic/proxy-test`

Body `{ proxy }`, a proxy string as in `start` (here `null` is not accepted: there is nothing to test). For
the users who may `start`. It finds or creates the proxy on the gateway exactly as `start` does, has the
gateway test it, and answers `200 ProxyTestResult`. No flow and no link is made.

| Status | When | Message |
|---|---|---|
| 503 | no OAuth key is configured | 添加账号功能尚未开启，请联系管理员。 |
| 403 | a member without the permission or without a template | 您没有添加账号的权限，请联系管理员。 |
| 400 | `proxy` is missing, not a string, or not a proxy in the form `start` accepts | 代理格式不正确，请按「协议://用户名:密码@主机:端口」填写，协议支持 http、https、socks5、socks5h。 |
| 400 | the proxy's host is obviously internal | 代理地址不能是本机或内网地址。 |
| 429 | this gateway user already made 60 attempts (starts and proxy tests together) in the last hour | 测试代理的次数过多，请 1 小时后再试。 |
| 400 | the gateway answers the creation of the proxy with a 4xx | 代理格式不正确，… |
| 502 | the gateway cannot be reached or answers with an error (proxy list, proxy creation, the test itself) | 暂时无法生成授权链接，请稍后重试。 |

- **The result is in the Worker's own words.** A working proxy: `ok: true` with `latency_ms` (rounded), `ip`
  (the proxy's exit address, only if it is an IP address), `country`, `region`, `city` (only short plain
  names). A failing one: `ok: false` and `reason`, one of five fixed texts chosen by keyword from the
  gateway's message (timeout → 连接超时, refused → 连接被拒绝, authentication → 用户名或密码不对, name
  resolution → 主机名解析失败, anything else → 代理不可用). The gateway's message itself, which may quote the
  proxy's address or credentials, is never returned, logged or audited.
- **Nothing is left behind by a failed test.** When the test fails and this request had created the proxy
  record, the record is deleted again (best effort; the gateway refuses when an account uses it). A record
  that was there before is never deleted, and neither is one that a start under way, a valid link or a finish
  at work of this panel names (`oauth_flows.proxy_id`). A record created for a test that could not be made
  at all (502) is kept.
- A test that reached the gateway counts as one of the 60 attempts per hour; one refused with 429 does not.
  From there on the request is also handed to `waitUntil`.
- `oauth.proxy_test` is audited with `proxy` (the label, no credentials) and `ok`.

### Member settings (`PUT /api/admin/members/:id`)

- `can_add_accounts` can only be on together with a template: turning it on without one (in the same request
  or already stored), or clearing the template while it stays on, is `400` 请先选择参照账号.
- A template id that is set or changed is checked against the gateway: `400`
  该账号不能作为参照账号，请选择一个 Anthropic OAuth 账号。 when it does not exist or is not `anthropic` / `oauth`,
  `400` 参照账号没有加入任何分组，添加的新账号将不会被调度，请换一个参照账号。 when it is in no group,
  `503` when no OAuth key is configured, `502` when the gateway cannot be reached. A request that repeats
  the stored id is not checked again, so the permission can always be switched off.
- Changing a member's template makes the links that member already has void (see the claim in `finish`).
- `add_concurrency` is a whole number from 1 to 100; anything else (`null` included) is `400`
  并发需要是 1 到 100 之间的整数. It can be set whether or not `can_add_accounts` is on. A link the member
  already has keeps the number it was made with.

### What a template contributes (`GET /api/admin/oauth/template/:id`)

For an admin choosing a template: the Worker reads the gateway account with the OAuth key and answers a
`TemplateSummary`, which says what a new account would take from it.

- `suitable` / `reason`: whether it can be a template at all, with the same two messages the member settings
  use (not an Anthropic OAuth account; in no group). The other fields are filled in either case.
- `groups`: the account's groups, each once, in id order. The names come from the stored account list
  (`snapshots`); a group that list does not know, or every group while no list is stored yet, is named `#<id>`.
- `priority`, `rate_multiplier`, `load_factor`: the number, or `null` when the account has none.
- `settings`: which of the copied setting keys the account has (the `extra` keys, then the `credentials` keys,
  in the order listed under "Adding an account by OAuth"). A key counts when it is there, whatever its value.
  Only the names are returned: never a value, nothing else of `credentials`, and nothing about the account's
  proxy or concurrency, which a new account does not take.

| Status | When | Message |
|---|---|---|
| 403 | not an admin | 仅管理员可以执行此操作 |
| 503 | no OAuth key is configured | 添加账号功能尚未开启，请联系管理员。 |
| 404 | the gateway has no such account, or `:id` is not a positive integer | 账号不存在 |
| 502 | the gateway cannot be reached or answers with an error | 暂时无法获取账号数据，请稍后重试。 |

## Gateway API used (via `GATEWAY_BASE_URL`, header `x-api-key: GATEWAY_ADMIN_KEY`)

Response envelope: `{ code, message, data }`.

- `GET /api/v1/admin/accounts?page=N&page_size=100` → `data: { items, total, page, page_size, pages }`.
  Never ask for more than 100 per page (a larger value silently becomes 20). Fields per item:
  `id, name, platform, type, concurrency, status, schedulable, rate_limit_reset_at, overload_until,
  temp_unschedulable_until, credentials.email, extra.email, group_ids` (`group_ids: number[]`, left out when the
  account is in no group; kept as positive integers, each once, ascending).
- `GET /api/v1/admin/groups/all` → `data: [{ id, name, platform, status, ... }]`: every group. Used: `id`, `name`,
  `platform`; items without a positive integer `id` or without a name are skipped. Optional: when it fails, the
  groups stored before are kept (none on a first load), and the account list is not held up.
- `POST /api/v1/admin/accounts/usage/batch` body `{ "account_ids": [...<=100], "force": false }` →
  `data: { usage: { "<id>": { five_hour, seven_day, seven_day_sonnet, seven_day_fable, thirty_day, ... } }, errors: { "<id>": msg } }`;
  each window has `utilization`, `resets_at`.
- `GET /api/v1/admin/ops/concurrency` (global permission `ops.read`) → per-account `current_in_use`, `max_capacity`.
  Optional: when it fails, report `capacity.current = null`.
- Login (no key): `POST /api/v1/auth/login`, then `GET /api/v1/auth/me` with `Authorization: Bearer <access_token>`.

Scoped key permissions (one rule covering all accounts: every account type, `all_groups` + `include_ungrouped`):
`accounts.read`, `accounts.identity.read`, `accounts.usage.read`; global: `ops.read`.
Which permission a scoped key needs for `groups/all` has not been checked (production uses one full-access key);
a key that may not read it only means that the lists carry group ids without names.

### For adding an account by OAuth (header `x-api-key`, 25 s timeout)

These calls need a key with full access: the gateway's scoped keys cannot reach the OAuth endpoints. The key is
`GATEWAY_OAUTH_KEY` when set, else `GATEWAY_ADMIN_KEY` when the var `ADMIN_KEY_FULL_ACCESS` is `"true"` (the
production setup: one full-access key for everything). Below, "the OAuth key" means whichever of the two applies.

Response envelope: `{ code, message, reason?, data }`; HTTP 200 with `code === 0` is success.

- `GET /api/v1/admin/accounts/:id` → `data: { id, name, platform, type, credentials, extra, proxy_id,
  concurrency, priority, rate_multiplier, load_factor?, group_ids? }` (the template; secret values in
  `credentials` are already removed by the gateway). HTTP 404 means it does not exist. Its `proxy_id` is not used.
- `GET /api/v1/admin/proxies/all` → `data: [{ id, name, protocol, host, port, username, password, status }]`:
  every proxy, passwords included. Read at `start` when a proxy was named, to find an identical one; the
  passwords are compared and go nowhere else.
- `POST /api/v1/admin/proxies` with header `Idempotency-Key: <uuid>`, body
  `{ name, protocol, host, port, username, password }` (`host` of an IPv6 proxy without brackets; `username`
  and `password` are `""` without credentials) → `data: { id, ... }`. Called only when no identical proxy
  exists. A 4xx answer is taken as "the gateway does not accept this proxy" (400 to the user); a 5xx or no
  answer fails the start (502). It is not repeated.
- `POST /api/v1/admin/proxies/:id/test` (no body) → `data: { success, message, latency_ms?, ip_address?, city?,
  region?, country?, country_code? }`: the gateway connects through the proxy and reports. HTTP 200 also when
  the proxy does not work (`success: false`); `message` is then free text that may quote the proxy's address or
  credentials, so only keywords are taken from it. Called by `proxy-test`, and by `start` before the link.
- `DELETE /api/v1/admin/proxies/:id` → deletes a proxy record; the gateway refuses when an account uses it.
  Called only for a record the same request created and whose test failed.
- `POST /api/v1/admin/accounts/generate-auth-url` body `{ "proxy_id"?: number }` → `data: { auth_url, session_id }`.
  The gateway keeps the session for 30 minutes.
- `POST /api/v1/admin/accounts/exchange-code` body `{ session_id, code, "proxy_id"?: number }` →
  `data: { access_token, token_type, expires_in, expires_at, refresh_token, scope, org_uuid, account_uuid, email_address }`.
- `GET /api/v1/admin/accounts?platform=anthropic&page=N&page_size=100` → the list above, for the duplicate check
  and for finding an account again by the flow id in its `notes`. Fields used per item: `id`, `name`, `notes`,
  `extra.account_uuid`, `extra.email_address` (both also looked for in `credentials`).
- `POST /api/v1/admin/accounts` with header `Idempotency-Key: <uuid>`, body
  `{ name, notes, platform: "anthropic", type: "oauth", credentials: { ...exchange data, template settings },
  extra: { org_uuid, account_uuid, email_address, template settings }, proxy_id?, concurrency, priority,
  rate_multiplier, load_factor?, group_ids }` (`concurrency` and `proxy_id` are the flow's, the rest the
  template's) → `data: { id, name, ... }`. A repeat with the same key while the
  first call is still being worked on answers `409` with reason `IDEMPOTENCY_IN_PROGRESS`; it is asked again a few times.
  One refusal comes without the envelope: HTTP `409` with `{ "error": "mixed_channel_warning", "message": "..." }`,
  when the groups mix accounts of different channels and the gateway wants that confirmed
  (`confirm_mixed_channel_risk: true` in the body). The Worker never sends that confirmation.

Status derivation (first match wins): gateway `status` = `error` → `error`; `status` not `active` → `disabled`;
`temp_unschedulable_until` in the future → `temp_unschedulable`; `rate_limit_reset_at` in the future → `rate_limited`;
`overload_until` in the future → `overloaded`; `schedulable` false → `paused`; else `active`.

## Account snapshot (`src/snapshot.ts`)

The merged gateway data is kept as one row in `snapshots`, so a request never waits for the gateway once a
snapshot exists, and many viewers do not multiply gateway calls (gateway limit: 240 requests/min per key).

- Row younger than 30 s: answered from it; `refreshing` is true only while a refresh still holds the lease.
- Row older (or marked stale): answered from it at once with `refreshing: true`; if no lease is held, the request
  takes it and refreshes in the background (`ctx.waitUntil`).
- No row yet: the request takes the lease, waits for the account list and answers with it (usage `null`,
  `refreshing: true`); usage follows in the background. If the list cannot be fetched the answer is `502`.
- A refresh has two stages that each write the row by themselves: the list (accounts + concurrency + groups, usage
  carried over by account id) and usage. Accounts in a failed usage chunk keep the usage they had; a failed list stage
  leaves the list as it was. Gateway calls of a refresh get 20 s each (login calls keep 10 s).
- The row holds `groups: { id, name, platform }[]` next to `accounts`: every group the gateway listed, whether an
  account is in it or not (which of them an answer names is decided per answer, see the HTTP API). The three calls
  of the list stage run together. Groups never fail the stage: when that call fails or times out, the stage stores
  its list with the groups the row already had (`[]` when it had none); an empty list from the gateway is an
  answer and replaces them.
- A row stored before groups existed has no `groups` and no `group_ids` on its accounts. It is read as
  `groups: []` and every account as `group_ids: []`, until the next list stage replaces it.
- The lease (`refresh_started_at`) lasts 45 s, is released when the refresh ends, and is checked on every write, so
  a refresh that outlived it cannot overwrite its successor.
