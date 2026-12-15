/**
 * Backfills the Advanced-search columns and the contact name on carrier_index.
 *
 * A full sync rewrites every column of every row, which is far too slow when the
 * only change is a new set of columns (and full syncs currently cannot finish
 * while DOT throttles the census). This fetches just the fields it needs and
 * runs a set-based `UPDATE ... FROM jsonb_to_recordset(...)`, touching only rows
 * whose `cargo_flags` is still NULL — that column is always written (0 when the
 * carrier lists no cargo codes), so it doubles as the "not backfilled yet" mark
 * and makes the run resumable with `--offset`.
 *
 * Usage:
 *   npm run backfill:carrier-filters
 *   npm run backfill:carrier-filters -- --offset 500000
 *   npm run backfill:carrier-filters -- --limit 20000
 *
 * Env (from .env.local or the environment):
 *   CARRIER_INDEX_DATABASE_URL_UNPOOLED  direct Neon connection
 *   DOT_APP_TOKEN                        Socrata app token
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import pg from 'pg';

const CENSUS = 'https://datahub.transportation.gov/resource/az4n-8mr2.json';

/**
 * Order defines the bit positions in `carrier_index.cargo_flags`.
 * Keep in sync with CARGO_MAP in app/api/search/route.ts.
 */
const CARGO_COLUMNS = [
  'crgo_genfreight',
  'crgo_household',
  'crgo_metalsheet',
  'crgo_motoveh',
  'crgo_drivetow',
  'crgo_logpole',
  'crgo_bldgmat',
  'crgo_mobilehome',
  'crgo_machlrg',
  'crgo_produce',
  'crgo_liqgas',
  'crgo_intermodal',
  'crgo_passengers',
  'crgo_oilfield',
  'crgo_livestock',
  'crgo_grainfeed',
  'crgo_coalcoke',
  'crgo_meat',
  'crgo_garbage',
  'crgo_usmail',
  'crgo_chem',
  'crgo_drybulk',
  'crgo_coldfood',
  'crgo_beverages',
  'crgo_paperprod',
  'crgo_utility',
  'crgo_farmsupp',
  'crgo_construct',
  'crgo_waterwell',
  // Not a crgo_* column, but the card shows it next to them.
  'hm_ind',
];

const SELECT_FIELDS = [
  'dot_number',
  'carrier_operation',
  'safety_rating',
  'prior_revoke_flag',
  'phy_nationality_indicator',
  'phy_zip',
  ...CARGO_COLUMNS,
  'docket2prefix',
  'docket2',
  'docket2_status_code',
  'docket3prefix',
  'docket3',
  'docket3_status_code',
  'company_officer_1',
];

const PAGE_SIZE = Math.min(Number(process.env.BACKFILL_PAGE_SIZE || 5000), 20000);
const BATCH_SIZE = 1000;
// The free Neon project is capped at 1 GB. Updating ~2.2 M rows creates dead
// tuples faster than the default autovacuum reclaims them, so vacuum early and
// stop before the cap instead of corrupting the run.
const DB_VACUUM_BYTES = 780 * 1024 * 1024;
const DB_ABORT_BYTES = 900 * 1024 * 1024;

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..');

function loadEnv() {
  try {
    const raw = readFileSync(join(root, '.env.local'), 'utf8');
    for (const line of raw.split(/\r?\n/)) {
      const match = line.match(/^([A-Z0-9_]+)=(.*)$/);
      if (match && !process.env[match[1]]) process.env[match[1]] = match[2];
    }
  } catch {
    // .env.local is optional when the variables are already in the environment.
  }
}

loadEnv();

const connectionString =
  process.env.CARRIER_INDEX_DATABASE_URL_UNPOOLED || process.env.CARRIER_INDEX_DATABASE_URL;
const token = process.env.DOT_APP_TOKEN || '';
if (!connectionString) {
  console.error('CARRIER_INDEX_DATABASE_URL_UNPOOLED is not set');
  process.exit(1);
}

