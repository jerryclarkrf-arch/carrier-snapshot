# Carrier search index

An always-available name search for **active** carriers, stored in a separate
free Neon project so search does not depend on DOT's throttled census feed.

- Project: `carrier-index` (Neon, `aws-us-east-2`)
- Table: `carrier_index` — ~15 list-view fields for ~2.25 M active carriers
- Search: Postgres full-text (word/prefix matching) — typically < 100 ms warm
- Email is stored on the index row and returned with results (masked for
  signed-out users); the remaining detail fields (owner, cargo, full addresses)
  are fetched per carrier by `GET /api/carrier?dot=…` when a result card is
  expanded

## Search order

`/api/search` asks the **live census first** and falls back to the stores:

```
1. census   (capped at CENSUS_FIRST_TIMEOUT_MS, default 2500 ms;
             an already-throttled feed fails in ms thanks to the circuit breaker)
2. carrier-index  (DOT-active)   — every filter below answers here
3. carrier-inactive               — for exact DOT/MC and dotStatus=inactive|any
4. SAFER                         — last resort for simple name / DOT lookups
```

An abandoned census request is aborted (`AbortController`), so a throttled feed
never leaves fetches running behind the answer. DB answers are cached for 60 s
(so the census is retried promptly) while census answers keep the 1 h cache.

Set `CENSUS_FIRST_TIMEOUT_MS=1` to force the fallback path when testing.

| Filter | Index | Notes |
|---|---|---|
| Company name / DBA | yes | word-prefix full-text match |
| USDOT, docket, docket prefix | yes | docket matches slots 1, 2 and 3 |
| Phone, city, state | yes | phone: ten digits = exact, fewer = prefix; city prefix |
| ZIP | yes | 5 digits exact, fewer = prefix range |
| Country (US / CA / MX) | yes | `nationality`; US includes nulls |
| Authority `active`, `inactive` | yes | docket slot 1 |
| Authority `pending`, `none` | yes | any slot / all slots empty |
| Authority role (MC / MX / FF) | yes | any slot with active or pending authority |
| Added date range, power units, drivers | yes | numeric / date ranges |
| Fleet size (A-Z) | yes | derived from `power_units`, no extra column |
| Cargo (29 codes) | yes | single `cargo_flags` bitmask |
| Safety rating, operation type | yes | `safety_rating`, `carrier_operation` |
| Prior revocation | yes | `prior_revoke_flag = 'Y'` |
| Contact name | yes | prefix match, backed by a `text_pattern_ops` index |

Text filters use word-prefix matching, so `FALCON` matches `FALCON TRUCKING`
while `ALCON` does not; contact names match by prefix for the same reason.

The simple lookup detects a phone number itself: any input made only of digits
and phone punctuation with ten or more digits — `(678) 690-0291`, `678.690.0291`,
`+1 678 690 0291` — is matched against `phone` (the last ten raw digits) instead
of being sent to full-text search. Both stores keep `phone` as ten raw digits,
so ten digits are an equality match and fewer are a prefix match.

**DOT status** is separate from authority status: `status` filters the docket,
while `dotStatus=active|inactive|any` chooses the store (`any` merges both and
says so, because paging across two projects is approximate).

### Index storage budget

Measured on the active store (2,239,955 rows, 749 MB table + indexes, ~757 MB
database) by building each index over a copy of the searchable columns:

| Index | Purpose | Size |
|---|---|---|
| `carrier_index_name_fts_idx` (GIN, exists) | company name / DBA word-prefix search | 57 MB |
| `carrier_index_docket_idx` (btree `docket_digits`, exists) | MC / docket number (slot 1) | 44 MB |
| `carrier_index_state_idx` (btree, exists) | state filter | 69 MB |
| `carrier_index_officer_idx` (btree, exists) | contact prefix | 98 MB |
| **`phone` btree (missing)** | phone equality — turns a ~500 ms scan into ~1 ms | **65 MB** |
| `upper(legal_name) text_pattern_ops` (optional) | name *prefix* via btree | 86 MB |
| `legal_name gin_trgm_ops` (optional) | name *substring* (`LIKE '%falcon%'`) | 97 MB |

