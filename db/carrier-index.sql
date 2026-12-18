-- Carrier search index (free-tier Neon project).
--
-- Holds only the fields needed to render search-result cards for ACTIVE
-- carriers. Full records are fetched on demand from the live FMCSA census.
-- Idempotent: safe to re-run.

CREATE TABLE IF NOT EXISTS carrier_index (
  dot_number     integer PRIMARY KEY,
  legal_name     text NOT NULL,
  dba_name       text,
  city           text,
  state          char(2),
  status_code    char(1) NOT NULL,
  docket         text,
  docket_prefix  char(2),
  docket_digits  integer,
  docket_status  char(1),
  phone          text,
  email          text,
  power_units    integer,
  drivers        integer,
  add_date       date,
  mcs150_date    date
);

-- Marks when a row was last seen in a full sync. Rows not seen are removed, and
-- incremental upserts avoid rewriting unchanged rows (keeps WAL/history small).
ALTER TABLE carrier_index ADD COLUMN IF NOT EXISTS synced_at timestamptz NOT NULL DEFAULT now();
ALTER TABLE carrier_index ADD COLUMN IF NOT EXISTS email text;

-- Word-based search over legal and DBA names. An expression index avoids
-- storing a separate tsvector column (saves ~150 MB at this row count).
CREATE INDEX IF NOT EXISTS carrier_index_name_fts_idx ON carrier_index USING gin (
  (setweight(to_tsvector('simple', coalesce(legal_name, '')), 'A') ||
   setweight(to_tsvector('simple', coalesce(dba_name, '')), 'B'))
);

CREATE INDEX IF NOT EXISTS carrier_index_docket_idx ON carrier_index (docket_digits);

-- ---------------------------------------------------------------------------
-- Advanced-search fields + contact (added 2026-12-14).
--
-- Every column here exists because the live census can no longer answer the
-- query: DOT rate-limits the Company Census File to HTTP 429 for hours at a
-- time (with or without an app token), so the index has to answer the Advanced
-- page on its own. See docs/carrier-index.md.
-- ---------------------------------------------------------------------------
ALTER TABLE carrier_index ADD COLUMN IF NOT EXISTS carrier_operation char(1);
ALTER TABLE carrier_index ADD COLUMN IF NOT EXISTS safety_rating char(1);
ALTER TABLE carrier_index ADD COLUMN IF NOT EXISTS prior_revoke_flag char(1);
-- 1 char: 'U' US, 'C' Canada, 'M' Mexico (census phy_nationality_indicator).
ALTER TABLE carrier_index ADD COLUMN IF NOT EXISTS nationality char(1);
-- First five digits of the census phy_zip, so "90210" is an integer comparison.
ALTER TABLE carrier_index ADD COLUMN IF NOT EXISTS phy_zip integer;
-- Bitmask over CARGO_COLUMNS, in the order defined by
-- scripts/backfill-carrier-filters.mjs. 0 means "no cargo codes"; NULL means
-- "not backfilled yet", which is how the backfill can be resumed safely.
ALTER TABLE carrier_index ADD COLUMN IF NOT EXISTS cargo_flags integer;
-- Authority slots 2 and 3, needed for "any slot" role/status filters.
ALTER TABLE carrier_index ADD COLUMN IF NOT EXISTS docket2_prefix char(2);
ALTER TABLE carrier_index ADD COLUMN IF NOT EXISTS docket2 integer;
ALTER TABLE carrier_index ADD COLUMN IF NOT EXISTS docket2_status char(1);
ALTER TABLE carrier_index ADD COLUMN IF NOT EXISTS docket3_prefix char(2);
ALTER TABLE carrier_index ADD COLUMN IF NOT EXISTS docket3 integer;
ALTER TABLE carrier_index ADD COLUMN IF NOT EXISTS docket3_status char(1);
-- Contact name. Searchable, so not optional; 80 chars is enough for "LAST, FIRST M".
ALTER TABLE carrier_index ADD COLUMN IF NOT EXISTS company_officer_1 text;

-- (state, city) could not serve the city filter: that filter is a leading-wildcard
-- LIKE, which no btree can use. It occupied ~109 MB, so a plain state index
-- replaces it and the space goes to the officer index below.
DROP INDEX IF EXISTS carrier_index_state_city_idx;
CREATE INDEX IF NOT EXISTS carrier_index_state_idx ON carrier_index (state);

-- Contact search is prefix-only (upper(company_officer_1) LIKE 'SMITH%'), which
-- text_pattern_ops serves. A trigram index would cost another ~200 MB.
CREATE INDEX IF NOT EXISTS carrier_index_officer_idx
  ON carrier_index (upper(company_officer_1) text_pattern_ops);

-- The email backfill and full syncs rewrite many rows and create dead tuples.
-- On the 1 GB free project, reclaim them at ~2% dead rows instead of the
-- default 20%, so the database size stays safely below the cap.
ALTER TABLE carrier_index SET (autovacuum_vacuum_scale_factor = 0.02, autovacuum_vacuum_threshold = 1000);

CREATE TABLE IF NOT EXISTS carrier_index_sync_runs (
  id           bigserial PRIMARY KEY,
  started_at   timestamptz NOT NULL DEFAULT now(),
  finished_at  timestamptz,
  rows_loaded  integer,
  db_size_bytes bigint,
  status       text NOT NULL DEFAULT 'running',
  message      text
);

-- Small key/value store. `filters_backfilled_at` is written once
-- scripts/backfill-carrier-filters.mjs has filled every row, so the API can say
-- "still loading" instead of silently returning zero results for cargo, rating,
-- operation, ZIP, country, contact or authority-role filters.
CREATE TABLE IF NOT EXISTS carrier_index_meta (
  key        text PRIMARY KEY,
  value      text,
  updated_at timestamptz NOT NULL DEFAULT now()
);
