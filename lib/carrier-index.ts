/**
 * Read access to the carrier-index Neon project.
 *
 * The index holds active carriers only (name, location, status, docket, fleet
 * size). It answers name searches without touching the throttled FMCSA feed;
 * full records are fetched on demand by /api/carrier.
 */

import { Pool, type PoolClient } from 'pg';
import { attachDatabasePool } from '@vercel/functions';

let pool: Pool | null = null;
let inactivePool: Pool | null = null;

function getPool(): Pool | null {
  const connectionString = process.env.CARRIER_INDEX_DATABASE_URL;
  if (!connectionString) return null;
  if (!pool) {
    const created = new Pool({ connectionString, max: 5 });
    attachDatabasePool(created);
    pool = created;
  }
  return pool;
}

/**
 * DOT-inactive carriers live in their own Neon project (the free plan allows
 * 1 GB per project, 20 GB per account, so a second project keeps each store
 * comfortably inside its own allowance instead of sharing one cap).
 */
function getInactivePool(): Pool | null {
  const connectionString = process.env.CARRIER_INACTIVE_DATABASE_URL;
  if (!connectionString) return null;
  if (!inactivePool) {
    const created = new Pool({ connectionString, max: 5 });
    attachDatabasePool(created);
    inactivePool = created;
  }
  return inactivePool;
}

export interface IndexedCarrier {
  dot_number: number;
  legal_name: string;
  dba_name: string | null;
  city: string | null;
  state: string | null;
  status_code: string;
  docket: string | null;
  docket_prefix: string | null;
  docket_status: string | null;
  phone: string | null;
  email: string | null;
  power_units: number | null;
  drivers: number | null;
  add_date: string | null;
  mcs150_date: string | null;
  // Advanced-search fields (see db/carrier-index.sql).
  company_officer_1: string | null;
  carrier_operation: string | null;
  safety_rating: string | null;
  prior_revoke_flag: string | null;
  nationality: string | null;
  phy_zip: number | null;
  cargo_flags: number | null;
  docket2_prefix: string | null;
  docket2: number | null;
  docket2_status: string | null;
  docket3_prefix: string | null;
  docket3: number | null;
  docket3_status: string | null;
}

export interface CarrierIndexResult {
  rows: IndexedCarrier[];
  total: number;
  estimated: boolean;
}

const SEARCH_EXPR = `(setweight(to_tsvector('simple', coalesce(legal_name, '')), 'A') ||
  setweight(to_tsvector('simple', coalesce(dba_name, '')), 'B'))`;

/**
 * Cargo columns in bit order. The position is the bit set in
 * `carrier_index.cargo_flags`, so this list must match CARGO_COLUMNS in
 * scripts/backfill-carrier-filters.mjs exactly.
 */
export const CARGO_COLUMNS = [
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
] as const;

export const CARGO_BIT = new Map<string, number>(
  CARGO_COLUMNS.map((column, bit) => [column, bit])
);

/** Decodes a cargo bitmask into the census column names the UI renders. */
export function hasCargo(flags: number | null | undefined, column: string): boolean {
  const bit = CARGO_BIT.get(column);
  if (bit === undefined || flags === null || flags === undefined) return false;
  return (flags & (1 << bit)) !== 0;
}

export function isCarrierIndexEnabled(): boolean {
  return process.env.SEARCH_INDEX_ENABLED === 'true' && Boolean(process.env.CARRIER_INDEX_DATABASE_URL);
}

/** True when the DOT-inactive carrier project is configured. */
export function isInactiveIndexEnabled(): boolean {
  return (
    process.env.SEARCH_INDEX_ENABLED === 'true' && Boolean(process.env.CARRIER_INACTIVE_DATABASE_URL)
  );
}

/**
 * Turns a user term into a prefix-aware tsquery. Words of two or more
 * characters are ANDed, so "falcon truck" matches "FALCON TRUCKING".
 */