const args = process.argv.slice(2);
const offsetIndex = args.indexOf('--offset');
const startOffset = offsetIndex >= 0 ? Math.max(0, Number(args[offsetIndex + 1]) || 0) : 0;
const limitIndex = args.indexOf('--limit');
const limitArg = limitIndex >= 0 ? Number(args[limitIndex + 1]) : NaN;
const maxRows = Number.isFinite(limitArg) && limitArg > 0 ? limitArg : Infinity;
const pageSize = maxRows === Infinity ? PAGE_SIZE : Math.min(PAGE_SIZE, maxRows);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function fetchPage(offset) {
  const url = `${CENSUS}?${new URLSearchParams({
    $limit: String(pageSize),
    $offset: String(offset),
    $select: SELECT_FIELDS.join(','),
    $order: 'dot_number',
    $where: "status_code='A'",
  })}`;

  for (let attempt = 1; ; attempt++) {
    let res;
    try {
      res = await fetch(url, {
        headers: token ? { 'X-App-Token': token } : {},
        signal: AbortSignal.timeout(180_000),
      });
    } catch (error) {
      if (attempt >= 12) throw error;
      const wait = Math.min(30_000 * attempt, 180_000);
      console.log(
        `  network error (${error instanceof Error ? error.message : String(error)}) - retrying in ${wait / 1000}s (attempt ${attempt})`
      );
      await sleep(wait);
      continue;
    }
    if (res.ok) return res.json();
    const retryable = res.status === 429 || res.status >= 500;
    if (!retryable || attempt >= 12) {
      throw new Error(`Socrata ${res.status}: ${(await res.text()).slice(0, 300)}`);
    }
    const wait = Math.min(30_000 * attempt, 180_000);
    console.log(`  HTTP ${res.status} - retrying in ${wait / 1000}s (attempt ${attempt})`);
    await sleep(wait);
  }
}

const one = (value) => {
  const text = String(value ?? '').trim().toUpperCase();
  return text ? text[0] : null;
};

const int = (value) => {
  const digits = String(value ?? '').replace(/\D/g, '');
  if (!digits) return null;
  const n = Number(digits);
  return Number.isFinite(n) ? n : null;
};

const zip = (value) => {
  const digits = String(value ?? '').replace(/\D/g, '').slice(0, 5);
  return digits.length === 5 ? Number(digits) : null;
};

const flagged = (value) => value === 'X' || value === 'Y' || value === true;

function mapRow(row) {
  const dot = Number(row.dot_number);
  if (!Number.isFinite(dot) || dot <= 0) return null;

  let cargoFlags = 0;
  CARGO_COLUMNS.forEach((column, bit) => {
    if (flagged(row[column])) cargoFlags |= 1 << bit;
  });

  const officer =
    String(row.company_officer_1 ?? '')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 80) || null;

  return {
    dot_number: dot,
    carrier_operation: one(row.carrier_operation),
    safety_rating: one(row.safety_rating),
    prior_revoke_flag: one(row.prior_revoke_flag),
    nationality: one(row.phy_nationality_indicator),
    phy_zip: zip(row.phy_zip),
    cargo_flags: cargoFlags,
    docket2_prefix: one(row.docket2prefix),
    docket2: int(row.docket2),
    docket2_status: one(row.docket2_status_code),
    docket3_prefix: one(row.docket3prefix),
    docket3: int(row.docket3),
    docket3_status: one(row.docket3_status_code),
    company_officer_1: officer,
  };
}

const UPDATE_SQL = `UPDATE carrier_index AS c
   SET carrier_operation = v.carrier_operation,
       safety_rating     = v.safety_rating,
       prior_revoke_flag = v.prior_revoke_flag,
       nationality       = v.nationality,
       phy_zip           = v.phy_zip,
       cargo_flags       = v.cargo_flags,
       docket2_prefix    = v.docket2_prefix,
       docket2           = v.docket2,
       docket2_status    = v.docket2_status,
       docket3_prefix    = v.docket3_prefix,
       docket3           = v.docket3,
       docket3_status    = v.docket3_status,
       company_officer_1 = v.company_officer_1
  FROM jsonb_to_recordset($1::jsonb) AS v(
    dot_number integer,
    carrier_operation char(1),
    safety_rating char(1),
    prior_revoke_flag char(1),
    nationality char(1),
    phy_zip integer,
    cargo_flags integer,
    docket2_prefix char(2),
    docket2 integer,
    docket2_status char(1),
    docket3_prefix char(2),
    docket3 integer,
    docket3_status char(1),
    company_officer_1 text
  )
  WHERE c.dot_number = v.dot_number AND c.cargo_flags IS NULL`;

