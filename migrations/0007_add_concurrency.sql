-- The concurrency of an added account is its own number, no longer copied from the template.
ALTER TABLE members ADD COLUMN add_concurrency INTEGER NOT NULL DEFAULT 4;  -- concurrency of the accounts this member adds
ALTER TABLE oauth_flows ADD COLUMN concurrency INTEGER;                      -- decided at start; NULL on flows started before this change