Company name and MC are **already indexed**, so they cost nothing extra. The only
cheap win left is phone:

```sql
CREATE INDEX CONCURRENTLY IF NOT EXISTS carrier_index_phone_idx
  ON carrier_index (phone);
```

65 MB raises the database from 757 MB to ~822 MB, inside the ~850 MB target but
leaving little room for bloat — check `pg_database_size` first. Without it a
phone lookup is a ~500 ms sequential scan, which is why it was left out.


The Advanced columns are filled by `npm run backfill:carrier-filters`, which
writes `filters_backfilled_at` into `carrier_index_meta` when every row is done.
Until then `/api/search` refuses those filters and says the columns are still
loading, instead of comparing against NULL and silently returning nothing.
`/api/health/index` exposes the same state as `filterColumns`.

## Inactive carriers (separate project)

DOT-inactive carriers live in their own Neon project: the free plan allows
**1 GB per project, 20 GB per account**, so a second project keeps each store
inside its own allowance instead of sharing one cap. The schema is identical
(`db/carrier-index.sql`), so one query builder serves both.

```bash
npm run sync:carrier-index -- --scope inactive   # DOT-inactive project
```

`--scope inactive` selects `CARRIER_INACTIVE_DATABASE_URL(_UNPOOLED)` and pages
`status_code<>'A'`; its delta uses `mcsipdate` (revocation almost always follows
an MCS-150 update) because inactive carriers rarely get a new `add_date`.

Until `CARRIER_INACTIVE_DATABASE_URL` is set, `dotStatus=inactive|any` returns a
clear 503 instead of pretending those carriers do not exist.

## Resumable full refresh

A full pass pages by `dot_number` (keyset, not `$offset`) and stores the last
USDOT it reached in `carrier_index_meta.full_sync_cursor`. `--max-minutes N`
stops cleanly and exits **3** to mean "call me again"; the weekly workflow loops
up to three times and the next scheduled run continues from the cursor.

Exit **3** is also returned for a *retryable interruption* — a terminated or
dropped database session (`57P01`, `ECONNRESET`, `ENOTFOUND`, `ETIMEDOUT`, …).
That is the failure that killed the 2026-12-09 run at offset 580,000 after five
minutes of census silence; the cursor is saved after every page, so the retry
resumes instead of starting over. The delta workflow uses the same 3-attempt
loop, and `carrier-index` runs at **0.25–2 CU** so a bulk write is not resource
starved.

A `--limit` run is a sample: it exits 0 and never pins the resume cursor.

Deletion of carriers that are no longer active only runs when a pass completes in
a single run, because the `seen_dots` temp table is per-run. Stale `running` rows
older than six hours are marked `error (abandoned)` at the start of every run,
which is what previously hid the fact that full refreshes were dying.


## Census outages

The census is the one dataset that has to be treated as optional: it returns
HTTP 429 at the source for hours at a time (verified with and without an app
token, from multiple IPs/countries, while every other DOT dataset answers in
under a second — so it is a dataset-level limit, not a quota or geo block).

`lib/soda.ts` keeps a per-resource cooldown: the first 429 or timeout opens a
60 s gate, so repeat searches fail in milliseconds instead of queueing behind the
throttled feed. `/api/health/dot` bypasses the gate and reports `host` and
`cooldown`, so it always shows the live upstream state. `/api/carrier` merges the
index row with SAFER, which keeps detail cards populated while the census is
unavailable.

### Host migration (deadline 2026-12-22)

Socrata marks `data.transportation.gov` deprecated with a hard sunset of
**22 Dec 2026**. The same dataset ids are published authoritatively on
`datahub.transportation.gov`; `lib/dot-api.ts` is the single place that builds
those URLs, and the sync scripts point at the hub as well.

## Environment

