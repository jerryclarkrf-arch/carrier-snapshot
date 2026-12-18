/**
 * Syncs ACTIVE carriers from the FMCSA census into the carrier-index project.
 *
 * Usage:
 *   npm run sync:carrier-index                    # full sync
 *   npm run sync:carrier-index -- --limit 5000    # small test run
 *   npm run sync:carrier-index -- --skip-delete   # keep existing extras
 *   npm run sync:carrier-index -- --scope inactive # DOT-inactive project
 *   npm run sync:carrier-index -- --dots 9972494   # repair specific carriers
 *   npm run sync:carrier-index -- --dots-file missing.txt
 *   npm run sync:carrier-index -- --max-minutes 100 --restart
 *
 * Env (from .env.local or the environment):
 *   CARRIER_INDEX_DATABASE_URL_UNPOOLED   direct Neon connection (active store)
 *   CARRIER_INACTIVE_DATABASE_URL_UNPOOLED  direct Neon connection (--scope inactive)
 *   DOT_APP_TOKEN                         Socrata app token
 *
 * Design notes:
 * - Incremental upsert: unchanged rows are not rewritten, so a weekly run does
 *   not churn WAL/history (the free project has a 1 GB cap).
 * - Removals use a temp table of seen DOT numbers + an anti-join, which is far
 *   cheaper and safer than a full truncate/rebuild.
 * - The whole run is resumable: rerunning simply upserts again.
 */

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import pg from 'pg';

const CENSUS = 'https://datahub.transportation.gov/resource/az4n-8mr2.json';

/**
 * Cargo columns in bit order for `carrier_index.cargo_flags`.
 * Keep in sync with CARGO_COLUMNS in lib/carrier-index.ts.
 */
const CARGO_COLUMNS = [
  'crgo_genfreight', 'crgo_household', 'crgo_metalsheet', 'crgo_motoveh', 'crgo_drivetow',
  'crgo_logpole', 'crgo_bldgmat', 'crgo_mobilehome', 'crgo_machlrg', 'crgo_produce',
  'crgo_liqgas', 'crgo_intermodal', 'crgo_passengers', 'crgo_oilfield', 'crgo_livestock',
  'crgo_grainfeed', 'crgo_coalcoke', 'crgo_meat', 'crgo_garbage', 'crgo_usmail',
  'crgo_chem', 'crgo_drybulk', 'crgo_coldfood', 'crgo_beverages', 'crgo_paperprod',
  'crgo_utility', 'crgo_farmsupp', 'crgo_construct', 'crgo_waterwell', 'hm_ind',
];