export function toTsQuery(term: string): string | null {
  const words = term
    .toUpperCase()
    .replace(/[^A-Z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter((word) => word.length >= 2)
    .slice(0, 6);
  if (words.length === 0) return null;
  return words.map((word) => `${word}:*`).join(' & ');
}

export interface CarrierIndexFilters {
  /** Free-text term; words are ANDed and matched as prefixes against name + DBA. */
  q?: string;
  name?: string;
  dba?: string;
  usdot?: number;
  /** Docket digits; matched against slots 1, 2 and 3. */
  docket?: number;
  docketPrefix?: string;
  phone?: string;
  city?: string;
  state?: string;
  /** ZIP: five digits match exactly, fewer digits match as a prefix range. */
  zip?: string;
  country?: 'US' | 'CA' | 'MX';
  /** Authority (docket) status. pending/none look at all three slots. */
  status?: 'active' | 'inactive' | 'pending' | 'none';
  /** MC/MX/FF roles, matched in any slot with active or pending authority. */
  roles?: string[];
  rolesOp?: 'and' | 'or';
  priorRevoked?: boolean;
  operation?: 'A' | 'B' | 'C';
  ratings?: string[];
  /** Fleet-size buckets (A-Z); the census derives them from power units. */
  fleetBuckets?: string[];
  /** OR of the selected cargo bits, in CARGO_COLUMNS order. */
  cargoMask?: number;
  /** Contact name; matched as an upper-case prefix. */
  contact?: string;
  /** Census `add_date` bounds, ISO `YYYY-MM-DD`. */
  addedFrom?: string;
  addedTo?: string;
  powerMin?: number;
  powerMax?: number;
  /** Match every row: used when only a store is selected (dotStatus). */
  all?: boolean;
}

const FLEET_RANGES: Record<string, [number, number | null]> = {
  A: [1, 1], B: [2, 3], C: [4, 6], D: [7, 8], E: [9, 11], F: [12, 14],
  G: [15, 17], H: [18, 20], I: [21, 23], J: [24, 28], K: [29, 32], L: [33, 38],
  M: [39, 44], N: [45, 55], O: [56, 75], P: [76, 100], Q: [101, 200], R: [201, 300],
  S: [301, 400], T: [401, 550], U: [551, 999], V: [1000, 2000], W: [2001, 3000],
  X: [3001, 4000], Y: [4001, 5000], Z: [5001, null],
};

const SEARCH_COLUMNS = `dot_number, legal_name, dba_name, city, state, status_code, docket,
              docket_prefix, docket_status, phone, email, power_units, drivers,
              add_date::text AS add_date, mcs150_date::text AS mcs150_date,
              company_officer_1, carrier_operation, safety_rating, prior_revoke_flag,
              nationality, phy_zip, cargo_flags,
              docket2_prefix, docket2, docket2_status,
              docket3_prefix, docket3, docket3_status`;

interface FilterQuery {
  where: string;
  values: unknown[];
  order: string;
}

/**
 * Builds a parameterised WHERE clause from the filters the index stores.
 *
 * Every text filter is matched the same way as a name search (word-prefix full
 * text, backed by the GIN index); a leading-wildcard LIKE over 2.25 M rows takes
 * seconds and would turn a fallback into another timeout.
 */
function buildFilterQuery(filters: CarrierIndexFilters): FilterQuery | null {
  const clauses: string[] = [];
  const values: unknown[] = [];
  const bind = (value: unknown) => {
    values.push(value);
    return `$${values.length}`;
  };

  for (const term of [filters.q, filters.name, filters.dba]) {
    if (!term) continue;
    const tsquery = toTsQuery(term);
    if (!tsquery) continue;
    clauses.push(`${SEARCH_EXPR} @@ to_tsquery('simple', ${bind(tsquery)})`);
  }
  if (filters.usdot !== undefined) clauses.push(`dot_number = ${bind(filters.usdot)}`);
  if (filters.docket !== undefined) {
    const slot = bind(filters.docket);
    clauses.push(`(docket_digits = ${slot} OR docket2 = ${slot} OR docket3 = ${slot})`);
  }
  if (filters.docketPrefix) {
    const prefix = bind(filters.docketPrefix);
    clauses.push(
      `(docket_prefix = ${prefix} OR docket2_prefix = ${prefix} OR docket3_prefix = ${prefix})`
    );
  }
  // Phone numbers are stored as ten raw digits, like the census column. A full
  // ten-digit value is an equality match (which is what the simple lookup sends);
  // a shorter one is the Advanced page's partial filter.
  if (filters.phone) {
    const digits = filters.phone.replace(/\D/g, '');
    if (digits.length >= 10) clauses.push(`phone = ${bind(digits.slice(-10))}`);
    else if (digits) clauses.push(`phone LIKE '%' || ${bind(digits)} || '%'`);
  }
  if (filters.city) clauses.push(`upper(city) LIKE '%' || upper(${bind(filters.city)}) || '%'`);
  if (filters.state) clauses.push(`state = ${bind(filters.state)}`);

  if (filters.zip) {
    const digits = filters.zip.replace(/\D/g, '');
    if (digits.length >= 5) {
      clauses.push(`phy_zip = ${bind(Number(digits.slice(0, 5)))}`);
    } else if (digits.length > 0) {
      // A short ZIP is a prefix: 902 -> 90200..90299.
      clauses.push(`phy_zip BETWEEN ${bind(Number(digits.padEnd(5, '0')))} AND ${bind(Number(digits.padEnd(5, '9')))}`);
    }
  }
  if (filters.country === 'US') clauses.push(`(nationality = 'U' OR nationality IS NULL)`);
  if (filters.country === 'CA') clauses.push(`nationality = 'C'`);
  if (filters.country === 'MX') clauses.push(`nationality = 'M'`);

  if (filters.status === 'active') clauses.push(`docket_status = 'A'`);
  if (filters.status === 'inactive') clauses.push(`docket_status = 'I'`);
  if (filters.status === 'pending') {
    clauses.push(`(docket_status = 'P' OR docket2_status = 'P' OR docket3_status = 'P')`);
  }
  if (filters.status === 'none') {
    clauses.push(`(docket_status IS NULL AND docket2_status IS NULL AND docket3_status IS NULL)`);
  }

  // Contact is prefix-only: it is backed by a text_pattern_ops btree index.
  if (filters.contact) {
    const term = filters.contact.toUpperCase().replace(/[%_]/g, ' ').trim();
    if (term) clauses.push(`upper(company_officer_1) LIKE ${bind(`${term}%`)}`);
  }
  if (filters.operation) clauses.push(`carrier_operation = ${bind(filters.operation)}`);
  if (filters.ratings && filters.ratings.length > 0) {
    const params = filters.ratings.map((rating) => bind(rating));
    clauses.push(`safety_rating IN (${params.join(', ')})`);
  }
  if (filters.priorRevoked) clauses.push(`prior_revoke_flag = 'Y'`);
  if (filters.cargoMask) clauses.push(`(cargo_flags & ${bind(filters.cargoMask)}) <> 0`);

  if (filters.fleetBuckets && filters.fleetBuckets.length > 0) {
    const ranges = filters.fleetBuckets
      .map((letter) => FLEET_RANGES[letter.toUpperCase()])
      .filter((range): range is [number, number | null] => Boolean(range))
      .map(([min, max]) =>
        max === null
          ? `power_units >= ${bind(min)}`
          : `(power_units BETWEEN ${bind(min)} AND ${bind(max)})`
      );
    if (ranges.length > 0) clauses.push(`(${ranges.join(' OR ')})`);
  }

  if (filters.powerMin !== undefined) clauses.push(`power_units >= ${bind(filters.powerMin)}`);
  if (filters.powerMax !== undefined) clauses.push(`power_units <= ${bind(filters.powerMax)}`);

  if (filters.roles && filters.roles.length > 0) {
    const roleExpr = (prefix: string) => {
      const param = bind(prefix);
      return `((docket_prefix = ${param} AND docket_status IN ('A','P')) OR (docket2_prefix = ${param} AND docket2_status IN ('A','P')) OR (docket3_prefix = ${param} AND docket3_status IN ('A','P')))`;
    };
    const exprs = filters.roles.map(roleExpr);
    clauses.push(filters.rolesOp === 'and' ? exprs.join(' AND ') : `(${exprs.join(' OR ')})`);
  }

  if (filters.addedFrom) clauses.push(`add_date >= ${bind(filters.addedFrom)}::date`);
  if (filters.addedTo) clauses.push(`add_date <= ${bind(filters.addedTo)}::date`);

  if (clauses.length === 0) {
    if (!filters.all) return null;
    return { where: 'true', values, order: 'legal_name ASC, dot_number ASC' };
  }

  // Newly added carriers are the interesting ones when a date range is given.
  const order =
    filters.addedFrom || filters.addedTo
      ? 'add_date DESC NULLS LAST, dot_number ASC'
      : 'legal_name ASC, dot_number ASC';

  return { where: clauses.join(' AND '), values, order };
}

export interface FilterIndexStatus {
  ready: boolean;
  progress: string | null;
  completedAt: string | null;
}

const FILTER_STATUS_TTL = 60 * 1000;
const FILTER_STATUS_UNKNOWN: FilterIndexStatus = { ready: false, progress: null, completedAt: null };

let filterStatusCache: { at: number; value: FilterIndexStatus } | null = null;

/**
 * Whether scripts/backfill-carrier-filters.mjs has finished filling the
 * Advanced-search columns.
 *
 * Until it has, cargo/rating/operation/ZIP/country/contact/authority-role
 * filters must not be answered from the index: every row would compare against
 * NULL and quietly return nothing. Cached for a minute because it is read on
 * every filtered search.
 */
export async function filterIndexStatus(): Promise<FilterIndexStatus> {
  if (filterStatusCache && Date.now() - filterStatusCache.at < FILTER_STATUS_TTL) {
    return filterStatusCache.value;
  }
  const client = getPool();
  if (!client) return FILTER_STATUS_UNKNOWN;
  try {
    const { rows } = await client.query<{ key: string; value: string | null }>(
      `SELECT key, value FROM carrier_index_meta
        WHERE key IN ('filters_backfilled_at', 'filters_progress')`
    );
    const map = new Map(rows.map((row) => [row.key, row.value]));
    const value: FilterIndexStatus = {
      ready: Boolean(map.get('filters_backfilled_at')),
      progress: map.get('filters_progress') ?? null,
      completedAt: map.get('filters_backfilled_at') ?? null,
    };
    filterStatusCache = { at: Date.now(), value };
    return value;
  } catch {
    return FILTER_STATUS_UNKNOWN;
  }
}


/** Count with a hard timeout so a cold cache never stalls a search. */
async function countMatching(
  client: Pool,
  where: string,
  values: unknown[]
): Promise<number | null> {
  let checkedOut: PoolClient | undefined;
  try {
    checkedOut = await client.connect();
    await checkedOut.query('BEGIN');
    await checkedOut.query("SET LOCAL statement_timeout = '2500ms'");
    const result = await checkedOut.query<{ total: number }>(
      `SELECT count(*)::int AS total FROM carrier_index WHERE ${where}`,
      values
    );
    await checkedOut.query('COMMIT');
    return result.rows[0]?.total ?? null;
  } catch {
    return null;
  } finally {
    checkedOut?.release();
  }
}

/**
 * Shared search used by both stores: the table layout is identical, only the
 * pool differs (active project vs inactive project).
 */
async function searchStore(
  client: Pool | null,
  filters: CarrierIndexFilters,
  limit: number,
  offset: number
): Promise<CarrierIndexResult | null> {
  const query = buildFilterQuery(filters);
  if (!client || !query) return null;

  const limitParam = `$${query.values.length + 1}`;
  const offsetParam = `$${query.values.length + 2}`;

  try {
    const [rowsResult, total] = await Promise.all([
      client.query<IndexedCarrier>(
        `SELECT ${SEARCH_COLUMNS}
         FROM carrier_index
         WHERE ${query.where}
         ORDER BY ${query.order}
         LIMIT ${limitParam} OFFSET ${offsetParam}`,
        [...query.values, limit, offset]
      ),
      countMatching(client, query.where, query.values),
    ]);

    return {
      rows: rowsResult.rows,
      total: total ?? rowsResult.rows.length,
      estimated: total === null,
    };
  } catch (error) {
    console.warn('[carrier-index] filtered search failed', {
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}

/**
 * Searches the active-carrier index with any combination of the columns it
 * stores. Returns null when the index is unavailable so callers fall through to
 * the census.
 */
export async function searchCarrierIndexFiltered(
  filters: CarrierIndexFilters,
  limit: number,
  offset: number
): Promise<CarrierIndexResult | null> {
  return searchStore(getPool(), filters, limit, offset);
}

/** Same search against the DOT-inactive store (separate Neon project). */
export async function searchInactiveCarriers(
  filters: CarrierIndexFilters,
  limit: number,
  offset: number
): Promise<CarrierIndexResult | null> {
  return searchStore(getInactivePool(), filters, limit, offset);
}

export interface InactiveIndexStatus {
  ready: boolean;
  completedAt: string | null;
}

let inactiveStatusCache: { at: number; value: InactiveIndexStatus } | null = null;

/**
 * Whether a *complete* inactive full pass has finished. Before that the store
 * holds only part of the ~2.3 M inactive carriers, and callers must say so.
 */
export async function inactiveIndexStatus(): Promise<InactiveIndexStatus> {
  if (inactiveStatusCache && Date.now() - inactiveStatusCache.at < FILTER_STATUS_TTL) {
    return inactiveStatusCache.value;
  }
  const client = getInactivePool();
  const unknown: InactiveIndexStatus = { ready: false, completedAt: null };
  if (!client) return unknown;
  try {
    const { rows } = await client.query<{ value: string | null }>(
      `SELECT value FROM carrier_index_meta WHERE key = 'inactive_synced_at'`
    );
    const value = { ready: Boolean(rows[0]?.value), completedAt: rows[0]?.value ?? null };
    inactiveStatusCache = { at: Date.now(), value };
    return value;
  } catch {
    return unknown;
  }
}

export async function searchCarrierIndex(
  term: string,
  limit: number,
  offset: number
): Promise<CarrierIndexResult | null> {
  if (!toTsQuery(term)) return null;
  return searchCarrierIndexFiltered({ q: term }, limit, offset);
}

export async function lookupCarrierIndexByNumber(
  value: number,
  limit = 50
): Promise<IndexedCarrier[] | null> {
  return lookupByNumber(getPool(), value, limit, 'active');
}

/**
 * Exact lookup in the DOT-inactive project. Quick lookup falls back to the
 * active store first, then this one, so an inactive USDOT still resolves while
 * the live census is unavailable.
 */
export async function lookupInactiveCarrierByNumber(
  value: number,
  limit = 50
): Promise<IndexedCarrier[] | null> {
  return lookupByNumber(getInactivePool(), value, limit, 'inactive');
}

async function lookupByNumber(
  client: Pool | null,
  value: number,
  limit: number,
  store: 'active' | 'inactive'
): Promise<IndexedCarrier[] | null> {
  if (!client) return null;
  try {
    const { rows } = await client.query<IndexedCarrier>(
      `SELECT ${SEARCH_COLUMNS}
       FROM carrier_index
       WHERE dot_number = $1 OR docket_digits = $1
       ORDER BY (dot_number = $1) DESC, legal_name ASC
       LIMIT $2`,
      [value, limit]
    );
    return rows;
  } catch (error) {
    console.warn(`[carrier-index] ${store} numeric lookup failed`, {
      value,
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}

export interface CarrierIndexStats {
  rows: number;
  size: string;
  lastSync: string | null;
}

export interface SyncRun {
  id: number;
  startedAt: string;
  finishedAt: string | null;
  rowsLoaded: number | null;
  status: string;
  message: string | null;
  dbSizeBytes: number | null;
}

/**
 * Recent sync runs for one store. Used by the admin console; a missing table
 * (fresh project) yields an empty list rather than an error.
 */
async function runsFor(client: Pool | null, limit: number): Promise<SyncRun[]> {
  if (!client) return [];
  try {
    const { rows } = await client.query<{
      id: string;
      started_at: string;
      finished_at: string | null;
      rows_loaded: number | null;
      status: string;
      message: string | null;
      db_size_bytes: string | null;
    }>(
      `SELECT id, started_at, finished_at, rows_loaded, status, message, db_size_bytes
         FROM carrier_index_sync_runs
        ORDER BY id DESC
        LIMIT $1`,
      [limit]
    );
    return rows.map((row) => ({
      id: Number(row.id),
      startedAt: new Date(row.started_at).toISOString(),
      finishedAt: row.finished_at ? new Date(row.finished_at).toISOString() : null,
      rowsLoaded: row.rows_loaded ?? null,
      status: row.status,
      message: row.message,
      dbSizeBytes: row.db_size_bytes ? Number(row.db_size_bytes) : null,
    }));
  } catch {
    return [];
  }
}

export async function carrierIndexRuns(limit = 20): Promise<SyncRun[]> {
  return runsFor(getPool(), limit);
}

export async function inactiveIndexRuns(limit = 20): Promise<SyncRun[]> {
  return runsFor(getInactivePool(), limit);
}

async function statsFor(client: Pool | null): Promise<CarrierIndexStats | null> {
  if (!client) return null;
  try {
    const { rows } = await client.query<{ rows: number; size: string; last_sync: string | null }>(
      `SELECT (SELECT count(*)::int FROM carrier_index) AS rows,
              pg_size_pretty(pg_database_size(current_database())) AS size,
              (SELECT to_char(max(finished_at), 'YYYY-MM-DD HH24:MI')
                 FROM carrier_index_sync_runs WHERE status = 'ok') AS last_sync`
    );
    const row = rows[0];
    return row ? { rows: row.rows, size: row.size, lastSync: row.last_sync } : null;
  } catch {
    return null;
  }
}

export async function carrierIndexStats(): Promise<CarrierIndexStats | null> {
  return statsFor(getPool());
}

/** Rows/size/last-sync of the DOT-inactive project, for /api/health/index. */
export async function inactiveIndexStats(): Promise<
  (CarrierIndexStats & { ready: boolean; completedAt: string | null }) | null
> {
  const [stats, status] = await Promise.all([statsFor(getInactivePool()), inactiveIndexStatus()]);
  if (!stats) return null;
  return { ...stats, ready: status.ready, completedAt: status.completedAt };
}