| Variable | Where | Purpose |
|---|---|---|
| `CARRIER_INDEX_DATABASE_URL` | Vercel + `.env.local` | Pooled connection, DOT-active store |
| `CARRIER_INDEX_DATABASE_URL_UNPOOLED` | `.env.local`, GitHub Actions secret | Direct connection for schema + sync |
| `CARRIER_INACTIVE_DATABASE_URL` | Vercel + `.env.local` | Pooled connection, DOT-inactive store |
| `CARRIER_INACTIVE_DATABASE_URL_UNPOOLED` | `.env.local`, GitHub Actions secret | Direct connection for the inactive sync |
| `SEARCH_INDEX_ENABLED` | Vercel + `.env.local` | `true` routes searches to the index |
| `DOT_APP_TOKEN` | Vercel, `.env.local`, GitHub Actions secret | Socrata app token |

Leave `SEARCH_INDEX_ENABLED` unset until the first sync has finished; searches
then keep using the live census and SAFER exactly as before. The inactive store
is optional: without `CARRIER_INACTIVE_DATABASE_URL`, `dotStatus=inactive|any`
returns a clear 503 and active searches are unaffected.

### Pooled vs direct (`_UNPOOLED`)

Every Neon project exposes **two connection strings for the same database**:

| Variable suffix | Host looks like | Used for |
|---|---|---|
| `DATABASE_URL` (pooled) | `ep-xxx-pooler.c-8.us-east-2.aws.neon.tech` | the app at runtime — PgBouncer keeps serverless functions from exhausting connections |
| `DATABASE_URL_UNPOOLED` (direct) | `ep-xxx.c-8.us-east-2.aws.neon.tech` | DDL, syncs, backfills — transaction-mode pooling breaks `CREATE INDEX`, `VACUUM` and very long transactions |

Both point at the same data; the direct one is not "another database". Get them
from Console → Project → **Connect**, or:

```bash
neon api "/projects/<project-id>/connection_uri?database_name=neondb&role_name=neondb_owner&pooled=true"
neon api "/projects/<project-id>/connection_uri?database_name=neondb&role_name=neondb_owner&pooled=false"
```

For the `carrier-inactive` project (id `long-cherry-10147328`) that means:

```dotenv
CARRIER_INACTIVE_DATABASE_URL=postgresql://...@ep-wild-salad-bdm76pa3-pooler.c-8.us-east-2.aws.neon.tech/neondb?sslmode=require
CARRIER_INACTIVE_DATABASE_URL_UNPOOLED=postgresql://...@ep-wild-salad-bdm76pa3.c-8.us-east-2.aws.neon.tech/neondb?sslmode=require
```

(`...` stands for the role password; copy the full strings rather than retyping
them. The direct host is the same string without `-pooler`.)

## Commands

```bash
npm run apply:carrier-index-schema    # create/refresh tables and indexes
npm run sync:carrier-index            # full sync of active carriers (slow: 1-3 h)
npm run sync:carrier-index -- --delta-days 2   # only carriers added recently
npm run sync:carrier-index -- --limit 5000     # small test run (skips deletion)
npm run sync:carrier-index -- --offset 150000  # legacy offset window
npm run sync:carrier-index -- --max-minutes 100 --restart  # full refresh from row one
npm run sync:carrier-index -- --scope inactive # DOT-inactive project
npm run backfill:carrier-email                 # fast email-only fill for existing rows
npm run backfill:carrier-email -- --offset 200000  # resume the email backfill
npm run backfill:carrier-filters               # Advanced columns + contact (resumable)
```

The sync is resumable and incremental: it upserts only changed rows and removes
carriers that are no longer active using a temp-table anti-join. Socrata
throttles in long windows, so the script waits up to 3 minutes between retries.

`backfill:carrier-filters` is the one-off load for the Advanced columns and the
contact name: it pages `dot_number` plus just those fields, updates only rows
whose `cargo_flags` is still NULL, and is safe to rerun — the fork's daily
workflow continues it until it finishes.

