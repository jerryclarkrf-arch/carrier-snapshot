-- Admin console: audit trail for manual actions + census probe history.
--
-- The admin page is gated by ADMIN_EMAILS (see lib/admin/auth.ts). Every manual
-- action is recorded here so "who triggered the refresh at 14:02" is answerable
-- without reading GitHub's audit log.

CREATE TABLE IF NOT EXISTS admin_actions (
  id         BIGSERIAL PRIMARY KEY,
  user_email TEXT NOT NULL,
  action     TEXT NOT NULL,
  target     TEXT,
  status     TEXT NOT NULL DEFAULT 'ok',
  detail     TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_admin_actions_time ON admin_actions (created_at DESC);

-- One row per manual "Probe census" click, so the page can show the last result
-- without spending a census request on every page view.
CREATE TABLE IF NOT EXISTS census_health_checks (
  id         BIGSERIAL PRIMARY KEY,
  ok         BOOLEAN NOT NULL,
  status     INTEGER,
  latency_ms INTEGER,
  message    TEXT,
  checked_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_census_health_time ON census_health_checks (checked_at DESC);
