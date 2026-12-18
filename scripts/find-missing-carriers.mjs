/**
 * Reports carriers that exist in the FMCSA census but are missing from the
 * local carrier index (and optionally writes their DOT numbers to a file).
 *
 * Usage:
 *   npm run report:missing-carriers                    # active store
 *   npm run report:missing-carriers -- --scope inactive
 *   npm run report:missing-carriers -- --out missing.txt
 *
 * Why this exists: the daily delta only covers carriers whose `add_date` moved
 * inside the delta window, so a carrier that was never loaded by an interrupted
 * full pass stays missing forever. This compares the census DOT list against
 * `carrier_index` so the hole can be seen and filled.
 *
 * Env (from .env.local or the environment):
 *   CARRIER_INDEX_DATABASE_URL_UNPOOLED    direct Neon connection (active)
 *   CARRIER_INACTIVE_DATABASE_URL_UNPOOLED direct Neon connection (inactive)
 *   DOT_APP_TOKEN                          Socrata app token
 */

import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import pg from 'pg';

const CENSUS = 'https://datahub.transportation.gov/resource/az4n-8mr2.json';
const DOT_PAGE = 50000;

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
const scopeIndex = args.indexOf('--scope');
const scope = (scopeIndex >= 0 ? String(args[scopeIndex + 1] || '') : 'active').toLowerCase();
if (scope !== 'active' && scope !== 'inactive') {
  console.error('--scope must be "active" or "inactive"');
  process.exit(1);
}
const outIndex = args.indexOf('--out');
const outFile = outIndex >= 0 ? String(args[outIndex + 1] || '') : null;

const connectionString =
  scope === 'inactive'
    ? process.env.CARRIER_INACTIVE_DATABASE_URL_UNPOOLED || process.env.CARRIER_INACTIVE_DATABASE_URL
    : process.env.CARRIER_INDEX_DATABASE_URL_UNPOOLED || process.env.CARRIER_INDEX_DATABASE_URL;
if (!connectionString) {
  console.error(`No database URL for scope "${scope}"`);
  process.exit(1);
}
const token = process.env.DOT_APP_TOKEN || '';
const scopeWhere = scope === 'inactive' ? "status_code<>'A'" : "status_code='A'";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** The census throttles hard (429/503); retry with a widening backoff. */
async function fetchPage(offset) {
  const url = `${CENSUS}?${new URLSearchParams({
    $select: 'dot_number',
    $order: 'dot_number',
    $where: scopeWhere,
    $limit: String(DOT_PAGE),
    $offset: String(offset),
  })}`;
  for (let attempt = 1; ; attempt++) {
    let res;
    try {
      res = await fetch(url, {
        headers: token ? { 'X-App-Token': token } : {},
        signal: AbortSignal.timeout(180_000),
      });
    } catch (error) {
      if (attempt >= 8) throw error;
      await sleep(Math.min(10_000 * attempt, 60_000));
      continue;
    }
    if (res.ok) return await res.json();
    if (res.status !== 429 && res.status < 500) {
      throw new Error(`Census returned ${res.status}: ${(await res.text()).slice(0, 200)}`);
    }
    if (attempt >= 12) throw new Error(`Census stayed throttled (${res.status}) at offset ${offset}`);
    const wait = Math.min(15_000 * attempt, 120_000);
    console.log(`  throttled at offset ${offset} (${res.status}) - waiting ${Math.round(wait / 1000)}s`);
    await sleep(wait);
  }
}

const client = new pg.Client({ connectionString });
await client.connect();

console.log(`Scope: ${scope} (${scopeWhere})`);
const localCount = await client.query('SELECT count(*)::int AS n FROM carrier_index');
console.log(`Local rows: ${localCount.rows[0].n.toLocaleString()}`);

await client.query('CREATE TEMP TABLE census_dots (dot_number int PRIMARY KEY)');
await client.query('BEGIN');

let offset = 0;
let fetched = 0;
for (;;) {
  const page = await fetchPage(offset);
  if (!Array.isArray(page) || page.length === 0) break;
  const dots = page
    .map((row) => Number(String(row.dot_number ?? '').replace(/\D/g, '')))
    .filter((n) => Number.isSafeInteger(n) && n > 0);
  if (dots.length > 0) {
    await client.query(
      `INSERT INTO census_dots (dot_number)
       SELECT unnest($1::int[]) ON CONFLICT DO NOTHING`,
      [dots]
    );
  }
  fetched += page.length;
  offset += page.length;
  if (offset % (DOT_PAGE * 10) === 0) console.log(`  fetched ${fetched.toLocaleString()} census DOTs`);
  if (page.length < DOT_PAGE) break;
}
await client.query('COMMIT');

const censusCount = await client.query('SELECT count(*)::int AS n FROM census_dots');
console.log(`Census rows: ${censusCount.rows[0].n.toLocaleString()} (${fetched.toLocaleString()} fetched)`);

const missing = await client.query(
  `SELECT c.dot_number FROM census_dots c
   LEFT JOIN carrier_index i ON i.dot_number = c.dot_number
   WHERE i.dot_number IS NULL
   ORDER BY c.dot_number`
);
const dots = missing.rows.map((r) => r.dot_number);
console.log(`Missing locally: ${dots.length.toLocaleString()}`);
if (dots.length > 0) {
  console.log('First 20:', dots.slice(0, 20).join(', '));
  console.log('Last 20:', dots.slice(-20).join(', '));
  console.log(`DOT 9972494 missing? ${dots.includes(9972494) ? 'yes' : 'no'}`);
}

const extra = await client.query(
  `SELECT count(*)::int AS n FROM carrier_index i
   LEFT JOIN census_dots c ON c.dot_number = i.dot_number
   WHERE c.dot_number IS NULL`
);
console.log(`Rows locally that the census no longer lists: ${extra.rows[0].n.toLocaleString()}`);

if (outFile && dots.length > 0) {
  writeFileSync(outFile, dots.join('\n') + '\n');
  console.log(`Wrote ${dots.length.toLocaleString()} DOT numbers to ${outFile}`);
}

await client.end();