async function fillBatch(client, rows) {
  const { rowCount } = await client.query(UPDATE_SQL, [JSON.stringify(rows)]);
  return rowCount ?? 0;
}

/** Writes a progress/ready marker the API reads to avoid empty filter results. */
async function setMeta(client, key, value) {
  await client.query(
    `INSERT INTO carrier_index_meta (key, value, updated_at) VALUES ($1, $2, now())
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`,
    [key, value]
  );
}

const client = new pg.Client({ connectionString });
await client.connect();

let offset = startOffset;
let fetched = 0;
let filled = 0;

try {
  // Make sure the new columns exist even if the schema file was not re-applied.
  await client.query(readFileSync(join(root, 'db', 'carrier-index.sql'), 'utf8'));

  const before = await client.query(
    'SELECT count(*) FILTER (WHERE cargo_flags IS NULL)::int AS pending, count(*)::int AS rows FROM carrier_index'
  );
  const totalRows = before.rows[0].rows;
  const filledAtStart = totalRows - before.rows[0].pending;
  console.log(
    `Filter backfill: offset=${startOffset} page=${pageSize} pending=${before.rows[0].pending}`
  );

  while (fetched < maxRows) {
    const page = await fetchPage(offset);
    if (!Array.isArray(page) || page.length === 0) break;

    const rows = [];
    for (const row of page) {
      const mapped = mapRow(row);
      if (mapped) rows.push(mapped);
    }

    fetched += page.length;
    for (let index = 0; index < rows.length; index += BATCH_SIZE) {
      filled += await fillBatch(client, rows.slice(index, index + BATCH_SIZE));
    }

    offset += page.length;

    const size = await client.query('SELECT pg_database_size(current_database()) AS bytes');
    const bytes = Number(size.rows[0].bytes);
    console.log(
      `  fetched ${page.length}, filled ${filled} total (offset ${offset}, db ${(bytes / 1024 / 1024).toFixed(0)} MB)`
    );
    await setMeta(client, 'filters_progress', `${filledAtStart + filled}/${totalRows}`);

    if (bytes > DB_ABORT_BYTES) {
      throw new Error(
        `database is ${(bytes / 1024 / 1024).toFixed(0)} MB; aborting before the 1 GB cap`
      );
    }
    if (bytes > DB_VACUUM_BYTES) {
      console.log('  database above 780 MB - vacuuming before the next page');
      await client.query('VACUUM (ANALYZE) carrier_index');
    }

    if (page.length < pageSize || fetched >= maxRows) break;
    await sleep(2000);
  }

  const stats = await client.query(
    `SELECT count(*)::int AS rows,
            count(cargo_flags)::int AS backfilled,
            count(company_officer_1)::int AS with_officer,
            count(phy_zip)::int AS with_zip,
            count(safety_rating)::int AS with_rating,
            pg_size_pretty(pg_database_size(current_database())) AS db_size
       FROM carrier_index`
  );
  const row = stats.rows[0];
  console.log(
    `Done: backfilled=${row.backfilled}/${row.rows} officer=${row.with_officer} zip=${row.with_zip} rating=${row.with_rating} database=${row.db_size} filled=${filled}`
  );
  if (row.backfilled < row.rows) {
    console.log(
      `  ${row.rows - row.backfilled} rows still pending - rerun to continue (the run is resumable)`
    );
  } else {
    await setMeta(client, 'filters_backfilled_at', new Date().toISOString());
    console.log('  filter columns complete - Advanced filters now answer locally');
  }
} catch (error) {
  console.error('Backfill failed:', error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
} finally {
  await client.end();
}

