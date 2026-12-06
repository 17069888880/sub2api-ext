# sub2api-ext: interface contract (v1)

A separate admin panel for the sub2api gateway, hosted as one Cloudflare Worker at `https://ext.max20.cc`.
It reuses gateway logins and reads gateway data through the gateway's HTTP admin API with a scoped admin
API key. It never reads the gateway's database. Its own data lives in D1 (`DB`).

## Roles

- **admin**: any gateway user whose gateway role is `admin` (from `GET /api/v1/auth/me`). Always allowed.
- **member**: a gateway user whose email is listed and enabled in `members`. Sees only the accounts assigned to them.
- Anyone else who logs in with valid gateway credentials gets 403 "no access" (still a valid login, just not allowed here).

## Worker environment

- vars: `GATEWAY_BASE_URL` (e.g. `https://max20.cc`), `APP_ORIGIN` (`https://ext.max20.cc`)
- secrets: `GATEWAY_ADMIN_KEY` (gateway scoped key, sent as header `x-api-key`), `SESSION_SECRET`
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
  action TEXT NOT NULL,                        -- login, login.denied, member.create, member.update, member.delete, accounts.assign
  detail TEXT NOT NULL DEFAULT ''
);
-- migrations/0004_snapshots.sql
CREATE TABLE snapshots (
  key TEXT PRIMARY KEY,                           -- 'accounts'
  body TEXT NOT NULL,                             -- JSON { accounts, updated_at, usage_updated_at }, unmasked rows; '' until the first load finishes
  updated_at INTEGER NOT NULL,                    -- ms; when the account list in body was fetched (0 = refresh on the next read)
  refresh_started_at INTEGER NOT NULL DEFAULT 0   -- ms; lease so only one refresh runs at a time
);
```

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
| `POST /api/login` | anyone | `{ email, password, totp_code? }` | `200 { user: { email, role } }` + cookie; `401 {error}` bad credentials; `403 {error}` no access; `428 { error, need_totp: true }` when the gateway asks for a 2FA code |
| `POST /api/logout` | any session | — | `200 { ok: true }`, clears cookie |
| `GET /api/me` | any session | — | `200 { user: { email, role } }`; `401` when not logged in |
| `GET /api/accounts` | member, admin | — | `200 { accounts: AccountRow[], updated_at, usage_updated_at, refreshing }` — a member gets only assigned accounts, masked; an admin gets all accounts, masked too |
| `GET /api/admin/members` | admin | — | `200 { members: Member[] }` |
| `POST /api/admin/members` | admin | `{ email, note? }` | `200 { member }`; `409` if the email exists |
| `PUT /api/admin/members/:id` | admin | `{ note?, enabled?, reset_binding? }` | `200 { member }` |
| `DELETE /api/admin/members/:id` | admin | — | `200 { ok: true }` |
| `PUT /api/admin/members/:id/accounts` | admin | `{ account_ids: number[] }` (replaces the whole set) | `200 { member }` |
| `GET /api/admin/accounts` | admin | — | `200 { accounts: AdminAccountRow[], updated_at, refreshing }` — every gateway account, for the assignment picker |

Both account routes answer from the stored snapshot (see "Account snapshot" below): `updated_at` is the ISO time
the account list was fetched from the gateway, `usage_updated_at` the ISO time usage last arrived (`null` until it
first does), and `refreshing: true` means a refresh is under way, so asking again in a few seconds may give newer data.

```ts
type Window = { utilization: number | null; resets_at: string | null }; // utilization 0-100, null when unknown
type AccountRow = {
  id: number;
  name: string;            // masked: first 2 characters kept, the rest replaced by "*" (same length)
  email: string | null;    // masked: local part keeps first 2 chars + "***", domain kept: "ab***@gmail.com"
  platform: string;        // e.g. "anthropic", "openai", "gemini"
  type: string;            // e.g. "oauth", "apikey"
  capacity: { current: number | null; max: number };  // current in-flight requests / concurrency limit; current null when unavailable
  status: "active" | "error" | "rate_limited" | "overloaded" | "paused" | "temp_unschedulable" | "disabled";
  status_until: string | null;   // ISO time when rate_limited / overloaded / temp_unschedulable ends
  schedulable: boolean;          // display only in v1
  usage: { five_hour?: Window; seven_day?: Window; seven_day_sonnet?: Window; thirty_day?: Window } | null;
};
type AdminAccountRow = { id: number; name: string; email: string | null; platform: string; type: string; status: AccountRow["status"] }; // name and email NOT masked (admins are gateway admins)
type Member = { id: number; email: string; note: string; enabled: boolean; bound: boolean; last_login_at: number | null; account_ids: number[] }; // last_login_at in ms
```

## Gateway API used (via `GATEWAY_BASE_URL`, header `x-api-key: GATEWAY_ADMIN_KEY`)

Response envelope: `{ code, message, data }`.

- `GET /api/v1/admin/accounts?page=N&page_size=100` → `data: { items, total, page, page_size, pages }`.
  Never ask for more than 100 per page (a larger value silently becomes 20). Fields per item:
  `id, name, platform, type, concurrency, status, schedulable, rate_limit_reset_at, overload_until,
  temp_unschedulable_until, credentials.email, extra.email`.
- `POST /api/v1/admin/accounts/usage/batch` body `{ "account_ids": [...<=100], "force": false }` →
  `data: { usage: { "<id>": { five_hour, seven_day, seven_day_sonnet, thirty_day, ... } }, errors: { "<id>": msg } }`;
  each window has `utilization`, `resets_at`.
- `GET /api/v1/admin/ops/concurrency` (global permission `ops.read`) → per-account `current_in_use`, `max_capacity`.
  Optional: when it fails, report `capacity.current = null`.
- Login (no key): `POST /api/v1/auth/login`, then `GET /api/v1/auth/me` with `Authorization: Bearer <access_token>`.

Scoped key permissions (one rule covering all accounts: every account type, `all_groups` + `include_ungrouped`):
`accounts.read`, `accounts.identity.read`, `accounts.usage.read`; global: `ops.read`.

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
- A refresh has two stages that each write the row by themselves: the list (accounts + concurrency, usage carried
  over by account id) and usage. Accounts in a failed usage chunk keep the usage they had; a failed list stage
  leaves the list as it was. Gateway calls of a refresh get 20 s each (login calls keep 10 s).
- The lease (`refresh_started_at`) lasts 45 s, is released when the refresh ends, and is checked on every write, so
  a refresh that outlived it cannot overwrite its successor.