const FIELDS = [
  'dot_number',
  'legal_name',
  'dba_name',
  'phy_city',
  'phy_state',
  'status_code',
  'docket1',
  'docket1prefix',
  'docket1_status_code',
  'phone',
  'email_address',
  'power_units',
  'total_drivers',
  'add_date',
  'mcsipdate',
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
const PAGE_SIZE = Math.min(Number(process.env.SYNC_PAGE_SIZE || 20000), 50000);
const BATCH_SIZE = 1000;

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

const args = process.argv.slice(2);
// `--scope inactive` runs the same sync against the DOT-inactive project:
// same schema, `status_code<>'A'` instead of `status_code='A'`.
const scopeIndex = args.indexOf('--scope');
const scope = (scopeIndex >= 0 ? String(args[scopeIndex + 1] || '') : 'active').toLowerCase();
if (scope !== 'active' && scope !== 'inactive') {
  console.error('--scope must be "active" or "inactive"');
  process.exit(1);
}
const connectionString =
  scope === 'inactive'
    ? process.env.CARRIER_INACTIVE_DATABASE_URL_UNPOOLED || process.env.CARRIER_INACTIVE_DATABASE_URL
    : process.env.CARRIER_INDEX_DATABASE_URL_UNPOOLED || process.env.CARRIER_INDEX_DATABASE_URL;
const token = process.env.DOT_APP_TOKEN || '';
if (!connectionString) {
  console.error(
    scope === 'inactive'
      ? 'CARRIER_INACTIVE_DATABASE_URL_UNPOOLED is not set (needed for --scope inactive)'
      : 'CARRIER_INDEX_DATABASE_URL_UNPOOLED is not set'
  );
  process.exit(1);
}

const limitIndex = args.indexOf('--limit');
const limitArg = limitIndex >= 0 ? Number(args[limitIndex + 1]) : NaN;
const maxRows = Number.isFinite(limitArg) && limitArg > 0 ? limitArg : Infinity;
const offsetIndex = args.indexOf('--offset');
const startOffset = offsetIndex >= 0 ? Math.max(0, Number(args[offsetIndex + 1]) || 0) : 0;
const deltaIndex = args.indexOf('--delta-days');
const deltaDays = deltaIndex >= 0 ? Math.max(1, Number(args[deltaIndex + 1]) || 3) : null;
// `--dots 123,456` (or `--dots-file missing.txt`) repairs specific carriers: it
// fetches only those DOT numbers and upserts them, which is how a carrier that
// fell outside the delta window gets loaded without a full pass.
const dotsIndex = args.indexOf('--dots');
const dotsFileIndex = args.indexOf('--dots-file');
const dotList = [
  ...(dotsIndex >= 0 ? String(args[dotsIndex + 1] || '').split(',') : []),
  ...(dotsFileIndex >= 0
    ? (() => {
        try {
          return readFileSync(String(args[dotsFileIndex + 1] || ''), 'utf8').split(/\s+/);
        } catch {
          return [];
        }
      })()
    : []),
]
  .map((value) => Number(String(value).replace(/\D/g, '')))
  .filter((value) => Number.isSafeInteger(value) && value > 0);
const dotsMode = dotList.length > 0;
const DOT_CHUNK = 50;
const deltaSince = deltaDays
  ? new Date(Date.now() - deltaDays * 86_400_000).toISOString().slice(0, 10).replace(/-/g, '')
  : null;
// How long a single run may spend fetching before it stops cleanly. A full pass
// is resumed from `full_sync_cursor` on the next run, so a long DOT-throttled
// refresh no longer has to finish inside one workflow timeout.
const maxMinutesIndex = args.indexOf('--max-minutes');
const maxMinutes = maxMinutesIndex >= 0 ? Math.max(1, Number(args[maxMinutesIndex + 1]) || 0) : 0;
const restartFull = args.includes('--restart');
const skipDelete =
  args.includes('--skip-delete') || maxRows !== Infinity || startOffset > 0 || deltaDays !== null || dotsMode;
const pageSize = deltaDays
  ? Math.min(PAGE_SIZE, 5000)
  : maxRows === Infinity
    ? PAGE_SIZE
    : Math.min(PAGE_SIZE, maxRows);
const modeLabel = dotsMode
  ? `${scope} dots=${dotList.length}`
  : `${scope} ${deltaDays ? `delta ${deltaDays}d since=${deltaSince}` : 'full'}`;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Resumable-refresh bookkeeping. `full_sync_cursor` holds the last dot_number a
 * full pass reached, so a refresh interrupted by DOT throttling continues where
 * it stopped instead of starting over (which is why full runs never finished).
 */
async function metaValue(client, key) {
  const { rows } = await client.query('SELECT value FROM carrier_index_meta WHERE key = $1', [key]);
  return rows[0]?.value ?? null;
}

async function setMeta(client, key, value) {
  await client.query(
    `INSERT INTO carrier_index_meta (key, value, updated_at) VALUES ($1, $2, now())
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`,
    [key, value]
  );
}

async function deleteMeta(client, key) {
  await client.query('DELETE FROM carrier_index_meta WHERE key = $1', [key]);
}

function toInt(value) {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(String(value).replace(/[^\d]/g, ''));
  return Number.isFinite(n) ? n : null;
}

function toDate(value) {
  const digits = String(value ?? '').replace(/\D/g, '');
  if (digits.length !== 8) return null;
  const iso = `${digits.slice(0, 4)}-${digits.slice(4, 6)}-${digits.slice(6, 8)}`;
  return Number.isNaN(new Date(`${iso}T00:00:00Z`).getTime()) ? null : iso;
}

const firstChar = (value) => {
  const text = String(value ?? '').trim().toUpperCase();
  return text ? text[0] : null;
};

const toZip = (value) => {
  const digits = String(value ?? '').replace(/\D/g, '').slice(0, 5);
  return digits.length === 5 ? Number(digits) : null;
};

function cargoFlagsOf(row) {
  let flags = 0;
  CARGO_COLUMNS.forEach((column, bit) => {
    const value = row[column];
    if (value === 'X' || value === 'Y' || value === true) flags |= 1 << bit;
  });
  return flags;
}

function mapRow(row) {
  const dot = toInt(row.dot_number);
  const legalName = String(row.legal_name || '').trim();
  if (!dot || !legalName) return null;

  const docketDigits = toInt(row.docket1);
  const prefix = String(row.docket1prefix || '').trim().toUpperCase() || null;
  const docket = prefix && docketDigits ? `${prefix}${docketDigits}` : docketDigits ? String(docketDigits) : null;

  return {
    dot_number: dot,
    legal_name: legalName,
    dba_name: String(row.dba_name || '').trim() || null,
    city: String(row.phy_city || '').trim() || null,
    state: String(row.phy_state || '').trim().toUpperCase().slice(0, 2) || null,
    status_code: String(row.status_code || 'A').trim().slice(0, 1) || 'A',
    docket,
    docket_prefix: prefix,
    docket_digits: docketDigits,
    docket_status: String(row.docket1_status_code || '').trim().slice(0, 1) || null,
    phone: String(row.phone || '').replace(/\D/g, '').slice(-10) || null,
    email: String(row.email_address || '').trim() || null,
    power_units: toInt(row.power_units),
    drivers: toInt(row.total_drivers),
    add_date: toDate(row.add_date),
    mcs150_date: toDate(row.mcsipdate),
    carrier_operation: firstChar(row.carrier_operation),
    safety_rating: firstChar(row.safety_rating),
    prior_revoke_flag: firstChar(row.prior_revoke_flag),
    nationality: firstChar(row.phy_nationality_indicator),
    phy_zip: toZip(row.phy_zip),
    cargo_flags: cargoFlagsOf(row),
    docket2_prefix: firstChar(row.docket2prefix),
    docket2: toInt(row.docket2),
    docket2_status: firstChar(row.docket2_status_code),
    docket3_prefix: firstChar(row.docket3prefix),
    docket3: toInt(row.docket3),
    docket3_status: firstChar(row.docket3_status_code),
    company_officer_1:
      String(row.company_officer_1 ?? '').replace(/\s+/g, ' ').trim().slice(0, 80) || null,
  };
}

async function fetchPage(offset, cursor, extraWhere = null) {
  const clauses = [scope === 'inactive' ? "status_code<>'A'" : "status_code='A'"];
  if (extraWhere) clauses.push(extraWhere);
  // Inactive carriers rarely get a new add_date, so the MCS-150 update date is
  // the delta key for that store.
  if (deltaSince) {
    clauses.push(`${scope === 'inactive' ? 'mcsipdate' : 'add_date'} >= '${deltaSince}'`);
  }
  // Keyset pagination: stable across runs, unlike $offset when DOT throttles the
  // feed and a page has to be retried minutes later.
  if (cursor !== null) clauses.push(`dot_number > ${cursor}`);

  const url = `${CENSUS}?${new URLSearchParams({
    $limit: String(pageSize),
    $offset: String(offset),
    $select: FIELDS.join(','),
    $order: 'dot_number',
    $where: clauses.join(' AND '),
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
        `  network error (${error instanceof Error ? error.message : String(error)}) — retrying in ${wait / 1000}s (attempt ${attempt})`
      );
      await sleep(wait);
      continue;
    }
    if (res.ok) return res.json();
    const retryable = res.status === 429 || res.status >= 500;
    if (!retryable || attempt >= 12) {
      const body = (await res.text()).slice(0, 300);
      throw new Error(`Socrata ${res.status}: ${body}`);
    }
    // The federated census throttles in long windows; wait it out rather than
    // failing a multi-hour bulk load.
    const wait = Math.min(30_000 * attempt, 180_000);
    console.log(`  HTTP ${res.status} — retrying in ${wait / 1000}s (attempt ${attempt})`);
    await sleep(wait);
  }
}

const COLUMNS = [
  'dot_number',
  'legal_name',
  'dba_name',
  'city',
  'state',
  'status_code',
  'docket',
  'docket_prefix',
  'docket_digits',
  'docket_status',
  'phone',
  'email',
  'power_units',
  'drivers',
  'add_date',
  'mcs150_date',
  'carrier_operation',
  'safety_rating',
  'prior_revoke_flag',
  'nationality',
  'phy_zip',
  'cargo_flags',
  'docket2_prefix',
  'docket2',
  'docket2_status',
  'docket3_prefix',
  'docket3',
  'docket3_status',
  'company_officer_1',
];

const DATA_COLUMNS = COLUMNS.filter((column) => column !== 'dot_number');

function buildUpsert(rows) {
  const values = [];
  const tuples = rows.map((row, index) => {
    const base = index * COLUMNS.length;
    for (const column of COLUMNS) values.push(row[column]);
    return `(${COLUMNS.map((_, offset) => `$${base + offset + 1}`).join(', ')})`;
  });

  const updates = DATA_COLUMNS.map((column) => `${column} = EXCLUDED.${column}`).join(', ');
  const current = DATA_COLUMNS.map((column) => `carrier_index.${column}`).join(', ');
  const incoming = DATA_COLUMNS.map((column) => `EXCLUDED.${column}`).join(', ');

  return {
    values,
    sql: `INSERT INTO carrier_index (${COLUMNS.join(', ')})
          VALUES ${tuples.join(', ')}
          ON CONFLICT (dot_number) DO UPDATE SET ${updates}
          WHERE (${current}) IS DISTINCT FROM (${incoming})`,
  };
}

async function upsertBatch(client, rows) {
  const { sql, values } = buildUpsert(rows);
  await client.query('BEGIN');
  try {
    await client.query(sql, values);
    await client.query(
      'INSERT INTO seen_dots (dot_number) SELECT unnest($1::int[]) ON CONFLICT DO NOTHING',
      [rows.map((row) => row.dot_number)]
    );
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  }
}

const client = new pg.Client({ connectionString });
// Postgres can terminate a session (57P01) when the compute is restarted or the
// connection sits idle through a long census backoff. Without this listener Node
// would crash on an unhandled 'error' event.
client.on('error', (error) => {
  console.error('Database connection error:', error instanceof Error ? error.message : String(error));
});
try {
  await client.connect();
} catch (error) {
  // Exit 3 means "retryable": the workflow retries and resumes from the cursor.
  console.error(
    'Database connection failed:',
    error instanceof Error ? error.message : String(error)
  );
  process.exit(3);
}

let runId = null;
let processed = 0;

try {
  await client.query(readFileSync(join(root, 'db', 'carrier-index.sql'), 'utf8'));
  await client.query(
    'CREATE TEMP TABLE IF NOT EXISTS seen_dots (dot_number integer PRIMARY KEY) ON COMMIT PRESERVE ROWS'
  );

  // A workflow that times out never marks its run finished, which made three
  // "running" rows pile up and hid the fact that full refreshes were dying.
  await client
    .query(
      `UPDATE carrier_index_sync_runs
          SET finished_at = now(), status = 'error',
              message = coalesce(message, '') || ' (abandoned)'
        WHERE status = 'running' AND started_at < now() - interval '6 hours'`
    )
    .catch(() => {});

  const run = await client.query(
    `INSERT INTO carrier_index_sync_runs (status, message)
     VALUES ('running', $1) RETURNING id`,
    [`mode=${modeLabel} page=${pageSize} limit=${maxRows === Infinity ? 'all' : maxRows}`]
  );
  runId = run.rows[0].id;
  console.log(`Sync mode: ${modeLabel} (page ${pageSize})`);

  let offset = startOffset;
  let keepGoing = true;
  let cursor = null;
  let resumed = false;
  const runStartedAt = Date.now();

  // Full passes resume from the last dot_number reached by an interrupted run.
  if (!deltaSince) {
    if (restartFull) {
      await deleteMeta(client, 'full_sync_cursor');
      console.log('Full sync: restarting from the beginning');
    } else {
      const saved = await metaValue(client, 'full_sync_cursor');
      if (saved) {
        cursor = Number(saved) || null;
        resumed = Boolean(cursor);
        if (resumed) console.log(`Full sync: resuming after dot_number ${cursor}`);
      }
    }
  }

  let completedPass = false;

  if (dotsMode) {
    // Targeted repair: only the requested DOT numbers are fetched, so this
    // works even while the census is throttling a full pass.
    let repaired = 0;
    for (let i = 0; i < dotList.length; i += DOT_CHUNK) {
      const chunk = dotList.slice(i, i + DOT_CHUNK);
      const page = await fetchPage(0, null, `dot_number in (${chunk.join(',')})`);
      if (!Array.isArray(page)) throw new Error('The FMCSA census feed returned an unexpected response.');
      const unique = [
        ...new Map(
          page
            .map(mapRow)
            .filter(Boolean)
            .map((carrier) => [carrier.dot_number, carrier])
        ).values(),
      ];
      for (let index = 0; index < unique.length; index += BATCH_SIZE) {
        await upsertBatch(client, unique.slice(index, index + BATCH_SIZE));
      }
      repaired += unique.length;
      processed += unique.length;
      console.log(
        `  ${repaired} repaired (${Math.min(i + DOT_CHUNK, dotList.length)}/${dotList.length} requested)`
      );
      if (i + DOT_CHUNK < dotList.length) await sleep(1000);
    }
    if (repaired < dotList.length) {
      console.log(
        `  ${dotList.length - repaired} DOT number(s) were not returned by the census (removed or inactive)`
      );
    }
    completedPass = true;
  }

  while (keepGoing && !dotsMode) {
    const page = await fetchPage(deltaSince ? offset : 0, deltaSince ? null : cursor);
    if (!Array.isArray(page) || page.length === 0) {
      completedPass = true;
      break;
    }

    const mapped = [];
    for (const row of page) {
      const carrier = mapRow(row);
      if (carrier) mapped.push(carrier);
    }

    const unique = [...new Map(mapped.map((carrier) => [carrier.dot_number, carrier])).values()];

    for (let index = 0; index < unique.length; index += BATCH_SIZE) {
      await upsertBatch(client, unique.slice(index, index + BATCH_SIZE));
      processed += Math.min(BATCH_SIZE, unique.length - index);
    }

    offset += page.length;
    if (page.length < pageSize) {
      keepGoing = false;
      completedPass = true;
    }
    if (processed >= maxRows) keepGoing = false;

    // Persist the keyset position so the next run continues here instead of
    // restarting a multi-hour refresh from row one. A --limit run is a sample,
    // not a pass, so it must not pin the resume point.
    if (!deltaSince && maxRows === Infinity) {
      const lastDot = Number(page[page.length - 1]?.dot_number);
      if (Number.isFinite(lastDot)) {
        cursor = lastDot;
        await setMeta(client, 'full_sync_cursor', String(cursor));
      }
    }

    console.log(
      `  +${unique.length} rows (total ${processed}), offset ${offset}, cursor ${cursor ?? '-'}`
    );

    if (keepGoing && maxMinutes && Date.now() - runStartedAt > maxMinutes * 60_000) {
      keepGoing = false;
      console.log(`  time budget of ${maxMinutes} min reached - the next run resumes from ${cursor}`);
    }

    if (keepGoing) await sleep(3000);
  }

  // Deletion needs a complete single-run pass: seen_dots only covers this run.
  const canDelete = !skipDelete && !deltaSince && !resumed && completedPass;
  let removed = 0;
  if (canDelete) {
    const result = await client.query(
      `DELETE FROM carrier_index c
       WHERE NOT EXISTS (SELECT 1 FROM seen_dots s WHERE s.dot_number = c.dot_number)`
    );
    removed = result.rowCount ?? 0;
    console.log(`  removed ${removed} carriers that are no longer active`);
  } else if (!skipDelete && !deltaSince && !completedPass) {
    console.log('  deletion skipped: the pass did not finish in this run');
  }

  // A finished full pass clears the resume cursor.
  if (!deltaSince && completedPass) {
    await deleteMeta(client, 'full_sync_cursor');
    if (scope === 'inactive') {
      // Lets the API say "still loading" instead of implying these are all the
      // inactive carriers that exist.
      await setMeta(client, 'inactive_synced_at', new Date().toISOString());
    }
  }

  await client.query('ANALYZE carrier_index');

  const stats = await client.query(
    `SELECT pg_size_pretty(pg_database_size(current_database())) AS db_size,
            pg_size_pretty(pg_total_relation_size('carrier_index')) AS table_size,
            (SELECT count(*) FROM carrier_index) AS rows`
  );
  const { db_size: dbSize, table_size: tableSize, rows } = stats.rows[0];
  console.log(`Done: rows=${rows} table=${tableSize} database=${dbSize} removed=${removed}`);

  await client.query(
    `UPDATE carrier_index_sync_runs
     SET finished_at = now(), rows_loaded = $2,
         db_size_bytes = pg_database_size(current_database()),
         status = 'ok', message = $3
     WHERE id = $1`,
    [runId, processed, `mode=${modeLabel} removed=${removed}${completedPass || deltaSince ? '' : ' partial'}`]
  );

  if (dbSize && dbSize.endsWith('MB') && Number(dbSize.replace(' MB', '')) > 850) {
    console.warn('WARNING: database is above 850 MB — trim fields or move this project to Launch.');
  }

  // Exit 3 means "not finished, call me again": the weekly workflow loops on it
  // and the next scheduled run resumes from the saved cursor. A deliberately
  // limited run (--limit) is complete by design, so it exits 0.
  if (!deltaSince && maxRows === Infinity && !completedPass) {
    process.exitCode = 3;
  }
} catch (error) {
  const message = error instanceof Error ? error.message : String(error);
  // A dropped or terminated database session is not a data problem: the cursor is
  // saved after every page, so exit 3 tells the workflow to resume instead of
  // throwing the whole refresh away (this is what killed the 2026-12-09 run).
  const retryable =
    /57P01|ECONNRESET|ECONNREFUSED|ETIMEDOUT|ENOTFOUND|EHOSTUNREACH|EPIPE|terminating connection|Connection terminated/i.test(
      message
    );
  console.error(retryable ? 'Sync interrupted (retryable):' : 'Sync failed:', message);
  if (runId) {
    await client
      .query(
        `UPDATE carrier_index_sync_runs
         SET finished_at = now(), status = 'error', message = $2
         WHERE id = $1`,
        [runId, message.slice(0, 500)]
      )
      .catch(() => {});
  }
  process.exitCode = retryable ? 3 : 1;
} finally {
  await client.end();
}

