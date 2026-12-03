-- Server-side session records, so sessions can be revoked before the cookie expires
-- (logout, member disabled/deleted, binding reset). The cookie carries the random id.
CREATE TABLE sessions (
  id TEXT PRIMARY KEY,
  uid INTEGER NOT NULL,         -- gateway user id
  email TEXT NOT NULL,
  role TEXT NOT NULL,           -- 'admin' | 'member'
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  revoked INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX idx_sessions_email ON sessions (email);
CREATE INDEX idx_sessions_expires_at ON sessions (expires_at);
