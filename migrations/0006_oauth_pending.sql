-- A started authorization survives a page reload: the flow keeps what is needed to show it again
-- (the link and, without credentials, the proxy). oauth_flows.state gains the value 'canceled'.
ALTER TABLE oauth_flows ADD COLUMN auth_url TEXT;      -- the link, so a pending flow can be shown again
ALTER TABLE oauth_flows ADD COLUMN proxy_label TEXT;   -- '<protocol>://<host>:<port>' without credentials; NULL = no proxy
