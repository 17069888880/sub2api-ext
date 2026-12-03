-- Login attempts, for brute-force throttling per client network and per email.
-- Every login reaches the gateway from Cloudflare's addresses, so the gateway's own per-IP
-- limit cannot tell attackers apart. A row is written *before* the gateway call and counted
-- in the same transaction, so parallel requests cannot all slip under the limit; it is deleted
-- again when the attempt turns out to be a genuine success (or a gateway outage).
CREATE TABLE login_attempts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ip TEXT NOT NULL,      -- IPv4 address, or the /64 prefix of an IPv6 address
  email TEXT NOT NULL,   -- trimmed, lowercased
  at INTEGER NOT NULL
);
CREATE INDEX idx_login_attempts_ip_at ON login_attempts (ip, at);
CREATE INDEX idx_login_attempts_email_at ON login_attempts (email, at);
CREATE INDEX idx_login_attempts_at ON login_attempts (at);
