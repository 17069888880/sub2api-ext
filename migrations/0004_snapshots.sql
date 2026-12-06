-- Last known gateway data, so pages render at once and the slow gateway is only waited for in
-- the background. One row per snapshot; the body holds unmasked rows (masking happens per request).
CREATE TABLE snapshots (
  key TEXT PRIMARY KEY,                           -- 'accounts'
  body TEXT NOT NULL,                             -- JSON: { accounts, updated_at, usage_updated_at }; '' until the first load finishes
  updated_at INTEGER NOT NULL,                    -- ms; when the account list in body was fetched
  refresh_started_at INTEGER NOT NULL DEFAULT 0   -- ms; lease so only one refresh runs at a time
);