`backfill:carrier-email` is the fast repair path for the `email` column: it
fetches only `dot_number,email_address` for active carriers and runs a set-based
`UPDATE … FROM unnest(...)` against rows where `email IS NULL`, without
rewriting whole rows. The weekly full sync also fills email for new rows; use
the backfill after a long gap or when coverage needs to catch up quickly.

## Storage

The free plan allows **1 GB per project, 20 GB per account** (100 projects, 100
CU-hours per project). Measured on 2026-12-14, after the Advanced columns were
added:

| Object | Size |
|---|---|
| `carrier_index` table + indexes | **749 MB** |
| database total | **757 MB** |
| rows | 2,239,955 DOT-active carriers |
| `pkey` / `name_fts` / `state` / `docket` / `officer` indexes | 94 / 55 / 48 / 41 / 15 MB |
| `email` populated | 1,715,850 rows |
| filter columns | 100% backfilled (`filters_backfilled_at` set) |

The old `(state, city)` index was 109 MB and could not serve the city filter (a
leading-wildcard `LIKE`), so it was replaced by a plain `state` index; that is
where the room for the officer index came from. Keep the project under ~850 MB:
if it approaches the cap, either drop `dba_name` from the indexed expression or
move it to Neon Launch (`$0.35/GB-month`).

The inactive store is a separate project with its own 1 GB: it reached **363 MB /
1.38 M rows** on its first pass and continues from its saved cursor.

## Automatic refresh

The FMCSA census file is fully rewritten **weekly (Wednesdays around 12:00 UTC)**,
while **new carriers are added daily** (~300–550 per weekday). The index therefore
uses four jobs:

| Workflow | Schedule (UTC) | Mode |
|---|---|---|
| `sync-carrier-index.yml` | Wednesdays **13:00** | Full refresh: insert/update/remove all active carriers (resumable, 3 × 100 min) |
| `sync-carrier-index-delta.yml` | **Daily 13:00** | `--delta-days 2`: new carriers only, no deletion |
| `sync-carrier-inactive.yml` | Wednesdays **15:00** | `--scope inactive`: full refresh of the DOT-inactive project |
| `backfill-carrier-filters.yml` | **Daily 14:00** | `backfill:carrier-filters`, resumable, stops once complete |

They share the `carrier-index-sync` concurrency group so they never overlap
(the full run deletes inactive carriers, which must not race a delta insert).

### Keeping the schedules enabled

GitHub disables *scheduled* workflows in a public repository after **60 days
without a push**. `keepalive.yml` runs on the 1st of each month and pushes an
**empty commit** (`0 files, 0 lines`) with `[skip ci]`, which resets that timer
without changing any file and without triggering CI or a Vercel deploy. A manual
dispatch or a tag does not reset the timer - only a push does - so the empty
commit is the smallest keep-alive that actually works.

> **Where these run:** GitHub Actions on the upstream account is locked for
> billing, so the schedules currently execute from the public fork
> `rizwandigitaltribe-byte/carrier-snapshot`. See
> [run-sync-from-fork.md](./run-sync-from-fork.md) for secrets, manual runs,
> verification and troubleshooting. The workflow files here remain the source of
> truth; the fork must be synced (**Sync fork → Update branch**) after any
> workflow or sync-script change.

Add these repository secrets (Settings → Secrets and variables → Actions) before
the schedules do any work; until then the workflows log a warning and skip:

- `CARRIER_INDEX_DATABASE_URL_UNPOOLED`
- `CARRIER_INACTIVE_DATABASE_URL_UNPOOLED` (only for the inactive workflow)
- `DOT_APP_TOKEN`

Minutes used: the weekly full run is ~150 min/week, the daily delta ~1 min/day —
roughly 680 of the 2,000 monthly minutes on a private repo.

## Rolling back

Unset `SEARCH_INDEX_ENABLED` (or set it to `false`) and redeploy. Name searches
fall back to the live census + SAFER path automatically; a failing index query
already falls through to that path at runtime.
