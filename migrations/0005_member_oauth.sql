-- Members who are allowed to can add an Anthropic account through the gateway's OAuth endpoints.
-- (0004 belongs to another change.)
ALTER TABLE members ADD COLUMN can_add_accounts INTEGER NOT NULL DEFAULT 0;
ALTER TABLE members ADD COLUMN add_template_account_id INTEGER;            -- gateway account id to copy settings from
ALTER TABLE member_accounts ADD COLUMN source TEXT NOT NULL DEFAULT 'assigned';  -- 'assigned' | 'authorized'
CREATE TABLE oauth_flows (
  id TEXT PRIMARY KEY,                 -- random; the browser knows it as flow_id
  uid INTEGER NOT NULL,                -- gateway user id of the session that started it
  email TEXT NOT NULL,
  member_id INTEGER,                   -- NULL when an admin started it
  gateway_session_id TEXT NOT NULL,    -- '' while the link is still being made (a reserved slot)
  template_account_id INTEGER NOT NULL,
  proxy_id INTEGER,
  state TEXT NOT NULL DEFAULT 'pending',   -- pending | exchanging | done | failed
  account_id INTEGER,                  -- set when done; on a failed flow: its account was taken over by a later flow
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,         -- created_at + 25 minutes (inside the gateway's 30)
  claimed_at INTEGER,                  -- when finish claimed it; an 'exchanging' flow counts as running for 3 minutes
  identity TEXT                        -- the Claude account, known after the exchange: 'uuid:<account_uuid>' or 'email:<address>'
);
CREATE INDEX idx_oauth_flows_uid_created ON oauth_flows (uid, created_at);
CREATE INDEX idx_oauth_flows_identity ON oauth_flows (identity);
CREATE INDEX idx_oauth_flows_member_state ON oauth_flows (member_id, state);
-- Every start that went as far as asking the gateway, whether a link came out or not.
CREATE TABLE oauth_start_attempts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  uid INTEGER NOT NULL,                -- gateway user id
  at INTEGER NOT NULL
);
CREATE INDEX idx_oauth_start_attempts_uid_at ON oauth_start_attempts (uid, at);
